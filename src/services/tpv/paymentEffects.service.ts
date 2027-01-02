import { randomUUID } from 'crypto'
import { PaymentEffect, Prisma, PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { isSerializationFailure } from '@/utils/serializableRetry'
import logger from '@/config/logger'
import { SELECT_MARCA_DE_CUENTA_DE_TARJETAS, esCuentaDeTarjetasSeleccionada } from '@/services/giftCards/giftCardMarks'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { esVentaNuevaDeCambio, sqlOrigenEconomico } from '@/services/exchanges/exchangeMarks'
import {
  ORDER_LOCK_WAIT_BUDGET,
  esVentaDeCajaCerrada,
  esVentaDeTurnoCerrado,
  lockExistingOrderForPayment,
} from '@/services/shared/paymentShiftClaim'
import type { ReferidoDelCobro } from '@/services/referrals/referidoDeLaVenta'
import { aCentavos } from '@/services/shared/repartoDescuento'
import { TENDER_SEMANTICS_SELECT, paymentCountsAsDrawerCash } from '@/services/shared/tenderSemantics'

/**
 * `AVISO_TURNO_CERRADO` (S3 «Efectivo sin red en el turno correcto»): el aviso al gerente de una venta de la cola que quedó APARTE
 * porque su turno (o su caja sin turno) ya se había cerrado. Nace en la transacción del cobro y es el ÚNICO emisor de ese aviso.
 *
 * `SUBIR_VERSION_DE_VALES` (D649, Codex r3): nace en la transacción de un reembolso que reabrió el saldo de una venta de vales cuya
 * sesión tenía otra caja. Sube la versión de esa sesión para que el POS acepte el saldo nuevo, si la subida inmediata no llegó.
 */
export type PaymentEffectKind =
  | 'REVIEW'
  | 'RECEIPT'
  | 'REFERRAL'
  | 'COMMISSION'
  | 'TRANSACTION_COST'
  | 'AVISO_TURNO_CERRADO'
  | 'LOYALTY_POINTS_REVERSAL'
  | 'STAMP_REVERSAL'
  | 'SUBIR_VERSION_DE_VALES'
  | 'AVISO_COBRO_SIN_PERMISO'
export type PaymentEffectInput = {
  venueId: string
  paymentId: string
  orderId: string | null
  kind: PaymentEffectKind
  dedupeKey: string
  payload: Prisma.InputJsonValue
  /** Codex R4-4: una obligación que su propio registrador va a cumplir en la misma petición puede nacer con el primer intento diferido. */
  nextAttemptAt?: Date
}
export type PaymentEffectClaim = PaymentEffectInput & { id: string; attempts: number; claimToken: string; leaseUntil: Date }
const COMMISSION_REVIEW_REASON = 'COMMISSION_SNAPSHOT_REQUIRES_REVIEW'
/** Un reverso de comisión cuya comisión original todavía no tiene fila: espera sin gastar intentos. */
const COMMISSION_AWAITS_ORIGINAL = 'COMMISSION_AWAITS_ORIGINAL'
/** La misma espera pasado el umbral: sigue sin tope y sin DEAD_LETTER, pero ya pide revisar la comisión del cobro original. */
const COMMISSION_AWAITS_ORIGINAL_OVERDUE = 'COMMISSION_AWAITS_ORIGINAL_OVERDUE'
/** Desde que nace el efecto: a partir de aquí la espera de la comisión original se escala (como el costo diferido). */
const ESPERA_DE_COMISION_ORIGINAL_VENCE_MS = 24 * 60 * 60_000
const MAX_ATTEMPTS = 6
/** S3: cada cuánto se reintenta un aviso de venta apartada que todavía no consta (sin gastar intentos). */
const ESPERA_DEL_AVISO_MS = 5 * 60_000
/**
 * S3: el aviso de una venta apartada NUNCA se descarta (Codex r1 código #4: abandonarlo rompe «el gerente recibe un aviso»), pero
 * tampoco gira en silencio (revisión de «Cobrar sin red TPV»): pasado este plazo desde que nació, se reintenta cada hora
 * (`ESPERA_DEL_AVISO_ATRASADO_MS`) y cada intento fallido queda como ERROR en el log con `AVISO_TURNO_CERRADO_ATRASADO`.
 */
export const PLAZO_DEL_AVISO_MS = 7 * 24 * 60 * 60_000
const ESPERA_DEL_AVISO_ATRASADO_MS = 60 * 60_000
/**
 * Los tipos que el agotamiento genérico (reclamo o falla) no manda a DEAD_LETTER. D8 (Codex r2 #4): el aviso de una tarjeta
 * registrada sin «Cobrar» tampoco; sus fallas son de la base y pasan solas (backoff de hasta 1 h).
 */
const AVISOS_QUE_NUNCA_SE_DESCARTAN = ['AVISO_TURNO_CERRADO', 'AVISO_COBRO_SIN_PERMISO']
const sePuedeDescartar = Prisma.sql`e.kind NOT IN (${Prisma.join(AVISOS_QUE_NUNCA_SE_DESCARTAN)})`
const nuncaSeDescarta = (kind: string) => AVISOS_QUE_NUNCA_SE_DESCARTAN.includes(kind)

/** Lo que se guarda del error del aviso: sólo códigos propios o el código/nombre del error, nunca texto arbitrario (política de arriba). */
function codigoDelErrorDelAviso(error: unknown): string {
  const mensaje = error instanceof Error ? error.message : String(error)
  if (/^AVISO_[A-Z_]+/.test(mensaje)) return mensaje.slice(0, 200)
  const codigo = (error as { code?: unknown } | null)?.code
  return typeof codigo === 'string' ? codigo : error instanceof Error ? error.name : 'ERROR'
}
const LEASE_MS = 120_000
/** D649: lo que el trabajador espera el candado de una sesión de vales antes de soltarla y reintentar más tarde. */
const ESPERA_DE_CANDADO_DE_VALES_MS = 5_000

/**
 * Codex bloque A r1 [P1]: congelar una comisión espera candados (la orden, la fila de StaffVenue de cada persona). Sin tope,
 * esa espera podía comerse los 10 s de la transacción del cobro y entonces ni el ROLLBACK TO SAVEPOINT sirve: se perdían el
 * cobro y la orden con la tarjeta ya cobrada. Con el tope, un candado vencido (55P03) cae al efecto de revisión.
 */
export const ESPERA_DE_CANDADO_DE_COMISION_MS = 2_000

/**
 * Va justo después del SAVEPOINT: acota la espera de candados SÓLO para la congelación y devuelve cómo restaurar la que
 * traía la transacción. Si la congelación falla, el ROLLBACK TO SAVEPOINT la deshace solo; si sale bien hay que restaurarla,
 * porque un `SET LOCAL` dentro de un savepoint liberado sigue vigente hasta el final de la transacción.
 */
async function acotarEsperaDeCandados(tx: Prisma.TransactionClient): Promise<() => Promise<void>> {
  const [{ previo }] = await tx.$queryRaw<Array<{ previo: string }>>`SELECT current_setting('lock_timeout') AS previo`
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${ESPERA_DE_CANDADO_DE_COMISION_MS}ms'`)
  return async () => {
    await tx.$queryRaw`SELECT set_config('lock_timeout', ${previo}, true)`
  }
}

/** Sólo nombre y código de un error: su mensaje puede traer datos del procesador o de la tarjeta. */
const rastroDelError = (error: unknown) => ({
  errorName: error instanceof Error ? error.name : typeof error,
  errorCode: (error as { code?: unknown } | null)?.code,
})

/** Must be invoked from the financial transaction; dedupe never rewrites its snapshot. */
export async function enqueuePaymentEffect(tx: Prisma.TransactionClient, input: PaymentEffectInput): Promise<void> {
  const premiaVenta = input.kind === 'COMMISSION' || input.kind === 'REFERRAL'
  const where = {
    id: input.paymentId,
    venueId: input.venueId,
    orderId: input.orderId ?? undefined,
    status: 'COMPLETED',
  } satisfies Prisma.PaymentWhereInput
  // Tarjetas de regalo (R1): la marca COMPLETA de la cuenta (⭐ B6 M2: con tarjeta y sin renglones sin ella) viaja en esta MISMA
  // lectura, y sólo para comisión y referido: sin `relationJoins` son SQL de más dentro de la transacción del cobro (con el FOR UPDATE).
  // El tender del cobro (crédito de cambio) viaja en la misma lectura, por la misma razón.
  const source: {
    orderId: string
    order?: { items?: Array<{ id: string }>; _count?: { items?: number } }
    tenderType?: { systemKind: string | null } | null
  } | null = premiaVenta
    ? await tx.payment.findFirst({
        where,
        select: { orderId: true, order: { select: SELECT_MARCA_DE_CUENTA_DE_TARJETAS }, tenderType: { select: { systemKind: true } } },
      })
    : await tx.payment.findFirst({ where, select: { orderId: true } })
  if (!source || source.orderId !== input.orderId) throw new Error('PAYMENT_EFFECT_SOURCE_MISMATCH')
  // R1 (tarjetas de regalo): VENDER tarjetas no genera comisión ni califica referidos, así que tampoco tiene reversas. Aquí pasan todas
  // esas obligaciones —la comisión congelada de cada cobro, el referido y las reversas de una devolución—. Usar la tarjeta sí comisiona:
  // la cuenta de mercancía pagada con saldo no es de tarjetas.
  // r1 (lote ⭐): el `?.` de `items` NO sobra: el reembolso de la TPV llega con `order` sin `items`.
  if (premiaVenta && esCuentaDeTarjetasSeleccionada(source.order)) return
  // Crédito de cambio (spec §7.6): ni el cobro de la venta nueva comisiona ni su devolución gemela revierte la comisión, y ninguno
  // toca referidos. Así un cambio parejo deja la comisión igual con cualquier esquema; sólo la diferencia comisiona o revierte.
  if (premiaVenta && isExchangeCreditTenderKind(source.tenderType?.systemKind)) return
  // La venta nueva de un cambio no es una compra nueva: no dispara referidos, ni con la diferencia cobrada. Su comisión sí va.
  if (input.kind === 'REFERRAL' && (await esVentaNuevaDeCambio(tx, input.orderId))) return
  // hz:de3ca3e4:D1 (plan v12 §8, A1 + v12.3 B5): un solo emisor por pago, decidido aquí. El EFECTIVO de una sucursal que ya tuvo caja
  // lo avisan «llegó después» y «sin corte» (avisosDeCaja): el aviso viejo no nace. Todo lo demás —un cobro que no es efectivo del
  // cajón (tarjeta apartada con el turno cerrado), o el efectivo de la sucursal que NUNCA tuvo caja— nace con el aviso viejo.
  if (input.kind === 'AVISO_TURNO_CERRADO') {
    const pago = await tx.payment.findFirst({ where: { id: input.paymentId, venueId: input.venueId }, select: TENDER_SEMANTICS_SELECT })
    if (
      pago &&
      paymentCountsAsDrawerCash(pago) &&
      (await tx.cashDrawerSession.findFirst({ where: { venueId: input.venueId }, select: { id: true } }))
    )
      return
  }
  await tx.paymentEffect.createMany({ data: [{ ...input, version: 1 }], skipDuplicates: true })
}

/**
 * S3 (Codex r1 código #5): un pago APARTADO (marca `ventaDeTurnoCerrado` o `cajaDeLaVentaCerrada`) que nació ANTES de este cambio no
 * tiene su efecto `AVISO_TURNO_CERRADO`; el reintento idempotente de la cola lo asegura desde lo GUARDADO. Idempotente por `dedupeKey`.
 * Codex r2 código #2: si la escritura falla, LANZA: el reintento responde error y el aparato vuelve con la misma llave (nunca un éxito
 * sin el efecto). #3: el monto es el del pago guardado, no el que trae el reintento. Sólo un pago COMPLETED (como el cobro nuevo).
 */
export async function asegurarAvisoDeVentaApartada(pago: {
  venueId: string
  paymentId: string
  orderId: string | null
  status: string
  posRawData: Prisma.JsonValue | undefined
  externalId: string
  montoPesos: Prisma.Decimal | number | string
  terminalSerial: string | null
}): Promise<void> {
  if (pago.status !== 'COMPLETED') return
  if (!esVentaDeTurnoCerrado(pago.posRawData) && !esVentaDeCajaCerrada(pago.posRawData)) return
  await prisma.$transaction(tx =>
    enqueuePaymentEffect(tx, {
      venueId: pago.venueId,
      paymentId: pago.paymentId,
      orderId: pago.orderId,
      kind: 'AVISO_TURNO_CERRADO',
      dedupeKey: 'aviso-turno-cerrado:' + pago.paymentId,
      payload: {
        externalId: pago.externalId,
        montoCents: aCentavos(pago.montoPesos),
        orderId: pago.orderId,
        terminalSerial: pago.terminalSerial,
      },
    }),
  )
}

/** Both pending and abandoned work are bounded and claimed atomically across processes. */
export async function claimPaymentEffects(input: { now: Date; limit?: number; db?: PrismaClient }): Promise<PaymentEffectClaim[]> {
  const db = input.db ?? prisma
  const limit = Number.isFinite(input.limit) ? Math.min(25, Math.max(1, Math.floor(input.limit!))) : 25
  // Retry only this entry read. Claim increments attempts and is never blindly retried.
  const pending = await retry(
    () =>
      db.paymentEffect.findFirst({
        where: {
          OR: [
            { status: 'PENDING', nextAttemptAt: { lte: input.now } },
            { status: 'PROCESSING', leaseUntil: { lte: input.now } },
          ],
        },
        select: { id: true },
      }),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'payment-effects.entry' },
  )
  if (!pending) return []
  const token = randomUUID()
  const leaseUntil = new Date(input.now.getTime() + LEASE_MS)
  const rows = await db.$queryRaw<PaymentEffect[]>(Prisma.sql`
    WITH picked AS (
      SELECT id FROM "PaymentEffect"
      WHERE (status = 'PENDING' AND "nextAttemptAt" <= ${utcTs(input.now)})
         OR (status = 'PROCESSING' AND "leaseUntil" <= ${utcTs(input.now)})
      ORDER BY "nextAttemptAt", id
      LIMIT ${limit} FOR UPDATE SKIP LOCKED
    )
    UPDATE "PaymentEffect" e SET
      status = CASE WHEN e.attempts >= ${MAX_ATTEMPTS} AND ${sePuedeDescartar} THEN 'DEAD_LETTER' ELSE 'PROCESSING' END,
      attempts = CASE WHEN e.attempts >= ${MAX_ATTEMPTS} AND ${sePuedeDescartar} THEN e.attempts ELSE e.attempts + 1 END,
      "claimToken" = CASE WHEN e.attempts >= ${MAX_ATTEMPTS} AND ${sePuedeDescartar} THEN NULL ELSE ${token} END,
      "leaseUntil" = CASE WHEN e.attempts >= ${MAX_ATTEMPTS} AND ${sePuedeDescartar} THEN NULL ELSE ${utcTs(leaseUntil)} END,
      "lastError" = CASE WHEN e.attempts >= ${MAX_ATTEMPTS} AND ${sePuedeDescartar} THEN COALESCE(e."lastError", 'LEASE_ATTEMPTS_EXHAUSTED') ELSE e."lastError" END,
      "updatedAt" = ${utcTs(input.now)}
    FROM picked WHERE e.id = picked.id RETURNING e.*
  `)
  return rows
    .filter(row => row.status === 'PROCESSING')
    .map(row => ({
      ...row,
      kind: row.kind as PaymentEffectKind,
      payload: row.payload as Prisma.InputJsonValue,
      claimToken: row.claimToken!,
      leaseUntil: row.leaseUntil!,
    }))
}

