import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import type { CronJob } from 'cron'
import logger from '../config/logger'
import { logAction } from '../services/dashboard/activity-log.service'
import { barrerAvisosDeCaja } from '../services/shared/avisosDeCaja'
import { scheduleJob } from '../observability/jobContext'
import {
  postCashRefundToDrawer,
  postCashSaleToDrawer,
  cashRefundDrawerLocalId,
  type PagoParaElCajon,
  SQL_REEMBOLSO_QUE_APARTA,
  SQL_ES_EFECTIVO,
} from '../services/shared/cashDrawerPosting'
import { cajaDelPago } from '../services/shared/cajaDelAparato'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '../services/shared/tenderSemantics'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'
import { EXCHANGE_REFUND_ROLE } from '../services/exchanges/exchangeMarks'

/**
 * Cash drawer reconciler — fase 3 de la unificación de caja: NINGUNA venta en efectivo se
 * queda sin anotar en el cajón.
 *
 * `postCashSaleToDrawer` corre DESPUÉS del commit del cobro y falla abierto (nunca lanza).
 * Si el proceso muere entre el commit y el posting, o la escritura truena, el Payment existe
 * y el cajón no se entera. Aquí se repone: el `Payment` YA es la fuente de verdad y el `localId` del
 * evento es determinista (`srv-cash-sale:<paymentId>`), así que "reponer" es llamar al mismo helper,
 * idempotente por índice único. Barrer dos veces no duplica.
 *
 * 🔴 hz:de3ca3e4:D1 (plan v12 §3): el conciliador NO decide la caja. Llama al mismo helper que el cobro en línea, que decide con la
 * única función de destino (`destinoDelEfectivo`): con captura, esa gaveta; sin captura, la regla de hoy; cerrada, «llegó después» (sin
 * recalcular el corte). Lo que no tiene destino queda en «Efectivo sin corte» y se vuelve a revisar en cada pasada: el lote rota por
 * `posRawData.revisadoPorConciliadorAt` (NULLS FIRST), que se escribe en CADA intento (también el fallido), así un cobro que nunca
 * tiene destino no tapa para siempre al que sí (la falla del 28-ago).
 */

/** No pisar el posting inline, que corre segundos después del commit del cobro. */
const GRACE_MS = 3 * 60 * 1000
/** Ventana de búsqueda hacia atrás: más allá de esto, un cierre ya se dio por bueno. */
const LOOKBACK_DAYS = 7
const BATCH_LIMIT = 200

type CronHandle = Pick<CronJob, 'start' | 'stop'>

export interface UnpostedCashPayment {
  id: string
  venueId: string
  orderId: string | null
  /** El turno del cobro: entre varias gavetas que cubren su llegada, gana la LIGADA (`destinoDelEfectivo`). */
  shiftId?: string | null
  status: string
  type: string | null
  method: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  amount: unknown
  tipAmount: unknown
  /** Rappi 2b: lo cobrado por cuenta de un tercero; su PAY_IN va a la misma sesión que la venta. */
  thirdPartyCashAmount?: unknown
  /** Redondeo de efectivo: lo que la cajera cobró de más o de menos; el CASH_SALE repuesto lo suma (como al cobrar). */
  cashRoundingAmount?: unknown
  processedById: string | null
  createdAt: Date
  /** Las marcas del cobro (captura: `cajaDeLaVenta`, `cajaDeLaVentaCerrada`, `ventaDeTurnoCerrado`, `cajaAlGuardar`). */
  posRawData?: Prisma.JsonValue | null
  /** Cambio: la gaveta que eligió el Cambio manda (captura); `null` = hecho sin gaveta abierta. */
  exchangeId?: string | null
  cashDrawerSessionId?: string | null
  /** Varias cajas (Task 5): la caja guardada en el pago. */
  cashRegisterId?: string | null
  sinCaja?: boolean | null
  /** Task 7: la hora segura del aparato (Task 3). `null` = desconocida: nunca se adopta de antes de abrir. */
  horaDelCobro?: Date | null
  /** Task 7: la venta tiene un reembolso en efectivo sin hora (panel, MCP) o de un aparato «Ninguna»: no se adopta de antes de abrir. */
  reembolsoQueAparta?: boolean
  /** Reembolso: su venta (`processorData.originalPaymentId`). */
  ventaId?: string | null
}

