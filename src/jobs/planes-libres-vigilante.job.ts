import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { pasadaDelVigilante, type ResultadoDelVigilante } from '../services/planesLibres/vigilante.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

type CronHandle = Pick<CronJob, 'start' | 'stop'>

/**
 * D8 (rumbo A, 14-dic): el vigilante de planes libres, cada 5 min. Lo que hace y por qué está en `vigilante.service.ts`; aquí sólo
 * el horario y que dos pasadas no se encimen.
 */
export class PlanesLibresVigilanteJob {
  private readonly cron: CronHandle
  private corriendo = false

  constructor(deps: { cron?: CronHandle } = {}) {
    this.cron =
      deps.cron ??
      scheduleJob(
        'planes-libres-vigilante',
        DATABASE_JOB_SCHEDULES.planesLibresVigilante,
        () => {
          void this.runNow().catch(error => logger.error('Vigilante de planes libres falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Vigilante de planes libres iniciado')
  }

  stop(): void {
    this.cron.stop()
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
}

export const planesLibresVigilanteJob = new PlanesLibresVigilanteJob()