/** DB side effects and completion share a transaction. A reclaimed token cannot mutate either. */
export async function runClaimedPaymentEffect(claim: PaymentEffectClaim, db: PrismaClient = prisma): Promise<boolean> {
  const external = await db.paymentEffect.findFirst({
    where: {
      id: claim.id,
      claimToken: claim.claimToken,
      status: 'PROCESSING',
      kind: {
        in: [
          'RECEIPT',
          'REFERRAL',
          'TRANSACTION_COST',
          'AVISO_TURNO_CERRADO',
          'LOYALTY_POINTS_REVERSAL',
          'STAMP_REVERSAL',
          'SUBIR_VERSION_DE_VALES',
          'AVISO_COBRO_SIN_PERMISO',
        ],
      },
    },
  })
  if (external) {
    // These existing consumers own their transaction and dedupe. In particular,
    // referral qualification must reread an already-committed PAID order.
    if (external.kind === 'RECEIPT') {
      const { generateDigitalReceipt } = await import('./digitalReceipt.tpv.service')
      await generateDigitalReceipt(external.paymentId)
    } else if (external.kind === 'AVISO_TURNO_CERRADO') {
      // S3 (Codex plan r4 #3): termina sólo cuando consta la notificación de cada OWNER/ADMIN. Si no —una notificación que falló,
      // otra ejecución con la llave en vuelo—, vuelve a PENDIENTE SIN gastar intentos, como la espera de `TRANSACTION_COST`: un aviso
      // prometido nunca llega a DEAD_LETTER ni queda DONE sin notificación. Su dedupe por persona evita repetirlo.
      const { cierreDeLaVentaApartada, enviarAvisoDeVentaSinRed } = await import('../mobile/avisoDeVentaSinRed')
      const datos = external.payload as {
        externalId: string
        montoCents?: number
        orderId?: string
        terminalSerial?: string | null
        cashRoundingCents?: number
        cashRetainedCents?: number
      }
      try {
        // hz:de3ca3e4:D1 (v12.3 B6): un solo emisor por pago, decidido al crearlo: el barrido nuevo se salta los pagos con este efecto.
        await enviarAvisoDeVentaSinRed(external.venueId, 'TURNO_CERRADO', {
          externalId: datos.externalId,
          montoCents: datos.montoCents,
          orderId: datos.orderId,
          terminalSerial: datos.terminalSerial ?? undefined,
          // Redondeo de efectivo: el efectivo retenido y su ajuste (ausentes en avisos de antes: el texto queda como siempre).
          cashRoundingCents: datos.cashRoundingCents,
          cashRetainedCents: datos.cashRetainedCents,
          // hz:de3ca3e4:D1 (Codex a-plan r4 #5): lo que consta cerrado AHORA, no el motivo con que se apartó.
          cierre: await cierreDeLaVentaApartada(external.venueId, external.paymentId),
        })
      } catch (error) {
        const motivo = codigoDelErrorDelAviso(error)
        const atrasado = Date.now() - external.createdAt.getTime() > PLAZO_DEL_AVISO_MS
        if (atrasado) {
          logger.error('[PAYMENT EFFECT] AVISO_TURNO_CERRADO_ATRASADO: el aviso de una venta apartada lleva más de 7 días sin constar', {
            effectId: external.id,
            venueId: external.venueId,
            error: motivo,
          })
        } else {
          logger.warn('[PAYMENT EFFECT] El aviso de la venta apartada todavía no consta; se reintenta', {
            effectId: external.id,
            venueId: external.venueId,
            error: motivo,
          })
        }
        await db.paymentEffect.updateMany({
          where: { id: external.id, claimToken: claim.claimToken, status: 'PROCESSING' },
          data: {
            status: 'PENDING',
            nextAttemptAt: new Date(Date.now() + (atrasado ? ESPERA_DEL_AVISO_ATRASADO_MS : ESPERA_DEL_AVISO_MS)),
            claimToken: null,
            leaseUntil: null,
            attempts: 0,
            lastError: `${atrasado ? 'AVISO_TURNO_CERRADO_ATRASADO' : 'AVISO_TURNO_CERRADO_PENDIENTE'}: ${motivo}`,
          },
        })
        return false
      }
    } else if (external.kind === 'TRANSACTION_COST') {
      // S2 (Codex P2): costo PENDIENTE de un Payment nacido del webhook. Esperar la marca NO es un fallo: se reprograma
      // sin consumir intentos; el plazo del payload acota la espera y un error REAL sí cuenta y llega a DEAD_LETTER.
      const { settleDeferredTransactionCost } = await import('../payments/deferredTransactionCost.service')
      // Codex R6 (diseño B): la transición a DONE la hace la propia unidad de convergencia, con ESTE token, bajo la fila del
      // Payment; el CAS de abajo la encuentra hecha (count 0 con la fila DONE) y no la repite.
      const listo = await settleDeferredTransactionCost(external.paymentId, external.payload as Record<string, unknown>, new Date(), {
        tipo: 'WORKER',
        effectId: external.id,
        claimToken: claim.claimToken,
      })
      if (!listo) {
        await db.paymentEffect.updateMany({
          where: { id: external.id, claimToken: claim.claimToken, status: 'PROCESSING' },
          data: { status: 'PENDING', nextAttemptAt: new Date(Date.now() + 5 * 60_000), claimToken: null, leaseUntil: null, attempts: 0 },
        })
        return false
      }
    } else if (external.kind === 'LOYALTY_POINTS_REVERSAL') {
      const { quitarPuntosPorReembolso } = await import('../shared/puntosAlReembolsar')
      try {
        await quitarPuntosPorReembolso(external.venueId, external.paymentId)
      } catch (error) {
        // La fila sólo guarda un código: sin esto, una reversa que falla seis veces queda en DEAD_LETTER sin que nadie se entere.
        logger.error('[LEALTAD] no se pudieron quitar los puntos de una venta reembolsada; se reintenta hasta DEAD_LETTER', {
          venueId: external.venueId,
          refundPaymentId: external.paymentId,
          intento: claim.attempts,
          ...rastroDelError(error),
        })
        throw error
      }
    } else if (external.kind === 'STAMP_REVERSAL') {
      const { reverseStampForOrder } = await import('../wallet/stampLedger.service')
      try {
        if (!external.orderId) throw new Error('STAMP_REVERSAL_ORDER_REQUIRED')
        await reverseStampForOrder(external.venueId, external.orderId)
      } catch (error) {
        logger.error('[LEALTAD] no se pudo quitar el sello de una venta reembolsada; se reintenta hasta DEAD_LETTER', {
          venueId: external.venueId,
          refundPaymentId: external.paymentId,
          intento: claim.attempts,
          ...rastroDelError(error),
        })
        throw error
      }
    } else if (external.kind === 'AVISO_COBRO_SIN_PERMISO') {
      // D8: bitácora + campanita al dueño y gerentes de una tarjeta registrada desde una sesión sin «Cobrar». Lanza si no consta.
      const { escribirAvisoDeCobroSinPermiso } = await import('./avisoDeCobroSinPermiso')
      await escribirAvisoDeCobroSinPermiso(external.venueId, external.paymentId, external.payload as any)
    } else if (external.kind === 'SUBIR_VERSION_DE_VALES') {
      // D649 (Codex r3): la red de la subida de la sesión de vales que estaba tomada al reabrir un saldo. SIN la cuenta (la jerarquía
      // es sesión → vales → cuenta) y con la espera del candado acotada: un candado vencido lanza y se reintenta, sin trabar el barrido.
      // Una sesión OPEN, pagada o cancelada no se toca y el efecto termina igual.
      const { sessionId } = external.payload as { sessionId?: unknown }
      if (typeof sessionId !== 'string') throw new Error('VALES_SESSION_REQUIRED')
      const { subirVersionDeValesEnDb } = await import('../shared/saldoReabiertoAlReembolsar')
      await db.$transaction(
        async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${ESPERA_DE_CANDADO_DE_VALES_MS}ms'`)
          await subirVersionDeValesEnDb(tx, { venueId: external.venueId, sessionId })
        },
        // Que venza el candado (55P03, se reintenta) antes que la transacción.
        { timeout: ESPERA_DE_CANDADO_DE_VALES_MS * 3 },
      )
    } else if ((external.payload as { operation?: string }).operation === 'REFUND') {
      const { revertQualifiedReferral } = await import('../referrals/referralRefund.service')
      await revertQualifiedReferral({ orderId: external.orderId!, venueId: external.venueId, reason: 'ORDER_REFUNDED' })
    } else {
      const paid = await db.order.findFirst({
        where: { id: external.orderId ?? '', venueId: external.venueId, paymentStatus: 'PAID' },
        select: { id: true },
      })
      if (!paid) throw new Error('REFERRAL_AWAITS_SETTLEMENT')
      // hz:f0195707:D2: el código de un cobro sin orden previa viaja aquí; registrarlo dos veces no cuenta dos veces.
      const { referido } = external.payload as { referido?: ReferidoDelCobro }
      if (referido) {
        const { registrarReferidoDelCobro } = await import('../referrals/referidoDeLaVenta')
        await registrarReferidoDelCobro(external.venueId, paid.id, referido)
      }
      const { onOrderPaid } = await import('../referrals/referralQualification.service')
      await onOrderPaid({ orderId: paid.id, venueId: external.venueId })
    }
    // A crash after consumer commit can replay safely; a stale lease cannot mark DONE.
    const completed = await db.paymentEffect.updateMany({
      where: { id: external.id, claimToken: claim.claimToken, status: 'PROCESSING' },
      data: { status: 'DONE', completedAt: new Date(), claimToken: null, leaseUntil: null, lastError: null },
    })
    if (completed.count === 1) return true
    // Codex R6: el costo cierra DONE dentro de su unidad de convergencia (con este mismo token). Sólo cuenta como terminado
    // si la fila quedó DONE de verdad; un lease perdido (otro token) sigue sin poder marcar nada.
    if (external.kind === 'TRANSACTION_COST') {
      const fila = await db.paymentEffect.findUnique({ where: { id: external.id }, select: { status: true } })
      return fila?.status === 'DONE'
    }
    return false
  }
  return db.$transaction(async tx => {
    // Use the same lock order as financial producers (Order before its effect rows).
    if (claim.orderId) await lockExistingOrderForPayment(tx, { venueId: claim.venueId, orderId: claim.orderId })
    // R19: la raíz ya quedó tomada con las otras órdenes; esta reentrada conserva la comprobación del origen económico.
    if (claim.kind === 'COMMISSION')
      await tx.$queryRaw(Prisma.sql`
        SELECT o.id FROM "Order" o
        JOIN "Payment" original ON original."orderId" = o.id AND original."venueId" = o."venueId"
        JOIN "Payment" r ON ${sqlOrigenEconomico('r')} = original.id AND r."venueId" = original."venueId"
        WHERE r.id = ${claim.paymentId} AND r."venueId" = ${claim.venueId} AND r.type = 'REFUND'
          AND r."orderId" IS NOT DISTINCT FROM ${claim.orderId} AND o.id IS DISTINCT FROM ${claim.orderId}
        FOR UPDATE OF o`)
    const [effect] = await tx.$queryRaw<PaymentEffect[]>(Prisma.sql`
      SELECT * FROM "PaymentEffect" WHERE id = ${claim.id} AND "claimToken" = ${claim.claimToken}
      AND status = 'PROCESSING' FOR UPDATE
    `)
    if (!effect) return false
    const payload = effect.payload as Record<string, unknown>
    if (effect.kind === 'REVIEW') {
      const rating = Number(payload.rating)
      const quienCobro = typeof payload.servedById === 'string' ? payload.servedById : null
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('INVALID_REVIEW_SNAPSHOT')
      // hz:e37ffebf:D4: si quien cobró ya no es de ESTE negocio, la calificación del cliente se guarda sin persona (nunca a nombre de
      // alguien de fuera). Rechazarla la dejaba en DEAD_LETTER y nadie se enteraba.
      const servedById =
        quienCobro && (await tx.staffVenue.findFirst({ where: { venueId: effect.venueId, staffId: quienCobro }, select: { id: true } }))
          ? quienCobro
          : null
      await tx.review.createMany({
        data: [{ venueId: effect.venueId, paymentId: effect.paymentId, source: 'TPV', overallRating: rating, servedById }],
        skipDuplicates: true,
      })
    } else if (effect.kind === 'COMMISSION') {
      const { applyFrozenCommissionInTx } = await import('../dashboard/commission/commission-calculation.service')
      if (!(await applyFrozenCommissionInTx(tx, effect))) {
        // Ronda 1 de A3: el reverso espera a que exista su comisión original. Esperar NO es un fallo (mismo patrón que el costo
        // diferido): vuelve a PENDING devolviendo el intento que gastó el reclamo, así nunca llega a DEAD_LETTER por esperar.
        // Ronda 2: pasadas 24 h desde que nació, el motivo se escala a OVERDUE y se avisa UNA vez, al cruzar el umbral.
        const motivo =
          Date.now() - new Date(effect.createdAt).getTime() >= ESPERA_DE_COMISION_ORIGINAL_VENCE_MS
            ? COMMISSION_AWAITS_ORIGINAL_OVERDUE
            : COMMISSION_AWAITS_ORIGINAL
        if (motivo === COMMISSION_AWAITS_ORIGINAL_OVERDUE && effect.lastError !== COMMISSION_AWAITS_ORIGINAL_OVERDUE)
          logger.warn('[PAYMENT_EFFECTS] El reverso de una comisión lleva 24 h esperando su comisión original; revisar su efecto', {
            effectId: effect.id,
            venueId: effect.venueId,
            paymentId: effect.paymentId,
            orderId: effect.orderId,
            motivo,
          })
        await tx.paymentEffect.update({
          where: { id: effect.id },
          data: {
            status: 'PENDING',
            nextAttemptAt: new Date(Date.now() + 5 * 60_000),
            claimToken: null,
            leaseUntil: null,
            attempts: { decrement: 1 },
            lastError: motivo,
          },
        })
        return false
      }
    } else {
      throw new Error('UNSUPPORTED_PAYMENT_EFFECT')
    }
    await tx.paymentEffect.update({
      where: { id: effect.id },
      data: { status: 'DONE', completedAt: new Date(), claimToken: null, leaseUntil: null, lastError: null },
    })
    return true
  }, ORDER_LOCK_WAIT_BUDGET)
}

