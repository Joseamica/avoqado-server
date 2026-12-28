import { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { mandarCorreosDeLaPrueba } from '../services/onboarding/correosDeLaPrueba.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

const TIMEZONE = 'America/Mexico_City'

/**
 * Los correos automáticos de un negocio nuevo durante su prueba (hz:7ec64f51:D3): a lo más uno al día por dueño. Sin
 * `CORREOS_DE_LA_PRUEBA_DESDE` no hace nada.
 *
 * 🔴 El reintento de conexión de `.claude/rules/cron-jobs.md` vive en el servicio, sólo en la lectura de entrada
 * (`shouldRetryDbConnectionError`): ni el apartado ni el envío se reintentan.
 */
export class CorreosDeLaPruebaJob {
  private job: CronJob | null = null
  private isRunning = false

  constructor() {
    this.job = scheduleJob('correos-de-la-prueba', DATABASE_JOB_SCHEDULES.correosDeLaPrueba, () => this.run(), null, false, TIMEZONE)
  }

  start(): void {
    this.job?.start()
  }

  stop(): void {
    this.job?.stop()
  }

  async run(): Promise<void> {
    if (this.isRunning) return
    this.isRunning = true
    try {
      const { intentados } = await mandarCorreosDeLaPrueba()
      if (intentados) logger.info('[Correos de la prueba] Terminó la corrida', { intentados })
    } catch (error) {
      logger.error('[Correos de la prueba] Falló la corrida', { error })
    } finally {
      this.isRunning = false
    }
  }
}

export const correosDeLaPruebaJob = new CorreosDeLaPruebaJob()