export interface ReconcilerResult {
  scanned: number
  reposted: number
  alreadyPosted: number
  /** Sin destino: quedan en «Efectivo sin corte» (también el que varias gavetas cubren sin que ninguna sea la ligada). */
  outsideDrawer: number
  notDrawerCash: number
  errors: number
  skipped: number
}

interface Dependencies {
  cron?: CronHandle
  now: () => Date
  retryEntry: typeof retry
  findUnpostedCashPayments: (since: Date, until: Date, limit: number) => Promise<UnpostedCashPayment[]>
  findUnpostedCashRefunds: (since: Date, until: Date, limit: number) => Promise<UnpostedCashPayment[]>
  /** Plan v12 §8: los avisos de caja («llegó después» y «sin corte»), después de reponer lo que se pudo. */
  avisar: (since: Date, until: Date) => Promise<unknown>
  postSale: (p: UnpostedCashPayment) => Promise<string>
  postRefund: (p: UnpostedCashPayment) => Promise<string>
  /** Plan v12 §4: la marca de rotación `posRawData.revisadoPorConciliadorAt`, en CADA intento (también el fallido). */
  marcarRevisados: (ids: string[], at: Date) => Promise<void>
}

/** El orden del lote: primero lo nunca revisado, luego lo revisado hace más tiempo (rota). */
const ORDEN_QUE_ROTA = Prisma.sql`ORDER BY (p."posRawData" ->> 'revisadoPorConciliadorAt') ASC NULLS FIRST, p."createdAt" ASC, p.id ASC`

/**
 * Candidatos a reposición: ventas en efectivo SIN alguno de sus movimientos (la venta o, Rappi 2b, su entrada por cuenta del tercero).
 * El filtro semántico fino (`paymentCountsAsDrawerCash`) se aplica en memoria; el SQL acota candidatos. Sin el filtro de «alguna gaveta
 * lo cubre»: lo decide `destinoDelEfectivo`, y lo que no tiene destino rota al final del lote.
 */
