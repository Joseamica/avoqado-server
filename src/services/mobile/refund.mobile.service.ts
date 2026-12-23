/**
 * Mobile Refund Service
 *
 * Unassociated refund management for iOS/Android POS apps.
 * Creates a refund Payment + VenueTransaction + optional cash drawer event.
 */

import cuid from 'cuid'
import prisma from '../../utils/prismaClient'
import { BadRequestError } from '../../errors/AppError'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { GiftCardError } from '../giftCards/giftCardErrors'
import { logAction } from '../dashboard/activity-log.service'
import { marcaDeLaCajaAlGuardar, postCashRefundToDrawer } from '../shared/cashDrawerPosting'
import { prepararCajaDelCobro } from '../shared/cajaDelCobro'
import { cajaDelPago } from '../shared/cajaDelAparato'
import {
  claimShiftForRefund,
  recordPendingPaymentShiftReconciliation,
  resolvePaymentShiftReconciliationEnabled,
} from '../shared/paymentShiftClaim'
import { esCantidadPositivaEnCentavos } from '../shared/devueltoDeUnCobro'
import { tomarCandadoPrimerSobreEnTx } from '../storeCredit/primerSobreLock'
import { declararSinVentaNuevaEnTx } from '../shared/dineroYaRecibido'
import { Decimal } from '@prisma/client/runtime/library'

// ============================================================================
// CREATE UNASSOCIATED REFUND
// ============================================================================

interface CreateRefundParams {
  venueId: string
  amount: number // cents (positive)
  reason: string
  /**
   * Cómo se devolvió el dinero DE VERDAD.
   *
   * `CASH` sale del cajón. Cualquier otro (CREDIT_CARD, DEBIT_CARD…) significa
   * que la devolución la hizo la TERMINAL con su propia función —no hay API
   * para eso— y aquí sólo se registra para que la venta deje de contar como
   * cobrada. Ese caso NO toca el cajón.
   */
  method: string
  staffId: string
  staffName?: string
}

/**
 * Create an unassociated refund (not linked to a specific original transaction).
 *
 * Flow:
 * 1. Create a refund order placeholder (status COMPLETED, paymentStatus REFUNDED)
 * 2. Create a Payment record with negative amount, status COMPLETED + type REFUND
 *    (convención canónica: así lo ven el cierre de turno, el de caja y el reporte
 *    de reembolsos — ver el comentario largo en el paso 2)
 * 3. Create a VenueTransaction with type REFUND
 * 4. If there's an open CashDrawerSession, create a PAY_OUT event
 * 5. Return the refund details
 */
