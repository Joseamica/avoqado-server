import { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { cargarSiYaEsHora } from '../services/inventory/cargaDelEncendido'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

/**
 * Lotes con importe (hz:77bc0e80:D41, F1b). Cada minuto mira si los lotes ya guardan su importe. Apagado y sin hora autorizada, es una
 * lectura por llave y nada más; a su hora (los 10 minutos antes de `boletoHasta`, en la fila `lotes:hora`) hace la carga, con el servidor vivo; ya
 * prendido, se detiene. Si una carga falla no cambió nada: avisa con 🚨 y la repite al minuto siguiente, hasta que venza la hora.
 */
export class EncendidoDeLotesJob {
  private job: CronJob | null = null
  private corriendo = false

  constructor() {
    this.job = scheduleJob(
      'encendido-de-lotes',
      DATABASE_JOB_SCHEDULES.encendidoDeLotes,
      () => this.tick(),
      null,
      false,
      'America/Mexico_City',
    )
  }

  start(): void {
    this.job?.start()
  }

  stop(): void {
    this.job?.stop()
  }

  async tick(): Promise<void> {
    if (this.corriendo) return
    this.corriendo = true
    try {
      const prendido = await retry(() => cargarSiYaEsHora(prisma), {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'encendido-de-lotes',
      })
      if (prendido) this.stop()
    } catch (error) {
      logger.error('🚨 Lotes con importe: no se pudo leer o cargar el importe de los lotes; no cambió nada y se repite en un minuto', {
        error,
      })
    } finally {
      this.corriendo = false
    }
  }
}

export const encendidoDeLotesJob = new EncendidoDeLotesJob()
