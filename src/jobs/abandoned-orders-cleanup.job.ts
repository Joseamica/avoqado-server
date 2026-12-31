// jobs/abandoned-orders-cleanup.job.ts

import { CronJob } from 'cron'
import { Prisma } from '@prisma/client'
import prisma from '../utils/prismaClient'
import { withDeadlockRetry } from '../utils/serializableRetry'
import logger from '../config/logger'
import { conNegocio } from '../services/demo/candadoDemo'
import { scheduleJob } from '../observability/jobContext'
import { lockExistingOrderForPayment } from '../services/shared/paymentShiftClaim'
import { devolverCanjesDeVentaAnuladaEnTx } from '../services/shared/orderCancelGuard'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'
import { devolverUsosDeCuentaQueSeBorraEnTx } from '../services/shared/usoDelDescuento'
import { SQL_ES_VENTA_DE_COBRAR } from '../services/shared/ventaDeCobrar'
import { premioEsComboSql } from '../services/wallet/ventaConCombo'
import {
  aprobadoVinculadoDeLaFilaSql,
  evidenciaDeConciliacionDeLaFilaSql,
  hayDineroDeSusIntentosDeLaFilaSql,
  pagoLigadoDeLaFilaSql,
} from '../services/tpv/evidenciaPositivaSql'
import type { TxConReintento } from '../utils/serializableRetry'

/**
 * Qué es una orden abandonada — UNA sola definición, evaluada dos veces: al elegir candidatas y otra vez bajo el candado
 * de la orden, justo antes de borrarla. `Payment` y `OrderItem` cuelgan de la orden con `onDelete: Cascade`, así que sin
 * la segunda lectura un cobro o un renglón que entrara entre las dos se iba con la orden, sin rastro.
 *
 * Una solicitud de cobro a la terminal nombra la orden SIN llave foránea: la protege (una aprobación tardía tiene que
 * encontrarla), salvo que sea una LÁPIDA de admisión (`FAILED` + `REJECTED_…`, ver `terminal-payment.service.ts`), que
 * prueba que ese cobro nunca se creó. Va DENTRO de la selección: una orden protegida no puede ocupar el lote y atorar para
 * siempre a las que sí están abandonadas. El `IS NOT NULL` no es adorno: un FAILED sin código debe proteger, y sin él el
 * `NOT (…)` de un NULL la dejaría pasar.
 *
 * hz:0dc01bdd:D2: además de lo «para llevar», la venta de Cobrar que la TPV nueva guarda «En el local». Con mesa, nunca: la tablet deja
 * marcar una mesa «Para llevar», y vacía es una mesa recién abierta.
 */
const abandonada = (threshold: Date): Prisma.Sql => Prisma.sql`
  (o.type = 'TAKEOUT' OR ${SQL_ES_VENTA_DE_COBRAR}) AND o."tableId" IS NULL AND o.status = 'PENDING' AND o."paymentStatus" = 'PENDING'
  AND o."createdAt" < ${utcTs(threshold)} AND o."updatedAt" < ${utcTs(threshold)}
  AND NOT EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o.id)
  AND NOT EXISTS (SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id)
  AND NOT EXISTS (
    SELECT 1 FROM "TerminalPaymentRequest" r
    WHERE r."venueId" = o."venueId" AND r."orderId" = o.id
      AND NOT (r.status = 'FAILED' AND r."failureCode" IS NOT NULL AND left(r."failureCode", 9) = 'REJECTED_')
  )`

/** Candidatas por pasada: la limpieza corre cada 15 min y alcanza el resto en las siguientes. */
const LOTE = 200

/**
 * Lo que hizo una pasada. `kept` = cambió o empezó a usarse después de elegirla; `failed` = no se pudo borrar; `cancelled` =
 * traía canjes de lealtad: se devolvieron y la venta se anuló en vez de borrarse (hz:a8104ac8:D1).
 */
export interface ResultadoDeLimpieza {
  selected: number
  deleted: number
  cancelled: number
  kept: number
  failed: number
}

