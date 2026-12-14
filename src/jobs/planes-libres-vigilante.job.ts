import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { conciliarCobrosEncimaDeLoLocal } from '../services/planesLibres/cobroEncimaDeUnPlanLocal'
import { pasadaDelVigilante, type ResultadoDelVigilante } from '../services/planesLibres/vigilante.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

type CronHandle = Pick<CronJob, 'start' | 'stop'>

/**
 * D8: el vigilante de planes libres. Cada 5 min, el recorte (`vigilante.service.ts`); una vez al día, la conciliación de cobros con
 * tarjeta encima de un plan local contra las facturas de Stripe (`cobroEncimaDeUnPlanLocal.ts`). Aquí sólo los horarios y que dos
 * pasadas de lo mismo no se encimen.
 */
export class PlanesLibresVigilanteJob {
  private readonly crones: CronHandle[]
  private corriendo = false
  private conciliando = false

  constructor(deps: { crones?: CronHandle[] } = {}) {
    this.crones = deps.crones ?? [
      scheduleJob(
        'planes-libres-vigilante',
        DATABASE_JOB_SCHEDULES.planesLibresVigilante,
        () => {
          void this.runNow().catch(error => logger.error('Vigilante de planes libres falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      ),
      scheduleJob(
        'planes-libres-cobros',
        DATABASE_JOB_SCHEDULES.planesLibresCobros,
        () => {
          void this.conciliarAhora().catch(error => logger.error('Conciliación de cobros de planes libres falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      ),
    ]
  }

  start(): void {
    this.crones.forEach(c => c.start())
    logger.info('Vigilante de planes libres iniciado')
  }

  stop(): void {
    this.crones.forEach(c => c.stop())
  }

  async runNow(): Promise<ResultadoDelVigilante | null> {
    if (this.corriendo) return null
    this.corriendo = true
    try {
      return await pasadaDelVigilante()
    } finally {
      this.corriendo = false
    }
  }

  async conciliarAhora(): Promise<Awaited<ReturnType<typeof conciliarCobrosEncimaDeLoLocal>> | null> {
    if (this.conciliando) return null
    this.conciliando = true
    try {
      return await conciliarCobrosEncimaDeLoLocal()
    } finally {
      this.conciliando = false
    }
  }
}

export const planesLibresVigilanteJob = new PlanesLibresVigilanteJob()