export async function failClaimedPaymentEffect(
  claim: PaymentEffectClaim,
  now: Date,
  _error: unknown,
  db: PrismaClient = prisma,
): Promise<boolean> {
  const effect = await db.paymentEffect.findFirst({
    where: { id: claim.id, claimToken: claim.claimToken, status: 'PROCESSING' },
    select: { lastError: true },
  })
  if (!effect) return false
  const result = await db.paymentEffect.updateMany({
    where: { id: claim.id, claimToken: claim.claimToken, status: 'PROCESSING' },
    data: {
      // S3 (Codex r1 código #4): el aviso de una venta apartada nunca se descarta por agotamiento; vuelve a pendiente sin contar intentos.
      status: claim.attempts >= MAX_ATTEMPTS && !nuncaSeDescarta(claim.kind) ? 'DEAD_LETTER' : 'PENDING',
      ...(nuncaSeDescarta(claim.kind) ? { attempts: 0 } : {}),
      nextAttemptAt: new Date(now.getTime() + Math.min(3_600_000, 30_000 * 2 ** Math.max(0, claim.attempts - 1))),
      leaseUntil: null,
      claimToken: null,
      // Do not persist arbitrary exception text: SDK/processor errors may contain card data.
      lastError: effect.lastError === COMMISSION_REVIEW_REASON ? COMMISSION_REVIEW_REASON : 'PAYMENT_EFFECT_EXECUTION_FAILED',
    },
  })
  return result.count === 1
}