interface Candidata {
  id: string
  venueId: string
  orderNumber: string
  type: string
  createdAt: Date
  tableNumber: string | null
}

/**
 * Job que limpia órdenes abandonadas (vacías sin items)
 *
 * **Problema**: Cuando el usuario hace "Pedido rápido" pero presiona Atrás,
 * la orden queda creada en estado PENDING sin items, acumulándose en el sistema.
 *
 * **Solución**: Auto-eliminar órdenes que:
 * - ✅ Tienen 0 items y 0 cobros (de cualquier estado)
 * - ✅ Status = PENDING (no han sido pagadas)
 * - ✅ Creadas Y tocadas por última vez hace > 30 minutos
 * - ✅ Type = TAKEOUT (no eliminar órdenes de mesas)
 * - ✅ Sin una solicitud de cobro a la terminal que la mencione (salvo una lápida de admisión)
 * Cada una se vuelve a comprobar bajo su candado antes de borrarla (ver `abandonada`).
 *
 * **Frecuencia**: Cada 15 minutos
 *
 * **Inspiración**: Toast POS usa auto-cleanup cada 30 min para "draft orders"
 */
export class AbandonedOrdersCleanupJob {
  private job: CronJob | null = null
  private readonly ABANDONMENT_THRESHOLD_MINUTES = 30
  private readonly CRON_PATTERN = '*/15 * * * *' // Every 15 minutes
  private readonly lote: number
  /** S3: la vuelta propia del combo no cobrado, cada 5 min. */
  private comboJob: CronJob | null = null
  private readonly liberarCombo: (c: CandidataCombo, umbral: Date) => Promise<DesenlaceDelCombo>
  private readonly ahora: () => number
  private readonly plazoDeLaVuelta: number
  /** Qué vuelta manda: una vuelta que venció por plazo y despierta tarde ve que ya no es la suya y se detiene. */
  private vueltaDelComboActual = 0
  /** Dónde sigue la vuelta del combo; al llegar al final vuelve al principio. */
  private cursorDelCombo: { createdAt: Date; id: string } | null = null
  private comboEnCurso = false

  constructor(
    opts: {
      lote?: number
      /** Para pruebas: quién cancela una candidata del combo. */
      liberarCombo?: (c: CandidataCombo, umbral: Date) => Promise<DesenlaceDelCombo>
      /** Para pruebas: el reloj del presupuesto de la vuelta (ms). */
      ahora?: () => number
      /** Para pruebas: el plazo total de una vuelta (ms). */
      plazoDeLaVueltaMs?: number
    } = {},
  ) {
    this.lote = opts.lote ?? LOTE
    this.liberarCombo = opts.liberarCombo ?? liberarComboNoCobrado
    this.ahora = opts.ahora ?? Date.now
    this.plazoDeLaVuelta = opts.plazoDeLaVueltaMs ?? PLAZO_DE_LA_VUELTA_MS
    this.job = scheduleJob(
      'abandoned-orders-cleanup',
      this.CRON_PATTERN,
      this.cleanupAbandonedOrders.bind(this),
      null,
      false,
      'America/Mexico_City',
    )
    this.comboJob = scheduleJob('stamp-combo-release', '*/5 * * * *', this.vueltaDelCombo.bind(this), null, false, 'America/Mexico_City')
  }

  /**
   * Start the cleanup job
   */
  start(): void {
    this.comboJob?.start()
    if (this.job) {
      this.job.start()
      logger.info(
        `🧹 Abandoned Orders Cleanup Job started - running every 15 minutes (deletes empty TAKEOUT orders older than ${this.ABANDONMENT_THRESHOLD_MINUTES} min)`,
      )
    }
  }

  /**
   * Stop the cleanup job
   */
  stop(): void {
    this.comboJob?.stop()
    if (this.job) {
      this.job.stop()
      logger.info('🧹 Abandoned Orders Cleanup Job stopped')
    }
  }