export async function createRefund(params: CreateRefundParams) {
  const { venueId, amount, reason, method, staffId, staffName } = params

  if (!esCantidadPositivaEnCentavos(amount)) {
    throw new BadRequestError('amount debe ser un entero seguro positivo expresado en centavos')
  }

  if (!reason || !reason.trim()) {
    throw new BadRequestError('El motivo del reembolso es requerido')
  }

  // 🔴 Tarjetas de regalo (pendientes 1a, T3): un negocio que ya COBRÓ alguna tarjeta no registra devoluciones SIN venta.
  // Es una medida de trazabilidad para cumplir la Ley Fintech, art. 24 fr. II (el saldo de una tarjeta no debe poder
  // convertirse en efectivo): NO es una prohibición literal de devolver. Las devoluciones de un negocio con tarjetas se hacen
  // desde su venta (las ligadas ya regresan el saldo a la tarjeta: `GIFT_CARD_REFUND_TO_BALANCE_ONLY`).
  // La condición es «alguna tarjeta activada alguna vez», no el switch de la función (apagarla deja saldos vivos) ni
  // `negocioTieneTarjetas` (una cuenta de tarjetas creada y nunca pagada, sobre PENDING, no bloquea devoluciones legítimas).
  // Va antes de la transacción: al rechazar no se escribe Order, Payment ni VenueTransaction. Consulta por negocio con
  // LIMIT 1 (`findFirst`), suficiente sin índice propio sobre `activatedAt`.
  // 🔴 Esta comprobación de afuera es sólo una salida rápida: NO decide. Mientras corre, otra caja puede estar dando el PRIMER saldo
  // a favor de la sucursal (saldo a favor, spec 2026-10-30 §5.5), que activa un sobre. La que decide se repite adentro, con el candado.
  if (await hayUnSobreActivadoEn(prisma, venueId)) throw devolucionSinVentaBloqueada()
  // hz:433063d4:D18: lo mismo en un negocio que ya vendió un paquete en la tienda: sin venta, nadie ve que ese dinero está apartado.
  if (await hayPaqueteVendidoEnTienda(prisma, venueId)) throw errorDePaquete('PACK_REFUND_WITHOUT_SALE')

  const amountDecimal = centsToDecimal(amount) // positive (e.g., 50.00)
  const negativeAmount = new Decimal((-Number(amountDecimal)).toFixed(2)) // negative (e.g., -50.00)

  // Steps 1-3 + claim/auditoría del turno en UNA transacción: un reembolso a medias
  // (Payment sin VenueTransaction, o una conciliación huérfana) descuadra dinero.
  const orderNumber = `REF-${Date.now()}`
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  const { order, payment } = await prisma.$transaction(async tx => {
    // 🔴 El candado «primer-sobre» es lo PRIMERO de la transacción (antes del turno, de Orders y de Payments) y tras él se repite la
    // comprobación: así esta devolución no puede pasar mientras el primer saldo a favor de la sucursal se escribe y se gasta. Los
    // que dan saldo toman este mismo candado primero, así que todos van en el mismo orden («primer-sobre» → filas → turno) y no se
    // cruzan. Va también cuando NO hay turno (NO_SHIFT / SHIFT_NOT_OPEN): esas ramas no las frena el turno.
    await tomarCandadoPrimerSobreEnTx(tx, venueId)
    if (await hayUnSobreActivadoEn(tx, venueId)) throw devolucionSinVentaBloqueada()
    if (await hayPaqueteVendidoEnTienda(tx, venueId)) throw errorDePaquete('PACK_REFUND_WITHOUT_SALE')

    // 🔴 `claimedAt`/CLOSING es el corte. Se observa el candidato más reciente del
    // NEGOCIO dentro de esta transacción, aunque ya esté CLOSING. Sólo OPEN puede ganar
    // el CAS tenant-safe que decrementa y autoriza `shiftId`; CLOSING y claim-lost dejan
    // Order/Payment juntos sin turno y, después de crear el Payment real, una conciliación
    // atómica. Nunca se espera, reintenta ni reescribe un cierre firmado.
    const shiftClaim = await claimShiftForRefund(tx, {
      venueId,
      salesRefundPesos: amountDecimal,
      tipRefundPesos: new Decimal('0.00'),
    })
    const shiftId = shiftClaim.shiftId

    // hz:ddfcd1d0:D5 (B): una devolución siempre pasa, también en una sucursal con las ventas apagadas (la base sólo niega ventas nuevas).
    const idDeLaVenta = cuid() // Codex r5 #4: la declaración vale sólo para ESTA orden
    await declararSinVentaNuevaEnTx(tx, venueId, idDeLaVenta, 'devolucion')

    // Step 1: Create a refund placeholder order
    const order = await tx.order.create({
      data: {
        id: idDeLaVenta,
        venueId,
        // 🔴 La orden testigo cae en el MISMO turno que su `Payment` de abajo: se reusa el
        // `shiftId` ya RECLAMADO arriba, nunca una segunda consulta. Si el claim falló (el
        // turno cerró en medio), las dos quedan sin turno — juntas, que es lo que importa:
        // una orden en un turno y su reembolso en otro descuadra el corte.
        // ⚠️ Consecuencia declarada: el testigo cuenta como una orden más del turno en
        // `getActiveShifts`. Se acepta a cambio de que Order y Payment nunca divergan.
        shiftId,
        orderNumber,
        type: 'TAKEOUT',
        source: 'AVOQADO_IOS',
        // Reembolso standalone: no hay orden de origen de la cual heredar el contrato.
        contratoDePrecio: 'DESCONOCIDO',
        subtotal: negativeAmount,
        taxAmount: new Decimal('0.00'),
        total: negativeAmount,
        status: 'COMPLETED',
        paymentStatus: 'REFUNDED',
        createdById: staffId,
      },
    })

    // Step 2: Create Payment record
    // Varias cajas (D-M4, D-M15): la devolución sale de la caja del aparato que la hace.
    const cajaDelReembolso = await prepararCajaDelCobro(tx, venueId, { clientCreatedAt: null })
    // hz:de3ca3e4:D1 (v12.1 B2): la gaveta abierta de su caja AL GUARDAR, o NINGUNA (= regla de hoy, con su venta).
    const cajaAlGuardar = await marcaDeLaCajaAlGuardar(tx, venueId, cajaDelReembolso)
    const payment = await tx.payment.create({
      data: {
        venueId,
        posRawData: cajaAlGuardar,
        orderId: order.id,
        shiftId: shiftId ?? undefined,
        processedById: staffId,
        amount: negativeAmount,
        tipAmount: new Decimal('0.00'),
        // Antes: `(method === 'CASH' ? 'CASH' : 'CASH')`, o sea SIEMPRE efectivo.
        // Una devolución hecha en la terminal quedaba registrada como salida de
        // efectivo, así que el arqueo perdía un dinero que nunca salió del cajón y
        // no había forma de saber por dónde se devolvió.
        method: method as any,
        source: 'POS',
        // 🔴 Convención CANÓNICA de reembolso: monto negativo + COMPLETED + REFUND, igual
        // que el TPV (`refund.tpv.service.ts:276`) y el dashboard (`refund.dashboard.service.ts:403`).
        //
        // Antes se guardaba `status: 'REFUNDED'` + `type: 'REGULAR'`, y eso lo volvía
        // INVISIBLE para el cierre de turno y el cierre de caja, que consultan
        // `status: 'COMPLETED'` (`shift.tpv.service.ts:1342`, `cashCloseout.dashboard.service.ts:74`).
        // El dinero SÍ salía del cajón —abajo se crea el PAY_OUT— pero el efectivo esperado
        // no bajaba: el conteo acusaba un FALTANTE del tamaño del reembolso, o sea que le
        // echaba la culpa al cajero. Con `type: REGULAR` tampoco salía en el reporte de
        // reembolsos, que exige `type: 'REFUND'` (`refunds.dashboard.service.ts:87`).
        //
        // La ORDEN sigue marcándose `paymentStatus: 'REFUNDED'` (arriba) — es otro campo y
        // `areaTicketV7.mobile.service.ts:2038` depende de él.
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: new Decimal('0.0000'),
        feeAmount: new Decimal('0.00'),
        netAmount: negativeAmount,
        // Paridad con los refunds TPV/dashboard: sólo se marca aplicado cuando el
        // claim OPEN realmente ganó y produjo `shiftId`. CLOSING, claim-lost y
        // ausencia de turno quedan disponibles para conciliación posterior.
        processorData: {
          refundReason: reason,
          shiftBackfilled: shiftId !== null,
        },
      },
    })

    if (shiftClaim.pendingReason) {
      await recordPendingPaymentShiftReconciliation(tx, {
        reconciliationEnabled,
        claim: shiftClaim,
        venueId,
        paymentId: payment.id,
        orderId: order.id,
        staffId,
        channel: 'createRefund',
        amountPesos: negativeAmount,
        tipPesos: new Decimal('0.00'),
      })
    }

    // Step 3: Create VenueTransaction
    await tx.venueTransaction.create({
      data: {
        venueId,
        paymentId: payment.id,
        type: 'REFUND',
        grossAmount: negativeAmount,
        feeAmount: new Decimal('0.00'),
        netAmount: negativeAmount,
      },
    })

    return { order, payment }
  })

  // Step 4: el reembolso en efectivo sale del cajón.
  //
  // 🔴 Migrado al helper compartido (2026-08-16). Antes esto vivía aquí con un
  // `if (method === 'CASH')` donde `method` venía del CUERPO que manda el cliente:
  // un cliente que lo omitiera saltaba el movimiento EN SILENCIO (comprobado con
  // curl), y un vale que cuenta como efectivo físico se quedaba fuera del arqueo.
  // Ahora la pregunta la contesta `tenderSemantics`, igual que el enganche de ventas.
  //
  // La razón de fondo para compartir el código: la OTRA ruta de reembolso —la que la
  // app usa de verdad, `refund.dashboard.service`— no restaba nada, y el cajón
  // inventaba un sobrante del tamaño de lo devuelto. Con las dos entrando por el
  // mismo helper hay UN solo lugar que sabe restar, y no puede volver a separarse.
  //
  // El comportamiento visible NO cambia: mismo PAY_OUT, mismo monto, misma nota. Lo
  // que se gana es la llave de idempotencia derivada del id del reembolso.
  await postCashRefundToDrawer({
    venueId,
    refundPaymentId: payment.id,
    caja: cajaDelPago(payment),
    method,
    amount: amountDecimal,
    staffId,
    staffName: staffName || 'Staff',
    orderId: order.id,
    reason,
  })

  logAction({
    staffId,
    venueId,
    action: 'REFUND_CREATED',
    entity: 'Payment',
    entityId: payment.id,
    data: {
      amount: Number(amountDecimal),
      reason,
      method,
      orderNumber,
      source: 'MOBILE',
    },
  })

  return {
    refundId: payment.id,
    orderId: order.id,
    orderNumber,
    amount, // cents
    reason,
    method,
    createdAt: payment.createdAt.toISOString(),
  }
}