/**
 * `seRepite`: quien llama corre en SERIALIZABLE y repite el cobro entero si choca (40001). Ese choque sale de aquí: atraparlo dejaba el cobro
 * guardado y su comisión por revisar. Sin él, todo se queda aquí: un cobro nunca se pierde por su comisión.
 */
export async function enqueuePaymentCommissionInTx(
  tx: Prisma.TransactionClient,
  paymentId: string,
  repartirEntre?: string[],
  { seRepite = false }: { seRepite?: boolean } = {},
): Promise<void> {
  const { freezePaymentCommissionInTx } = await import('../dashboard/commission/commission-calculation.service')
  // Optional policy reads must not abort already-captured money; an actual lost
  // DB connection still fails the financial commit and is recovered by its caller.
  await tx.$executeRawUnsafe('SAVEPOINT payment_commission_snapshot')
  try {
    const restaurarEspera = await acotarEsperaDeCandados(tx)
    await freezePaymentCommissionInTx(tx, paymentId, plan => enqueuePaymentEffect(tx, plan), repartirEntre)
    await restaurarEspera()
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT payment_commission_snapshot')
  } catch (error) {
    if (seRepite && isSerializationFailure(error)) throw error
    logger.warn('[PAYMENT_EFFECTS] Commission snapshot failed; review effect enqueued', { paymentId, ...rastroDelError(error) })
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT payment_commission_snapshot')
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { venueId: true, orderId: true } })
    await enqueuePaymentEffect(tx, {
      venueId: payment.venueId,
      paymentId,
      orderId: payment.orderId,
      kind: 'COMMISSION',
      dedupeKey: 'commission:' + paymentId + ':policy-error:v1',
      payload: { policyError: 'COMMISSION_SNAPSHOT_REQUIRES_REVIEW' },
    })
    await tx.paymentEffect.updateMany({
      where: { venueId: payment.venueId, paymentId, dedupeKey: 'commission:' + paymentId + ':policy-error:v1' },
      data: { lastError: COMMISSION_REVIEW_REASON },
    })
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT payment_commission_snapshot')
  }
}

