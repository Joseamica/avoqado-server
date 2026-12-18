import { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { runMetaConversions } from '../services/marketing/metaConversions.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

const TIMEZONE = 'America/Mexico_City'

/**
 * Le avisa a Meta (Conversions API) la cuenta creada, la primera venta y el primer pago de las altas que llegaron por un anuncio
 * (hz:456f47b2:D2). Sin `META_CAPI_ACCESS_TOKEN` o sin `META_CAPI_DESDE` no hace nada.
 *
 * 🔴 El reintento de conexión de `.claude/rules/cron-jobs.md` vive en el servicio (`shouldRetryDbConnectionError` sobre cada
 * lectura de entrada); el envío a Meta no se reintenta ahí: va en la siguiente vuelta.
 */
export class MetaConversionesJob {
  private job: CronJob | null = null
  private isRunning = false

  constructor() {
    this.job = scheduleJob(
      'meta-conversiones',
      DATABASE_JOB_SCHEDULES.metaConversiones,
      async () => {
        await this.run()
      },
      null,
      false,
      TIMEZONE,
    )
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
      await runMetaConversions()
    } catch (err) {
      logger.error('[Meta CAPI] Falló la vuelta', { err })
    } finally {
      this.isRunning = false
    }
  }
}

export const metaConversionesJob = new MetaConversionesJob()