async function findUnpostedCashPaymentsDb(since: Date, until: Date, limit: number): Promise<UnpostedCashPayment[]> {
  const candidatos = await prisma.$queryRaw<
    Array<{ id: string; exchangeId: string | null; cashDrawerSessionId: string | null; reembolsoQueAparta: boolean }>
  >`
    SELECT p.id, x.id AS "exchangeId", x."cashDrawerSessionId",
      -- Task 7: venta y devoluciones juntas (un reembolso sin hora o de un aparato «Ninguna» aparta la venta de la regla 2).
      ${SQL_REEMBOLSO_QUE_APARTA} AS "reembolsoQueAparta"
    FROM "Payment" p
    LEFT JOIN "Exchange" x ON x."venueId" = p."venueId" AND x."newOrderId" = p."orderId"
      -- Sólo SUS abonos: un efectivo ya capturado puede llegar después a esa misma venta cerrada.
      AND ((x.result->'paymentIds') ? p.id)
    WHERE p.status = 'COMPLETED'
      AND p.type NOT IN ('REFUND', 'TEST')
      -- Varias cajas: el cobro de un aparato «Ninguna» no entra a ningún cajón.
      AND p."sinCaja" = false
      -- 🔴 Un pago que nació en OTRO sistema (SoftRestaurant vía pos-sync) recibió su efectivo en la caja de ESE sistema.
      AND p."originSystem" = 'AVOQADO'
      AND p."createdAt" >= ${utcTs(since)}
      AND p."createdAt" <= ${utcTs(until)}
      AND ${SQL_ES_EFECTIVO('p')}
      AND (
        (
          NOT EXISTS (
            -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
            SELECT 1 FROM "CashDrawerEvent" e
            WHERE e."venueId" = p."venueId" AND e."localId" = 'srv-cash-sale:' || p.id
          )
          -- Rappi 2b: un cobro que sólo cubrió la tarifa de Rappi no tiene venta que anotar (sin esto volvería en cada barrido).
          AND (p."thirdPartyCashAmount" IS NULL OR p.amount + p."tipAmount" > 0)
        )
        OR (
          COALESCE(p."thirdPartyCashAmount", 0) > 0
          AND NOT EXISTS (
            -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
            SELECT 1 FROM "CashDrawerEvent" t
            WHERE t."venueId" = p."venueId" AND t."localId" = 'srv-third-party:' || p.id
          )
        )
      )
    ${ORDEN_QUE_ROTA}
    LIMIT ${limit}
  `
  if (candidatos.length === 0) return []
  const rows = await prisma.payment.findMany({
    where: { id: { in: candidatos.map(c => c.id) } },
    select: {
      id: true,
      venueId: true,
      orderId: true,
      shiftId: true,
      status: true,
      type: true,
      amount: true,
      tipAmount: true,
      thirdPartyCashAmount: true,
      // Redondeo de efectivo: sin él la venta de $39.92 cobrada como $40.00 se repondría como $39.92 (sobrante falso al cerrar).
      cashRoundingAmount: true,
      processedById: true,
      createdAt: true,
      horaDelCobro: true,
      posRawData: true,
      cashRegisterId: true,
      sinCaja: true,
      ...TENDER_SEMANTICS_SELECT,
    },
    take: limit,
  })
  const extra = new Map(candidatos.map(c => [c.id, c]))
  return rows.map(row => ({ ...row, ...extra.get(row.id) })) as UnpostedCashPayment[]
}

async function findUnpostedCashRefundsDb(since: Date, until: Date, limit: number): Promise<UnpostedCashPayment[]> {
  const refundLocalIdPrefix = cashRefundDrawerLocalId('')
  const candidates = await prisma.$queryRaw<
    Array<{ id: string; exchangeId: string | null; cashDrawerSessionId: string | null; ventaId: string | null }>
  >`
    SELECT p.id, x.id AS "exchangeId", x."cashDrawerSessionId", p."processorData" ->> 'originalPaymentId' AS "ventaId"
    FROM "Payment" p
    LEFT JOIN "Exchange" x ON x."venueId" = p."venueId"
      AND p."processorData"->'exchange'->>'role' = ${EXCHANGE_REFUND_ROLE.DIFFERENCE}
      AND x.id = p."processorData"->'exchange'->>'exchangeId'
    WHERE p.status = 'COMPLETED'
      AND p.type = 'REFUND'
      AND p."sinCaja" = false
      AND p."originSystem" = 'AVOQADO'
      AND p."createdAt" >= ${utcTs(since)}
      AND p."createdAt" <= ${utcTs(until)}
      AND ${SQL_ES_EFECTIVO('p')}
      AND NOT EXISTS (
        -- ve-posteriores: conciliador: anti-join por llave (lo que llegó después ya está anotado)
        SELECT 1 FROM "CashDrawerEvent" e
        WHERE e."venueId" = p."venueId" AND e."localId" = ${refundLocalIdPrefix} || p.id
      )
    ${ORDEN_QUE_ROTA}
    LIMIT ${limit}
  `
  if (candidates.length === 0) return []
  const rows = await prisma.payment.findMany({
    where: { id: { in: candidates.map(candidate => candidate.id) } },
    select: {
      id: true,
      venueId: true,
      orderId: true,
      shiftId: true,
      status: true,
      type: true,
      amount: true,
      tipAmount: true,
      processedById: true,
      createdAt: true,
      posRawData: true,
      cashRegisterId: true,
      sinCaja: true,
      ...TENDER_SEMANTICS_SELECT,
    },
    take: limit,
  })
  const extra = new Map(candidates.map(c => [c.id, c]))
  return rows.map(row => ({ ...row, ...extra.get(row.id) })) as UnpostedCashPayment[]
}