// ============================================================================
// HELPERS
// ============================================================================

/** «Alguna tarjeta activada alguna vez» en SU negocio; un sobre PENDING nunca pagado no cuenta. */
async function hayUnSobreActivadoEn(db: Pick<typeof prisma, 'giftCard'>, venueId: string): Promise<boolean> {
  return !!(await db.giftCard.findFirst({ where: { venueId, activatedAt: { not: null } }, select: { id: true } }))
}

/**
 * ¿Este negocio ALGUNA VEZ vendió un paquete en la tienda? `soldInStoreAt` lo pone la entrega al entregar o retener (nunca al crear el
 * folio) y no se quita, aunque el paquete ya no se ofrezca: un folio abandonado sin cobrar no bloquea nada.
 */
export async function hayPaqueteVendidoEnTienda(db: Pick<typeof prisma, 'creditPack'>, venueId: string): Promise<boolean> {
  return !!(await db.creditPack.findFirst({ where: { venueId, soldInStoreAt: { not: null } }, select: { id: true } }))
}

function devolucionSinVentaBloqueada(): GiftCardError {
  return new GiftCardError(
    'GIFT_CARD_UNLINKED_REFUND_BLOCKED',
    'En un negocio con tarjetas de regalo o saldo a favor, el reembolso se hace desde su venta, para que ese saldo nunca se devuelva en efectivo.',
    409,
  )
}

function centsToDecimal(cents: number): Decimal {
  return new Decimal((cents / 100).toFixed(2))
}