  /**
   * Manually trigger cleanup (for testing)
   */
  async cleanupNow(): Promise<ResultadoDeLimpieza> {
    return this.runOnce()
  }

  /**
   * Main cleanup function
   * Deletes empty TAKEOUT orders older than threshold
   */
  /** What the scheduler runs: its tick type is `() => void | Promise<void>`, so the summary stays in `runOnce`. */
  private async cleanupAbandonedOrders(): Promise<void> {
    await this.runOnce()
  }

  private async vueltaDelCombo(): Promise<void> {
    await this.liberarCombosNoCobrados()
  }

  /**
   * S3: una vuelta de la venta con combo no cobrada. Páginas de `lote`, la más vieja primero, desde el cursor guardado; hasta vaciar
   * la lista o gastar el presupuesto. Una candidata que falla deja un aviso y no detiene a las de después.
   */
  async liberarCombosNoCobrados(): Promise<ResultadoDelCombo> {
    const r: ResultadoDelCombo = { revisadas: 0, canceladas: 0, seQuedan: 0, fallaron: 0 }
    if (this.comboEnCurso) return r
    this.comboEnCurso = true
    // Codex r4 #1: la vuelta entera tiene plazo (menor a los 5 min del cron). Si CUALQUIER espera de adentro no termina (un aviso
    // después de cancelar, una conexión que no llega), la vuelta regresa, suelta la bandera y la siguiente sigue: una venta atorada
    // no frena la devolución de los premios de las demás. Lo que quedó esperando corre bajo el candado y la versión de su venta.
    let plazo: NodeJS.Timeout | undefined
    try {
      const vencio = await Promise.race([
        this.recorrerCombos(r, ++this.vueltaDelComboActual).then(() => false),
        new Promise<boolean>(resolve => {
          plazo = setTimeout(() => resolve(true), this.plazoDeLaVuelta)
          plazo.unref?.()
        }),
      ])
      // La vuelta vencida deja de mandar: si su espera termina después, no sigue junto a la vuelta nueva.
      if (vencio) this.vueltaDelComboActual += 1
      if (vencio) logger.warn('⚠️ [CLEANUP] Stamp combo release round hit its deadline; the next round continues', { ...r })
      return r
    } catch (error) {
      logger.error('❌ [CLEANUP] Error during stamp combo release round:', error)
      return r
    } finally {
      if (plazo) clearTimeout(plazo)
      this.comboEnCurso = false
      if (r.revisadas > 0) logger.info('🎁 [CLEANUP] Stamp combo release round', r)
    }
  }