/** Lo que `destinoDelEfectivo` necesita de un candidato (sin captura): la regla de hoy. */
export function pagoParaElCajon(p: UnpostedCashPayment): PagoParaElCajon {
  return {
    venueId: p.venueId,
    caja: cajaDelPago(p),
    llegada: p.createdAt,
    horaDelCobro: p.horaDelCobro ?? null,
    shiftId: p.shiftId ?? null,
    reembolsosEnEfectivo: p.reembolsoQueAparta ? [{ horaDelCobro: null }] : [],
    porCuentaDeTercero: Number(p.thirdPartyCashAmount ?? 0) > 0,
  }
}

const delCambio = (p: UnpostedCashPayment) => (p.exchangeId ? { exchange: { sesionId: p.cashDrawerSessionId ?? null } } : {})

export const defaults: Dependencies = {
  avisar: (since, until) => barrerAvisosDeCaja(since, until),
  now: () => new Date(),
  retryEntry: retry,
  findUnpostedCashPayments: findUnpostedCashPaymentsDb,
  findUnpostedCashRefunds: findUnpostedCashRefundsDb,
  postSale: p =>
    postCashSaleToDrawer({
      venueId: p.venueId,
      paymentId: p.id,
      caja: cajaDelPago(p),
      orderId: p.orderId,
      status: p.status,
      type: p.type,
      amount: p.amount as never,
      tipAmount: p.tipAmount as never,
      thirdPartyCashAmount: (p.thirdPartyCashAmount ?? null) as never,
      cashRoundingAmount: (p.cashRoundingAmount ?? null) as never,
      method: p.method,
      fundsFlow: p.fundsFlow,
      tenderTypeId: p.tenderTypeId,
      tenderCountsAsCash: p.tenderCountsAsCash,
      staffId: p.processedById,
      posRawData: p.posRawData ?? null,
      shiftId: p.shiftId ?? null,
      horaDelCobro: p.horaDelCobro ?? null,
      llegada: p.createdAt,
      reembolsoQueAparta: p.reembolsoQueAparta === true,
      ...delCambio(p),
    }),
  postRefund: p =>
    postCashRefundToDrawer({
      venueId: p.venueId,
      refundPaymentId: p.id,
      caja: cajaDelPago(p),
      orderId: p.orderId,
      reason: p.exchangeId ? 'Cambio de producto' : undefined,
      // 🔴 Venta + propina: el cajón sólo ve billetes y el CASH_SALE original entró como la SUMA.
      amount: new Decimal(String(p.amount ?? 0)).plus(new Decimal(String(p.tipAmount ?? 0))),
      method: p.method,
      fundsFlow: p.fundsFlow,
      tenderTypeId: p.tenderTypeId,
      tenderCountsAsCash: p.tenderCountsAsCash,
      staffId: p.processedById,
      posRawData: p.posRawData ?? null,
      llegada: p.createdAt,
      ventaId: p.ventaId ?? null,
      // Codex v12 r1 #3: su turno desempata entre gavetas encimadas, como en develop.
      shiftId: p.shiftId ?? null,
      ...delCambio(p),
    }),
  marcarRevisados: async (ids, at) => {
    if (ids.length === 0) return
    // SQL crudo a propósito: no toca `updatedAt` (las apps no deben ver el pago como cambiado por una marca interna).
    await prisma.$executeRaw`
      UPDATE "Payment"
      SET "posRawData" = COALESCE("posRawData", '{}'::jsonb) || jsonb_build_object('revisadoPorConciliadorAt', ${at.toISOString()}::text)
      WHERE id IN (${Prisma.join(ids)})`
  },
}

export class CashDrawerReconcilerJob {
  private readonly d: Dependencies
  private readonly cron: CronHandle
  private running = false

