import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { anotarIntento, conciliarPrepago, contratosPorConciliar } from '../services/planesLibres/conciliarPrepagos.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

/**
 * Planes libres C6b: cada hora, la conciliación de los PREPAGO con lo que Stripe ya cobró (`conciliarPrepagos.service.ts`). Toma hasta
 * 20 contratos por su turno (el que lleva más sin intentarse primero), con un tope de 4 minutos por corrida; cada intento queda
 * anotado salga bien o mal, y un contrato que falla no frena a los demás (r19 #3). Sin prepagos no hace nada: antes del estreno no
 * hay ninguno, así que ni lee Stripe. No mira el interruptor: desde el estreno sigue con los prepagos vendidos, como B.
 */

/** Tope por corrida: lo que falte entra en la siguiente, por su turno. */
export const TOPE_DE_LA_CORRIDA_MS = 4 * 60_000

type CronHandle = Pick<CronJob, 'start' | 'stop'>

export interface ResultadoConciliacion {
  revisados: number
  completos: number
  fallidos: number
  casos: number
}

export class ConciliarPrepagosJob {
  private readonly cron: CronHandle
  private readonly reloj: () => number
  private corriendo = false

  constructor(deps: { cron?: CronHandle; reloj?: () => number } = {}) {
    this.reloj = deps.reloj ?? Date.now
    this.cron =
      deps.cron ??
      scheduleJob(
        'conciliar-prepagos',
        DATABASE_JOB_SCHEDULES.conciliarPrepagos,
        () => {
          void this.runNow().catch(error => logger.error('Conciliar prepagos: la corrida falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Conciliar prepagos (cada hora) started')
  }

  stop(): void {
    this.cron.stop()
  }

  async runNow(ahora: Date = new Date(this.reloj())): Promise<ResultadoConciliacion> {
    const resultado = { revisados: 0, completos: 0, fallidos: 0, casos: 0 }
    if (this.corriendo) return resultado
    this.corriendo = true
    try {
      const contratos = await contratosPorConciliar(ahora)
      const inicio = this.reloj()
      for (const contrato of contratos) {
        if (this.reloj() - inicio > TOPE_DE_LA_CORRIDA_MS) break
        resultado.revisados++
        try {
          const r = await conciliarPrepago(contrato.id, ahora)
          resultado.casos += r.casos.length
          if (r.completo) resultado.completos++
          await anotarIntento(contrato, ahora, { completo: r.completo, inicio: r.inicio })
        } catch (error) {
          resultado.fallidos++
          logger.warn('Conciliar prepagos: no se pudo revisar un contrato; se reintenta en su turno', {
            contratoId: contrato.id,
            venueId: contrato.venueId,
            error: error instanceof Error ? error.message : String(error),
          })
          try {
            if (await anotarIntento(contrato, ahora, { error })) resultado.casos++
          } catch (anotar) {
            logger.error('Conciliar prepagos: no se pudo anotar el intento', { contratoId: contrato.id, error: anotar })
          }
        }
      }
      if (resultado.revisados) logger.info('Conciliar prepagos: corrida terminada', resultado)
      return resultado
    } finally {
      this.corriendo = false
    }
  }
}

export const conciliarPrepagosJob = new ConciliarPrepagosJob()