  /** El recorrido de una vuelta; anota en `r` conforme avanza (la vuelta puede regresar por plazo antes de que termine). */
  private async recorrerCombos(r: ResultadoDelCombo, vuelta: number): Promise<void> {
    const sigoYo = () => vuelta === this.vueltaDelComboActual
    const inicio = this.ahora()
    const umbral = new Date(Date.now() - PLAZO_SIN_INTENTOS_MS)
    for (;;) {
      // Codex r3 #1: con el minuto gastado no se empieza otra página (la primera candidata de la vuelta siempre se procesa).
      if (r.revisadas > 0 && this.ahora() - inicio >= PRESUPUESTO_DE_LA_VUELTA_MS) return
      if (!sigoYo()) return
      const cursor = this.cursorDelCombo
      const sql = await consultaDelCombo(
        umbral,
        Prisma.sql`${cursor ? Prisma.sql`AND (o."createdAt", o.id) > (${utcTs(cursor.createdAt)}, ${cursor.id})` : Prisma.empty}
          ORDER BY o."createdAt" ASC, o.id ASC
          LIMIT ${this.lote}`,
      )
      // Codex r3 #1 y r4 #1: la consulta también tiene tope. 30 s y no 5: con 5, una base lenta la vencía en cada vuelta y el
      // cursor no avanzaba nunca; 30 s caben en el plazo de la vuelta y no dejan una conexión esperando para siempre.
      const pagina = await retry(
        () =>
          prisma.$transaction(
            async tx => {
              await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '30s'`)
              return tx.$queryRaw<CandidataCombo[]>(sql)
            },
            // El tope de Prisma (5 s por defecto) no debe ganarle al de la consulta.
            { timeout: 31_000, maxWait: 5_000 },
          ),
        {
          retries: 2,
          initialDelay: 1500,
          shouldRetry: shouldRetryDbConnectionError,
          context: 'abandoned-orders-cleanup.findStampCombos',
        },
      )
      for (const c of pagina) {
        // Codex r2 #1: la primera candidata de la vuelta siempre se procesa (aunque la consulta gastara el minuto): el cursor avanza.
        if (!sigoYo()) return
        if (r.revisadas > 0 && this.ahora() - inicio >= PRESUPUESTO_DE_LA_VUELTA_MS) return
        r.revisadas += 1
        // Codex r4 #1: el cursor avanza ANTES de esperar a la candidata: si su espera no termina, la siguiente vuelta sigue con
        // las de después en vez de volver a ella.
        this.cursorDelCombo = { createdAt: c.createdAt, id: c.id }
        try {
          const d = await this.liberarCombo(c, umbral)
          if (d === 'cancelada') r.canceladas += 1
          else r.seQuedan += 1
        } catch (error) {
          r.fallaron += 1
          conNegocio(c.venueId, () =>
            logger.warn(`⚠️ [CLEANUP] Could not release stamp combo sale ${c.orderNumber}`, {
              error: error instanceof Error ? error.message : String(error),
            }),
          )
        }
      }
      if (!sigoYo()) return
      if (pagina.length < this.lote) {
        this.cursorDelCombo = null
        return
      }
    }
  }

  private async runOnce(): Promise<ResultadoDeLimpieza> {
    const result: ResultadoDeLimpieza = { selected: 0, deleted: 0, cancelled: 0, kept: 0, failed: 0 }
    try {
      const thresholdDate = new Date()
      thresholdDate.setMinutes(thresholdDate.getMinutes() - this.ABANDONMENT_THRESHOLD_MINUTES)

      logger.debug(`🧹 [CLEANUP] Checking for abandoned orders (empty, PENDING, TAKEOUT, created before ${thresholdDate.toISOString()})`)

      // Find abandoned orders: the database applies the whole rule and caps the batch, oldest first with a unique tie-breaker.
      const emptyOrders = await retry(
        () =>
          prisma.$queryRaw<Candidata[]>`
            SELECT o.id, o."venueId", o."orderNumber", o.type::text AS type, o."createdAt", t.number AS "tableNumber"
            FROM "Order" o
            LEFT JOIN "Table" t ON t.id = o."tableId"
            WHERE ${abandonada(thresholdDate)}
            ORDER BY o."createdAt" ASC, o.id ASC
            LIMIT ${this.lote}`,
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'abandoned-orders-cleanup.findAbandoned' },
      )
      result.selected = emptyOrders.length

      if (emptyOrders.length === 0) {
        logger.debug('🧹 [CLEANUP] No abandoned orders found')
        return result
      }

      logger.info(`🧹 [CLEANUP] Found ${emptyOrders.length} abandoned empty orders to delete`)

      for (const order of emptyOrders) {
        try {
          // Lock the order, reread the SAME rule, and only then delete. A payment or item written concurrently holds the
          // order's foreign-key lock, so the lock waits for it and the reread sees it: the order is kept.
          const desenlace = await withDeadlockRetry(
            async tx => {
              if (!(await lockExistingOrderForPayment(tx, { venueId: order.venueId, orderId: order.id }))) return false
              const still = await tx.$queryRaw<Array<{ id: string }>>`
                SELECT o.id FROM "Order" o WHERE o.id = ${order.id} AND o."venueId" = ${order.venueId} AND ${abandonada(thresholdDate)}`
              if (still.length === 0) return false
              // 🔴 LEALTAD (hz:a8104ac8:D1, Codex r1 #3 y r2 #2): una venta vacía puede traer un canje de CUENTA (puntos o premio de
              // sellos) que sobrevivió a quitar sus renglones. Se devuelve en esta misma transacción, y esa venta NO se borra: se
              // anula. Borrada, un reintento de su creación (misma `externalId`) ya no la encontraría, crearía otra y volvería a
              // quemar el premio recién devuelto; anulada, el reintento la encuentra y el canje sobre una anulada se rechaza.
              const canjes = await devolverCanjesDeVentaAnuladaEnTx(tx, {
                venueId: order.venueId,
                orderId: order.id,
                camino: 'abandonedOrdersCleanup',
              })
              if (canjes.filasQuitadas > 0) {
                await tx.order.update({ where: { id: order.id }, data: { status: 'CANCELLED', version: { increment: 1 } } })
                return 'cancelled' as const
              }
              // D19 (encargo 01765a, Codex r1 #4): el descuento de cuenta del POS ya sumó su uso al tope del catálogo; la cuenta vacía
              // se borra con sus filas (en cascada), así que el uso se devuelve antes, en esta misma transacción.
              await devolverUsosDeCuentaQueSeBorraEnTx(tx, order.venueId, order.id)
              await tx.order.delete({ where: { id: order.id } })
              return true
            },
            { etiqueta: 'runOnce', timeout: 15_000, maxWait: 5_000 },
          )
          if (desenlace === 'cancelled') {
            result.cancelled += 1
            logger.info(`  🎁 Cancelled order ${order.orderNumber}: its loyalty redemptions went back to the customer`)
            continue
          }
          if (!desenlace) {
            result.kept += 1
            logger.info(`  ↩️  Kept order ${order.orderNumber}: it changed or is in use since it was selected`)
            continue
          }
          result.deleted += 1
          const age = Math.floor((Date.now() - new Date(order.createdAt).getTime()) / (1000 * 60))
          logger.info(
            `  🗑️  Deleted order ${order.orderNumber} (${order.type}, created ${age} min ago, table: ${order.tableNumber || 'N/A'})`,
          )
        } catch (error) {
          // One order that cannot go (for example, a restricted child) must not stop the rest of the batch.
          result.failed += 1
          conNegocio(order.venueId, () => logger.error(`❌ [CLEANUP] Could not delete abandoned order ${order.orderNumber}:`, error))
        }
      }

      logger.info(
        `✅ [CLEANUP] Deleted ${result.deleted} abandoned orders (cancelled ${result.cancelled}, kept ${result.kept}, failed ${result.failed})`,
      )
    } catch (error) {
      result.failed += 1
      logger.error('❌ [CLEANUP] Error during abandoned orders cleanup:', error)
    }
    return result
  }

  /**
   * Get job status information
   */
  getJobStatus(): {
    isRunning: boolean
    cronPattern: string
    thresholdMinutes: number
    nextRun: string | null
  } {
    return {
      isRunning: !!this.job,
      cronPattern: this.CRON_PATTERN,
      thresholdMinutes: this.ABANDONMENT_THRESHOLD_MINUTES,
      nextRun: this.job?.nextDate()?.toISO() || null,
    }
  }
}

/* ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * S3 (hz:ca384958:D3): la venta con combo que nadie cobra.
 *
 * Una venta viva con la fila de un premio combo, sin ningún pago que cuente, de más de $0 o pedida con tarjeta, sin ningún cobro de
 * terminal en duda ni vetado, y 10 min sin intentos: su último cobro de terminal quedó «no se cobró» hace más de 10 min, o no tiene
 * ninguno, es de tarjeta y nació hace más de 10 min. Se cancela (el premio vuelve) en su propia vuelta, cada 5 min.
 * La regla se evalúa dos veces: al elegir y otra vez bajo el candado de la venta, con su versión.
 * ──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** Minutos sin intentos de cobro antes de soltar el combo. */
export const PLAZO_SIN_INTENTOS_MS = 10 * 60_000
/** Tope de cada vuelta: lo que no alcance, lo sigue la siguiente desde el cursor. */
const PRESUPUESTO_DE_LA_VUELTA_MS = 60_000
/** Plazo total de una vuelta, pase lo que pase adentro: menor a los 5 min del cron, para que la siguiente nunca se salte. */
const PLAZO_DE_LA_VUELTA_MS = 4 * 60_000
/**
 * Sólo ventas de los últimos 7 días: una venta con combo es candidata minutos después de nacer, y así la consulta recorre un rango de
 * `Order_createdAt_idx` (luego `OrderDiscount_orderId_idx` y `StampReward_orderDiscountId_key`) en vez de todos los premios canjeados.
 * Límite declarado: una que siga vetada más de 7 días ya no la suelta la limpieza; la cancela la caja.
 */
const VENTANA_DEL_COMBO_MS = 7 * 24 * 60 * 60_000

export interface CandidataCombo {
  id: string
  venueId: string
  orderNumber: string
  version: number
  createdAt: Date
  rewardId: string
  causa: 'NOT_CHARGED' | 'SIN_COBRO_10_MIN'
}

export type DesenlaceDelCombo = 'cancelada' | 'seQueda'

/** Bajo el candado la venta ya no cumple la regla (cambió, la cobraron, alguien intentó otra vez): se queda como está. */
class SeQueda extends Error {}

/** Lo común de elegir y releer: la venta, su premio combo y su último cobro de terminal (sin lápidas). */
async function consultaDelCombo(umbral: Date, filtro: Prisma.Sql): Promise<Prisma.Sql> {
  // Import dinámico: el servicio de terminal arrastra sockets y el registro de terminales.
  const {
    noEsLapidaSql: noLapida,
    sinAfirmacionDeLaTerminalSql,
    unresolvedFinancialOutcomeSql,
  } = await import('../services/terminal-payment.service')
  return Prisma.sql`
    SELECT o.id, o."venueId", o."orderNumber", o.version, o."createdAt", sr.id AS "rewardId",
           CASE WHEN u.id IS NULL THEN 'SIN_COBRO_10_MIN' ELSE 'NOT_CHARGED' END AS causa
    FROM "StampReward" sr
    JOIN "OrderDiscount" d ON d.id = sr."orderDiscountId"
    JOIN "Order" o ON o.id = d."orderId" AND o."venueId" = sr."venueId"
    LEFT JOIN LATERAL (
      SELECT r.id, r.status, r."updatedAt", r."noResponseAt" FROM "TerminalPaymentRequest" r
      WHERE r."venueId" = o."venueId" AND r."orderId" = o.id AND ${noLapida('r')}
      ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1) u ON true
    WHERE o."createdAt" >= ${utcTs(new Date(umbral.getTime() - VENTANA_DEL_COMBO_MS))}
      AND sr.status = 'REDEEMED' AND sr."orderDiscountId" IS NOT NULL AND ${premioEsComboSql('sr')}
      AND o.status NOT IN ('CANCELLED', 'DELETED')
      AND NOT EXISTS (
        SELECT 1 FROM "Payment" p WHERE p."venueId" = o."venueId" AND p."orderId" = o.id AND p.status = 'COMPLETED'
          AND (p.type IS NULL OR p.type <> 'REFUND'))
      -- hz:8095744c:D14: un pedido en línea no es una venta abandonada: tiene su propio plazo, y vencerlo o cancelarlo devuelve su premio.
      AND NOT EXISTS (SELECT 1 FROM "OnlineOrder" oo WHERE oo."orderId" = o.id)
      AND (o.total > 0 OR o."stampRewardRequest"->>'metodo' = 'CARD')
      AND NOT EXISTS (
        SELECT 1 FROM "TerminalPaymentRequest" r
        WHERE r."venueId" = o."venueId" AND r."orderId" = o.id AND ${noLapida('r')}
          AND (${unresolvedFinancialOutcomeSql('r')}
            OR NOT ${sinAfirmacionDeLaTerminalSql(Prisma.raw('r."resultJson"'))}
            OR EXISTS (${aprobadoVinculadoDeLaFilaSql('r')})
            OR EXISTS (${pagoLigadoDeLaFilaSql('r')})
            OR EXISTS (${evidenciaDeConciliacionDeLaFilaSql('r')})
            OR ${hayDineroDeSusIntentosDeLaFilaSql('r')}))
      AND (
        (u.id IS NOT NULL AND u.status::text <> 'COMPLETED'
          AND GREATEST(u."updatedAt", coalesce(u."noResponseAt", u."updatedAt")) < ${utcTs(umbral)})
        OR (u.id IS NULL AND o."stampRewardRequest"->>'metodo' = 'CARD' AND o."createdAt" < ${utcTs(umbral)}))
      ${filtro}`
  // La contradicción de procedencia de `sinVetoDeDineroSql` (`contradiccionDeProcedenciaSql`) no tiene forma correlacionada: aquí
  // no filtra, y la revisa `aprobacionPorRegistrarDeLaOrdenEnTx` bajo el candado (una vetada así da 409 y se queda).
}

/** Cancela UNA candidata si bajo el candado sigue cumpliendo la regla. Cada candidata con sus propios topes de tiempo. */
export async function liberarComboNoCobrado(c: CandidataCombo, umbral: Date): Promise<DesenlaceDelCombo> {
  const { cancelOrderInTransaction, publishCancelledOrder } = await import('../services/mobile/order.mobile.service')
  const sigueSql = await consultaDelCombo(
    umbral,
    Prisma.sql`AND o.id = ${c.id} AND o."venueId" = ${c.venueId} AND o.version = ${c.version} AND sr.id = ${c.rewardId}`,
  )
  let result: Awaited<ReturnType<typeof cancelOrderInTransaction>>
  try {
    result = await withDeadlockRetry(
      async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '5s'`)
        return cancelOrderInTransaction(
          tx,
          c.venueId,
          c.id,
          MOTIVO_COMBO_NO_COBRADO,
          undefined,
          async (dentro: TxConReintento) => {
            const data = { orderId: c.id, rewardId: c.rewardId, causa: c.causa, orderNumber: c.orderNumber }
            await dentro.activityLog.create({
              data: {
                action: 'ORDER_CANCELLED',
                entity: 'Order',
                entityId: c.id,
                staffId: null,
                venueId: c.venueId,
                data: { ...data, reason: MOTIVO_COMBO_NO_COBRADO },
              },
            })
            await dentro.activityLog.create({
              data: { action: 'STAMP_COMBO_SALE_RELEASED', entity: 'Order', entityId: c.id, staffId: null, venueId: c.venueId, data },
            })
          },
          {
            contarPagosRegistrados: true,
            rechazarYaCancelada: true,
            comprobarBajoElCandado: async bajo => {
              if ((await bajo.$queryRaw<unknown[]>(sigueSql)).length === 0) throw new SeQueda()
            },
          },
        )
      },
      { etiqueta: 'liberarComboNoCobrado', timeout: 5_000, maxWait: 5_000 },
    )
  } catch (error) {
    if (error instanceof SeQueda) return 'seQueda'
    const status = (error as { statusCode?: number } | null)?.statusCode
    if (status === 400 || status === 404 || status === 409) return 'seQueda'
    throw error
  }
  await publishCancelledOrder(c.venueId, result, undefined, MOTIVO_COMBO_NO_COBRADO, undefined, { bitacoraEnLaTx: true })
  return 'cancelada'
}

const MOTIVO_COMBO_NO_COBRADO = 'Premio combo sin cobrar tras 10 min'

export interface ResultadoDelCombo {
  revisadas: number
  canceladas: number
  seQuedan: number
  fallaron: number
}

// Export singleton instance
export const abandonedOrdersCleanupJob = new AbandonedOrdersCleanupJob()