/**
 * Puntos y sello nacen en la MISMA transacción del reembolso: el trabajador los termina si el proceso muere tras el commit.
 * hz:433063d4:D18: se encolan siempre; si esta devolución quita algo en una cuenta con paquete lo decide cada reversa al correr
 * (`devolucionQuitaLealtad`), con la fila ya guardada.
 */
export async function enqueueLoyaltyReversalsInTx(
  tx: Prisma.TransactionClient,
  refund: { venueId: string; refundPaymentId: string; orderId: string | null },
): Promise<void> {
  await enqueuePaymentEffect(tx, {
    venueId: refund.venueId,
    paymentId: refund.refundPaymentId,
    orderId: refund.orderId,
    kind: 'LOYALTY_POINTS_REVERSAL',
    dedupeKey: `loyalty-points-refund:${refund.refundPaymentId}:v1`,
    payload: {},
  })
  if (refund.orderId) await enqueueStampReversalInTx(tx, { ...refund, orderId: refund.orderId })
}

export function enqueueStampReversalInTx(
  tx: Prisma.TransactionClient,
  refund: { venueId: string; refundPaymentId: string; orderId: string },
): Promise<void> {
  return enqueuePaymentEffect(tx, {
    venueId: refund.venueId,
    paymentId: refund.refundPaymentId,
    orderId: refund.orderId,
    kind: 'STAMP_REVERSAL',
    dedupeKey: `stamp-refund:${refund.refundPaymentId}:v1`,
    payload: {},
  })
}

