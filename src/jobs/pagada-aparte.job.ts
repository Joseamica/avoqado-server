import type { CronJob } from 'cron'
import type { Prisma } from '@prisma/client'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { PAID_PLAN_TIER_CODES } from '../services/access/basePlan.service'
import { detectarPagadaAparte } from '../services/billing/pagadaAparteQueElPlanDa'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

/**
 * La red al final (Planes editables F2, Task 23b), pasada diaria: recorre los negocios con plan pagado o contrato de plan y deja un
 * conflicto (con su alerta) donde el negocio paga aparte algo que su plan ya da. Encuentra lo que la entrega no vio: el detector en
 * segundo plano que falló, o una publicación que metió al plan una función que el negocio ya pagaba aparte (Decisión C: soporte lo
 * resuelve a mano). Repetirlo no duplica nada: el conflicto es uno por suscripción y sólo la primera vez avisa.
 */

/** Negocios por página y tope por corrida (cada negocio con plan vivo son unas cuantas lecturas de Stripe). */
const PAGINA = 50
const TOPE_POR_CORRIDA = 500

/** Plan pagado VIGENTE (fila activa o contrato sin terminar): no crece con cada negocio que alguna vez pagó. */
const CON_PLAN_PAGADO: Prisma.VenueWhereInput[] = [
  { features: { some: { active: true, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } } } },
  // Planes libres (B4): el contrato de un plan nuevo no lleva nivel, sólo su `planId`.
  { hybridContracts: { some: { endedAt: null, OR: [{ planTier: { in: ['PRO', 'PREMIUM'] } }, { planId: { not: null } }] } } },
]

type CronHandle = Pick<CronJob, 'start' | 'stop'>

export interface ResultadoPagadaAparte {
  revisados: number
  conSolape: number
  fallidos: number
}

export class PagadaAparteJob {
  private readonly cron: CronHandle
  private corriendo = false
  /** Dónde se quedó una corrida que llegó al tope: la siguiente sigue de ahí (null = desde el principio). */
  // ponytail: el cursor vive en memoria; con más de 500 negocios con plan y un deploy al día, la cola (los ids altos) nunca se
  // visita. Si se llega ahí, guardar el cursor en una fila (p. ej. una llave por trabajo) en vez de en el proceso.
  private cursor: string | null = null

  constructor(deps: { cron?: CronHandle } = {}) {
    this.cron =
      deps.cron ??
      scheduleJob(
        'pagada-aparte',
        DATABASE_JOB_SCHEDULES.pagadaAparte,
        () => {
          void this.runNow().catch(error => logger.error('Red de la función pagada aparte: la corrida falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Pagada aparte (red diaria) started')
  }

  stop(): void {
    this.cron.stop()
  }

  async runNow(): Promise<ResultadoPagadaAparte> {
    const resultado = { revisados: 0, conSolape: 0, fallidos: 0 }
    if (this.corriendo) return resultado
    this.corriendo = true
    try {
      // También los negocios con un DUPLICATE_FEATURE abierto, aunque su plan ya terminó: el detector lo cierra si ya no aplica.
      const conConflicto = await retry(
        () =>
          prisma.billingObligationConflict.findMany({
            where: { status: 'PENDING', kind: 'DUPLICATE_FEATURE' },
            select: { venueId: true },
            distinct: ['venueId'],
            orderBy: { venueId: 'asc' },
            take: TOPE_POR_CORRIDA,
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'pagada-aparte.conflictos' },
      )
      const ids = conConflicto.map(c => c.venueId)
      const where: Prisma.VenueWhereInput = { OR: [...CON_PLAN_PAGADO, ...(ids.length ? [{ id: { in: ids } }] : [])] }
      while (resultado.revisados < TOPE_POR_CORRIDA) {
        const cursor = this.cursor
        // Lectura de entrada envuelta por `.claude/rules/cron-jobs.md`: lectura pura, segura de repetir.
        const negocios = await retry(
          () =>
            prisma.venue.findMany({
              where,
              select: { id: true },
              orderBy: { id: 'asc' },
              take: PAGINA,
              ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            }),
          { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'pagada-aparte.findMany' },
        )
        for (const { id } of negocios) {
          try {
            if ((await detectarPagadaAparte(id, 'pagada-aparte.job')).length) resultado.conSolape += 1
          } catch (error) {
            // Un negocio que falla (Stripe no contestó) no detiene a los demás; mañana se vuelve a revisar.
            resultado.fallidos += 1
            logger.error('Red de la función pagada aparte: negocio fallido', { venueId: id, error })
          }
        }
        resultado.revisados += negocios.length
        this.cursor = negocios.length === PAGINA ? negocios[negocios.length - 1].id : null
        if (!this.cursor) break
      }
      if (this.cursor) logger.warn('Red de la función pagada aparte: llegó al tope; la siguiente corrida sigue desde ahí', { ...resultado })
      if (resultado.conSolape || resultado.fallidos) logger.info('Red de la función pagada aparte: corrida', resultado)
      return resultado
    } finally {
      this.corriendo = false
    }
  }
}

export const pagadaAparteJob = new PagadaAparteJob()