  constructor(overrides: Partial<Dependencies> = {}) {
    this.d = { ...defaults, ...overrides }
    this.cron =
      overrides.cron ??
      scheduleJob(
        'cash-drawer-reconciler',
        DATABASE_JOB_SCHEDULES.cashDrawerReconciler,
        () => {
          void this.runNow().catch(error => logger.error('Cash drawer reconcile failed', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Cash drawer reconciler started')
  }

  stop(): void {
    this.cron.stop()
    logger.info('Cash drawer reconciler stopped')
  }

  async runNow(): Promise<ReconcilerResult> {
    const empty: ReconcilerResult = { scanned: 0, reposted: 0, alreadyPosted: 0, outsideDrawer: 0, notDrawerCash: 0, errors: 0, skipped: 0 }
    if (this.running) return { ...empty, skipped: 1 }
    this.running = true
    try {
      const now = this.d.now()
      const until = new Date(now.getTime() - GRACE_MS)
      const since = new Date(now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000)

      // La lectura de entrada va con retry: es la que muere en la estampida de crons (regla del repo).
      const [sales, refunds] = await this.d.retryEntry(
        () =>
          Promise.all([
            this.d.findUnpostedCashPayments(since, until, BATCH_LIMIT),
            this.d.findUnpostedCashRefunds(since, until, BATCH_LIMIT),
          ]),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cash-drawer-reconciler.find' },
      )

      const result: ReconcilerResult = { ...empty, scanned: sales.length + refunds.length }
      const repostedByVenue = new Map<string, number>()

      const handle = async (p: UnpostedCashPayment, post: (p: UnpostedCashPayment) => Promise<string>) => {
        try {
          if (!paymentCountsAsDrawerCash(p)) {
            result.notDrawerCash += 1
            return
          }
          const outcome = await post(p)
          if (outcome === 'POSTED') {
            result.reposted += 1
            repostedByVenue.set(p.venueId, (repostedByVenue.get(p.venueId) ?? 0) + 1)
          } else if (outcome === 'ALREADY_POSTED') result.alreadyPosted += 1
          else if (outcome === 'NOT_DRAWER_CASH') result.notDrawerCash += 1
          else if (outcome === 'NO_OPEN_DRAWER') result.outsideDrawer += 1
          else result.errors += 1
        } catch (error) {
          result.errors += 1
          logger.error('[CASH-DRAWER] reconcile: falló reponer un movimiento', {
            paymentId: p.id,
            venueId: p.venueId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      for (const p of sales) await handle(p, this.d.postSale)
      for (const p of refunds) await handle(p, this.d.postRefund)

      // Plan v12 §4: cada intento rota al final del siguiente lote, también el fallido. Nunca tumba la pasada.
      await this.d
        .marcarRevisados(
          [...sales, ...refunds].map(p => p.id),
          now,
        )
        .catch(error => logger.error('[CASH-DRAWER] reconcile: no se pudo marcar el lote como revisado', { error }))

      // Plan v12 §8: los avisos van después de reponer (lo que se repuso ya no es «sin corte»). Nunca tumban la pasada.
      await this.d
        .avisar(since, until)
        .catch(error => logger.error('[CASH-DRAWER] reconcile: falló el barrido de avisos de caja', { error }))

      // Reponer algo ES una anomalía (el posting inline falló): va a la bitácora del venue.
      for (const [venueId, count] of repostedByVenue) {
        void logAction({
          venueId,
          action: 'CASH_DRAWER_EVENT_REPOSTED',
          entity: 'CashDrawerSession',
          entityId: venueId,
          data: { count, window: { since: since.toISOString(), until: until.toISOString() } },
        })
      }

      if (result.reposted || result.errors) logger.warn('💵 [CASH-DRAWER] reconcile', result)
      else logger.debug('💵 [CASH-DRAWER] reconcile', result)
      return result
    } finally {
      this.running = false
    }
  }
}

export const cashDrawerReconcilerJob = new CashDrawerReconcilerJob()