/** Refund money and its deferred reversals commit together under the original Order lock. */
export async function enqueueRefundPaymentEffectsInTx(
  tx: Prisma.TransactionClient,
  refundPaymentId: string,
  originalPaymentId: string,
): Promise<void> {
  const { createRefundCommission } = await import('../dashboard/commission/commission-calculation.service')
  // El sobre conserva la orden de SU cobro; sólo el cálculo congelado se atribuye a la raíz (R6).
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: refundPaymentId }, select: { venueId: true, orderId: true } })
  // Fase 3 (A2, resolución del ensamblaje): una falla al CALCULAR el reverso de la comisión nunca bloquea la devolución —el
  // dinero ya salió o está saliendo—. Se revierte sólo ese cálculo y queda una obligación visible para revisión, igual que en
  // el cobro. Una conexión perdida de verdad sigue tumbando el commit (la siguiente consulta falla igual).
  await tx.$executeRawUnsafe('SAVEPOINT refund_commission_snapshot')
  try {
    const restaurarEspera = await acotarEsperaDeCandados(tx)
    await createRefundCommission(refundPaymentId, originalPaymentId, {
      db: tx,
      sink: async data => {
        const dedupeKey = `commission:${refundPaymentId}:${data.configId}:${data.staffId}:v1`
        await enqueuePaymentEffect(tx, {
          venueId: data.venueId,
          paymentId: refundPaymentId,
          orderId: payment.orderId,
          kind: 'COMMISSION',
          dedupeKey,
          payload: JSON.parse(JSON.stringify(data)),
        })
        return { id: dedupeKey }
      },
    })
    await restaurarEspera()
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT refund_commission_snapshot')
  } catch (error) {
    logger.warn('[PAYMENT_EFFECTS] Refund commission reversal failed; review effect enqueued', {
      refundPaymentId,
      originalPaymentId,
      ...rastroDelError(error),
    })
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refund_commission_snapshot')
    const refund = await tx.payment.findUniqueOrThrow({ where: { id: refundPaymentId }, select: { venueId: true, orderId: true } })
    const dedupeKey = 'commission:' + refundPaymentId + ':policy-error:v1'
    await enqueuePaymentEffect(tx, {
      venueId: refund.venueId,
      paymentId: refundPaymentId,
      orderId: refund.orderId,
      kind: 'COMMISSION',
      dedupeKey,
      payload: { policyError: COMMISSION_REVIEW_REASON, originalPaymentId },
    })
    await tx.paymentEffect.updateMany({
      where: { venueId: refund.venueId, paymentId: refundPaymentId, dedupeKey },
      data: { lastError: COMMISSION_REVIEW_REASON },
    })
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT refund_commission_snapshot')
  }
  await enqueuePaymentEffect(tx, {
    venueId: payment.venueId,
    paymentId: refundPaymentId,
    orderId: payment.orderId,
    kind: 'REFERRAL',
    dedupeKey: `referral-refund:${refundPaymentId}:v1`,
    payload: { operation: 'REFUND' },
  })
  await enqueueLoyaltyReversalsInTx(tx, { venueId: payment.venueId, refundPaymentId, orderId: payment.orderId })
}
