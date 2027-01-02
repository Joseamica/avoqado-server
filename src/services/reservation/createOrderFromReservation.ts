import { lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { Prisma, OrderType, OrderSource, OrderStatus, PaymentStatus } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import { cuentaDondeQuedo } from '@/services/shared/cuentaUnida'
import { rebajaDe, tipoYValor } from '@/services/shared/descuentoSoloEnLaCaja'
import { buildItemDiscountRow } from '@/services/shared/discount.service'
import { computeOrderBalance, PAGO_PARA_SALDO_SELECT, saldoPorCobrar } from '@/services/shared/orderBalance'
import { turnoAbiertoDeLaCaja } from '@/services/shared/turnoDeCaja'
import { sumarUsosDeVentaEnTx } from '@/services/shared/usoDelDescuento'
import { cajaDeLaPeticion } from '@/services/shared/cajaDelAparato'
import type { TxConReintento } from '@/utils/serializableRetry'
import { cuentaDeLaLlegada, SIN_IMPUESTO_SEPARADO } from './cuentaDeLaLlegada'
import {
  marcaDeLoReservado,
  reservaTraeAnticipoPorAplicar,
  rotuloDelAnticipo,
  whereCuentaNoAnuladaPorElDeshacer,
} from './reservationPrepaymentPredicates'
import { resolveReservationPrepaymentTenderInTx } from './reservationPrepaymentTender'

/** Statuses that do NOT count as "the reservation already has an order". Mirrors the partial unique index. */
export const ALIVE_ORDER_EXCLUDED_STATUSES: OrderStatus[] = ['CANCELLED', 'DELETED']

interface CreateOrderFromReservationInput {
  reservationId: string
  venueId: string
  createdByStaffId?: string | null
  /**
   * hz:ea4f509b:D6 (B) + hz:a3cf9914:D27: una llegada que ya estaba registrada no reabre una cuenta que el negocio anuló. Se decide
   * AQUÍ, en la misma transacción serializable que crea la cuenta: decidido afuera, una cuenta guardada y anulada entre esa lectura
   * y esta transacción dejaba abrir otra.
   */
  noReabrirAnulada?: boolean
}

interface CreateOrderResult {
  /** Created order id, OR existing order id if this reservation already
   *  produced an order. Callers can render a TPV deep-link from this. */
  orderId: string
  /** True only when the order was newly created in this call. */
  created: boolean
}

/** El anticipo que entra a la cuenta: sólo uno PAGADO, con importe y sin devolución pedida, hecha o fallida; nunca más que la cuenta. */
function anticipoAplicable(
  reserva: {
    depositAmount: Prisma.Decimal | null
    depositStatus: string | null
    refundStatus: string | null
    depositSettledAt: Date | null
  },
  total: Prisma.Decimal,
): Prisma.Decimal | null {
  if (!reservaTraeAnticipoPorAplicar(reserva) || !reserva.depositAmount) return null
  const aplicado = Prisma.Decimal.min(reserva.depositAmount, total)
  return aplicado.greaterThan(0) ? aplicado : null
}

/**
 * hz:ca62cbc2:D1 · Toma, hasta el fin de la transacción, la reserva de HOY de un folio que pudo cambiarse de clase, y devuelve su id. El
 * carrito del POS se queda con el folio con que se abrió; cobrarlo después del cambio debe dejar lo mismo que cobrarlo antes (el cambio
 * se lleva las cuentas a la reserva nueva). Como en Square, donde una cita reagendada conserva su id, el cobro es de la cita de hoy.
 *
 * 🔴 Escribe la fila (sin cambiarle nada) y no sólo la bloquea: el cambio de clase corre en SERIALIZABLE y, si esperaba a esta venta, ya
 * tomó su foto sin ella. Con un simple `FOR UPDATE` seguía de largo y la cuenta se quedaba en el folio viejo; con la escritura se repite
 * (40001) y la ve. Cada cambio apunta a una reserva recién creada, así que la cadena siempre termina.
 */
export async function tomarReservaDeHoy(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<string> {
  let id = reservationId
  for (;;) {
    const filas = await tx.$queryRaw<{ changedToReservationId: string | null }[]>`
      UPDATE "Reservation" SET "updatedAt" = "updatedAt" WHERE id = ${id} AND "venueId" = ${venueId} RETURNING "changedToReservationId"`
    const siguiente = filas?.[0]?.changedToReservationId
    if (!siguiente) return id
    id = siguiente
  }
}

/** hz:ca62cbc2:D1 · La misma reserva de hoy, sólo leída: para decir en qué cuenta está cuando la venta ya falló. */
export async function leerReservaDeHoy(
  tx: Pick<Prisma.TransactionClient, 'reservation'>,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<string> {
  let id = reservationId
  for (;;) {
    const fila = await tx.reservation.findFirst({ where: { id, venueId }, select: { changedToReservationId: true } })
    if (!fila?.changedToReservationId) return id
    id = fila.changedToReservationId
  }
}

type DestinoDeLaUnion = { orderNumber: string; status: OrderStatus; paymentStatus: PaymentStatus }

/**
 * hz:e1c9f36f:D3 · ¿La cuenta de esta llegada se juntó con otra («Fusionar cuentas»)? La fusión la deja CANCELLED con
 * `mergedIntoOrderId` y pasa su servicio a la cuenta destino, que no trae `reservationId`. Devuelve la cuenta donde hoy se cobra (sigue
 * la cadena si esa también se juntó con otra; `destino` null si ya no existe), o null si no se juntó. Lo leen la apertura de la cuenta
 * (para no abrir otra: cobro doble) y «Deshacer llegada» (para negarse).
 */
export async function cuentaUnidaDeLaLlegada(
  tx: Pick<Prisma.TransactionClient, 'order'>,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<{ destino: ({ id: string } & DestinoDeLaUnion) | null } | null> {
  // Manda la MARCA de la unión, no el estado (Astra): si dinero tardío le cambia el estado a la cuenta unida, su servicio sigue allá.
  // El índice `Order_reservationId_alive_or_merged_key` deja una sola por reserva.
  const unida = await tx.order.findFirst({
    where: { reservationId, venueId, mergedIntoOrderId: { not: null } },
    select: { mergedIntoOrderId: true },
  })
  if (!unida?.mergedIntoOrderId) return null
  return { destino: await cuentaDondeQuedo(tx, venueId, unida.mergedIntoOrderId) }
}

/** hz:e1c9f36f:D3 · La cuenta viva de la llegada: la suya o, si se juntó con otra, la que la recibió (null si ninguna sigue viva). */
export async function cuentaVivaDeLaLlegada(
  tx: Prisma.TransactionClient,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<string | null> {
  const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId, venueId })
  if (unida) return unida.destino && !ALIVE_ORDER_EXCLUDED_STATUSES.includes(unida.destino.status) ? unida.destino.id : null
  const propia = await tx.order.findFirst({
    where: { reservationId, venueId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } },
    select: { id: true },
  })
  return propia?.id ?? null
}

/** La cuenta de una cita que todavía debe. `isTableOrder`: está en una mesa y se cobra ahí. `paidCents`: lo que ya pagó, sin propina. */
export interface CuentaSinCobrar {
  id: string
  orderNumber: string
  amountDueCents: number
  paidCents: number
  isTableOrder: boolean
}

/**
 * hz:97e5caff:D1 · La cuenta de la cita, si sigue sin cobrar, con lo que falta (el mismo saldo que «Cuentas» del POS y la terminal);
 * null si no tiene, ya se pagó, se reembolsó o se canceló. Sólo informa: nunca frena «Completar».
 */
export async function cuentaSinCobrarDeLaReserva(
  tx: Prisma.TransactionClient,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<CuentaSinCobrar | null> {
  const id = await cuentaVivaDeLaLlegada(tx, { reservationId, venueId })
  if (!id) return null
  const cuenta = await tx.order.findFirst({
    where: { id, venueId },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentStatus: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      taxAmount: true,
      contratoDePrecio: true,
      thirdPartyCashDue: true,
      cashTipDue: true,
      tableId: true,
      payments: { where: { status: 'COMPLETED' }, select: { ...PAGO_PARA_SALDO_SELECT, thirdPartyCashAmount: true } },
    },
  })
  if (!cuenta || cuenta.status === 'COMPLETED' || cuenta.paymentStatus === 'PAID' || cuenta.paymentStatus === 'REFUNDED') return null
  const amountDueCents = saldoPorCobrar(cuenta, cuenta.payments).times(100).round().toNumber()
  if (amountDueCents <= 0) return null
  const { paidAmount, tipAmount } = computeOrderBalance(cuenta, cuenta.payments)
  const paidCents = paidAmount.minus(tipAmount).times(100).round().toNumber()
  return { id: cuenta.id, orderNumber: cuenta.orderNumber, amountDueCents, paidCents, isTableOrder: cuenta.tableId != null }
}

/** hz:e1c9f36f:D3 · Código del 409 de una venta ligada a una cita cuya cuenta ya se juntó con otra. */
export const RESERVATION_ORDER_MERGED = 'RESERVATION_ORDER_MERGED'

/** hz:e1c9f36f:D3 · El índice de «una cuenta por reserva» (contando la unida). Forma del P2002 como `esChoqueDelUnico` la lee. */
export const UNICO_CUENTA_DE_LA_RESERVA = { indice: 'Order_reservationId_alive_or_merged_key', columnas: ['reservationId'] }

/** hz:e1c9f36f:D3 · Código del 409 de una venta ligada a una cita que ya tiene su cuenta, abierta o pagada (sin fusión). */
export const RESERVATION_ORDER_EXISTS = 'RESERVATION_ORDER_EXISTS'

/** hz:e1c9f36f:D3 · El texto de «la cuenta de esta cita se juntó con otra». `siSeCobraAhi` sólo cuando la cuenta destino sigue por
 *  cobrar (Codex r2 #4: nunca «cóbrala ahí» con una cuenta cancelada, pagada o perdida). */
export function textoDeCuentaUnida(
  destino: DestinoDeLaUnion | null,
  { siSeCobraAhi, siNo }: { siSeCobraAhi: string; siNo: string },
): string {
  if (!destino) return `La cuenta de esta cita ya se juntó con otra cuenta: ${siNo}.`
  const cuenta = `la cuenta ${destino.orderNumber}`
  if (ALIVE_ORDER_EXCLUDED_STATUSES.includes(destino.status))
    return `La cuenta de esta cita se juntó con ${cuenta}, que ya se canceló: ${siNo}.`
  if (destino.paymentStatus === 'PAID' || destino.status === 'COMPLETED')
    return `La cuenta de esta cita se juntó con ${cuenta}, que ya se pagó: ${siNo}.`
  return `La cuenta de esta cita ya se juntó con ${cuenta}, donde va su servicio: ${siSeCobraAhi}.`
}

/** hz:e1c9f36f:D3 · El texto de una venta ligada a una cita que ya tiene su cuenta viva, sin fusión. */
export function textoDeCitaConCuenta(cuenta: DestinoDeLaUnion): string {
  if (cuenta.paymentStatus === 'REFUNDED')
    return `La cuenta ${cuenta.orderNumber} de esta cita ya se reembolsó: si la vuelves a cobrar, hazlo en una venta nueva.`
  if (cuenta.paymentStatus === 'PAID' || cuenta.status === 'COMPLETED')
    return `Esta cita ya se pagó en la cuenta ${cuenta.orderNumber}: no se cobra otra vez. Si vendes algo más, hazlo en una venta nueva.`
  return `Esta cita ya tiene su cuenta ${cuenta.orderNumber}: cóbrala ahí.`
}

/** hz:e1c9f36f:D3 · El 409 de la venta ligada a una cita cuya cuenta ya se juntó con otra. */
export function errorDeCitaUnida(destino: Parameters<typeof textoDeCuentaUnida>[0]): ConflictError {
  return new ConflictError(
    textoDeCuentaUnida(destino, { siSeCobraAhi: 'cóbrala ahí', siNo: 'no se puede cobrar aquí' }),
    RESERVATION_ORDER_MERGED,
  )
}

/**
 * El rechazo por la otra cuenta de la cita: la propia, abierta o pagada, o la que la recibió; null si no hay. `reservationId` es la de
 * hoy. Se lee PRIMERO la propia: una cuenta viva puede unirse entre las dos lecturas, una unida nunca vuelve a estar sola (hz:e1c9f36f:D3).
 */
export async function rechazoPorLaCuentaDeLaCita(
  tx: Prisma.TransactionClient,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<ConflictError | null> {
  const propia = await tx.order.findFirst({
    where: { reservationId, venueId, mergedIntoOrderId: null, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } },
    select: { orderNumber: true, status: true, paymentStatus: true },
  })
  if (propia) return new ConflictError(textoDeCitaConCuenta(propia), RESERVATION_ORDER_EXISTS)
  const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId, venueId })
  return unida && errorDeCitaUnida(unida.destino)
}

/**
 * hz:fa9494ad:D14 · La cuenta de la llegada, con el anticipo que la clienta pagó en línea al reservar aplicado como un pago ya hecho
 * («Pagado en línea»): la caja cobra sólo lo que falta. Si el medio no está listo o algo de ese pago falla, la cuenta NO nace (la
 * llegada queda y el siguiente toque la abre): abrirla sin el anticipo es el cobro doble.
 * Quien la llame repite con `withSerializableRetry` (también el 40001): su comisión va siempre con `seRepite`.
 */
export async function abrirCuentaDeLaLlegadaEnTx(
  tx: TxConReintento,
  input: CreateOrderFromReservationInput,
): Promise<CreateOrderResult | null> {
  // Codex c1 #1: el MISMO candado de la fila de la reserva que el deshacer (`undoCheckIn`), antes de leer nada. Si el deshacer ya
  // pasó, esta transacción ve la reserva «Confirmada» o se repite (40001) y la ve: la cuenta no nace con su anticipo.
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${input.reservationId} AND "venueId" = ${input.venueId} FOR UPDATE`
  return createOrderFromReservation(tx, input, tx)
}

/**
 * Convert a checked-in reservation into a TPV-ready Order (DRAFT/PENDING).
 *
 * Idempotent: if an Order already references this reservationId, returns it.
 * Skips silently when the reservation has no products (class flow without
 * a bookable product attached).
 *
 * Mirrors the booked product + picked modifier breakdown so the cashier sees
 * "Manicura tradicional + Esmalte de color +$150" pre-populated when the
 * customer arrives. The order stays PENDING + paymentStatus=PENDING — the
 * cashier still drives the actual charge via the existing TPV flow.
 *
 * A free class or appointment ($0, nothing prepaid) opens no order either (hz:99e19f75:D2).
 *
 * D20 0a (hz:fefa11b6:D20): the seats already paid with package credits come in at $0 («Pagada con paquete»), so the cashier never
 * charges them again and they never sit in «Sin cobrar» (see `loYaPagadoDeLaReserva.ts`).
 *
 * hz:fa9494ad:D14: sin `conReintento` NO se aplica el anticipo pagado en línea (cerrar la cuenta exige una transacción que repita
 * un interbloqueo). Así la llama quien crea la reserva en esa misma transacción, que no puede traerlo; si la reserva sí lo trae,
 * truena antes de crear nada. La llegada de una reserva que ya existía entra por `abrirCuentaDeLaLlegadaEnTx`.
 */
export async function createOrderFromReservation(
  tx: TxConReintento,
  input: CreateOrderFromReservationInput,
  conReintento?: TxConReintento,
): Promise<CreateOrderResult | null> {
  const { reservationId, venueId } = input

  // 1. Idempotency check — only an ALIVE order counts. Same predicate as the
  // partial unique index `Order_reservationId_alive_or_merged_key` (alive, or
  // merged into another one): a cancelled order must not block its replacement,
  // and two concurrent check-ins can't both insert (the loser gets P2002,
  // which the caller catches OUTSIDE the tx and resolves to the winner's order).
  // hz:e1c9f36f:D3: si su cuenta se juntó con otra, la cita ya se cobra allá: se contesta con esa (viva) y nunca se abre otra. Va
  // antes que la cuenta propia: la marca de la unión manda aunque dinero tardío le cambie el estado a la cuenta unida (Astra).
  const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId, venueId })
  if (unida)
    return unida.destino && !ALIVE_ORDER_EXCLUDED_STATUSES.includes(unida.destino.status)
      ? { orderId: unida.destino.id, created: false }
      : null
  const existing = await tx.order.findFirst({
    where: { reservationId, venueId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } },
    select: { id: true },
  })
  if (existing) return { orderId: existing.id, created: false }
  // Codex c4 #2: la cuenta que anuló «Deshacer llegada» es de la llegada anterior y no frena la de la vigente.
  if (
    input.noReabrirAnulada &&
    (await tx.order.findFirst({ where: { reservationId, venueId, ...whereCuentaNoAnuladaPorElDeshacer }, select: { id: true } }))
  )
    return null

  await assertVenueSalesEnabled(venueId, tx)

  // 2. Load reservation + modifiers + the products it references
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      id: true,
      status: true,
      startsAt: true,
      changedToReservationId: true,
      productId: true,
      productIds: true,
      partySize: true,
      tableId: true,
      customerId: true,
      guestName: true,
      guestPhone: true,
      guestEmail: true,
      specialRequests: true,
      assignedStaffId: true,
      depositAmount: true,
      depositStatus: true,
      depositProcessorRef: true,
      depositPaidAt: true,
      depositRequestedAt: true,
      depositSettledAt: true,
      depositPaidWith: true,
      refundStatus: true,
      modifiers: {
        select: { productId: true, modifierId: true, name: true, quantity: true, price: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  if (!reservation) return null
  // hz:ea4f509b:D2 (Codex r4 #3): sólo una reserva que sigue LLEGADA abre cuenta. Si la llegada se deshizo y la reserva se cambió de clase
  // (o se canceló) antes de esta transacción, la cuenta no nace en el folio viejo. Las dos llamadas corren en SERIALIZABLE: si el cambio
  // pasa a la vez, una de las dos se repite y ve lo nuevo.
  // Codex r5 #8: «Completar» puede llegar antes que esta apertura; ese folio sí llegó y su cuenta nace.
  if ((reservation.status !== 'CHECKED_IN' && reservation.status !== 'COMPLETED') || reservation.changedToReservationId) return null
  // hz:0e9fdf20:D1: ya contestaron que en la caja le cobraron lo que faltaba: abrirle cuenta se lo cobraría otra vez.
  if (reservation.depositSettledAt) return null
  if (reservation.tableId) await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [reservation.tableId] })

  const cuenta = await cuentaDeLaLlegada(tx, { venueId, reservationId, reservation })
  if (!cuenta) return null
  const { lines, subtotal, descuento, descuentoQueNoCupo, total, lugaresPagados, seatCount } = cuenta
  // hz:99e19f75:D2 · clase o cita gratis: no hay nada que cobrar y no nace cuenta, sin error (como la visita de un pase). Con un extra
  // de paga, algo cubierto con paquete (D20 0a) o un anticipo ya pagado, sí nace.
  if (total.isZero() && lugaresPagados === 0 && !reservaTraeAnticipoPorAplicar(reservation)) return null
  // hz:fa9494ad:D14 · el anticipo pagado en línea. Todo lo que puede fallar de él se resuelve ANTES de crear la cuenta.
  const anticipo = anticipoAplicable(reservation, total)
  if (anticipo && !conReintento)
    throw new Error('Esta reservación trae un anticipo pagado en línea: su cuenta se abre con abrirCuentaDeLaLlegadaEnTx.')
  const medioDelAnticipo = anticipo ? await resolveReservationPrepaymentTenderInTx(tx, venueId) : null
  // Reservation-originated orders default to DINE_IN — they're seat-anchored
  // at the booked table (when present). The cashier can change in TPV.
  const orderNumber = `RES-${Date.now().toString().slice(-8)}`

  // 🔴 SÍ se estampa el turno, y el porqué importa porque la intuición dice lo contrario.
  //
  // «Una orden de reserva nace días antes de que exista turno» NO aplica aquí: esta función se
  // llama SÓLO en el CHECK-IN — `reservation/checkIn.service.ts` (el cliente llega al mostrador)
  // y `dashboard/classSession.dashboard.service.ts` con `checkInImmediately` (walk-in). Nunca al
  // reservar. La orden nace con el cliente enfrente, igual que abrir una mesa.
  //
  // Y el ICP son citas y clases: dejarla sin turno haría que un spa o un gym —cuyo día ENTERO
  // pasa por este camino— viera «0 órdenes» en su turno, que es justo el defecto que se arregla.
  // Con el cliente de la transacción; opcional, sin turno abierto el check-in ocurre igual.
  const currentShift = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))

  const created = await tx.order.create({
    data: {
      venueId,
      shiftId: currentShift?.id ?? null,
      orderNumber,
      type: OrderType.DINE_IN,
      source: OrderSource.TPV,
      reservationId,
      tableId: reservation.tableId,
      customerId: reservation.customerId,
      customerName: reservation.guestName ?? undefined,
      customerPhone: reservation.guestPhone ?? undefined,
      customerEmail: reservation.guestEmail ?? undefined,
      specialRequests: reservation.specialRequests ?? undefined,
      createdById: input.createdByStaffId ?? undefined,
      ...(reservation.assignedStaffId !== null && { servedById: reservation.assignedStaffId }),
      subtotal,
      discountAmount: descuento,
      taxAmount: SIN_IMPUESTO_SEPARADO,
      contratoDePrecio: 'IVA_INCLUIDO',
      total,
      remainingBalance: total,
      // PENDING / kitchen PENDING / paymentStatus PENDING — cashier picks up
      // from here and either modifies items or drives "Cobrar" flow.
    },
    select: { id: true },
  })

  // OrderItems + OrderItemModifiers
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const item = await tx.orderItem.create({
      data: {
        orderId: created.id,
        externalId: marcaDeLoReservado(reservationId, i),
        productId: line.productId,
        productName: line.productName,
        productSku: line.productSku,
        categoryName: line.categoryName,
        // OrderItem.quantity = number of seats of this line (all seats when nothing is prepaid).
        // Subtotal/tax above already include the seat multiplier.
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        taxAmount: line.taxAmount,
        total: line.total,
        ...(line.automatico ? { discountAmount: line.automatico.pesos, appliedDiscountId: line.automatico.regla.id } : {}),
        sequence: i,
        agregadoEn: reservation.startsAt, // la hora con la que se decidió su descuento (hz:2eb4740a:D14)
        ...(line.notes ? { notes: line.notes } : {}),
      },
      select: { id: true },
    })
    if (line.modifiers.length > 0) {
      await tx.orderItemModifier.createMany({
        data: line.modifiers.map(m => ({
          orderItemId: item.id,
          modifierId: m.modifierId,
          name: m.name,
          quantity: m.quantity,
          price: m.price,
        })),
      })
    }
    if (line.automatico) {
      const { regla, pesos } = line.automatico
      const fila = buildItemDiscountRow({
        orderId: created.id,
        itemId: item.id,
        discount: { id: regla.id, name: regla.name, ...tipoYValor(rebajaDe(regla)) },
        discountAmountPesos: pesos,
        appliedById: null,
        automatico: true,
      })
      await tx.orderDiscount.create({ data: { ...fila, usoContado: true } })
    }
  }
  // hz:2eb4740a:D15 · un uso por cada fila, como una ronda de Mesas: deshacer la llegada o quitar el descuento devuelven el suyo.
  const discountIds = lines.flatMap(l => (l.automatico ? [l.automatico.regla.id] : []))
  await sumarUsosDeVentaEnTx(tx, { venueId, orderId: created.id, discountIds, quien: input.createdByStaffId, unoPorFila: true })

  // D20 0a · el rastro: qué servicios cubrieron los créditos de la reserva (la cuenta nació con ellos en $0).
  if (lugaresPagados > 0) {
    await tx.activityLog.create({
      data: {
        venueId,
        action: 'RESERVATION_ORDER_PREPAID_APPLIED',
        entity: 'Order',
        entityId: created.id,
        data: { reservationId, orderNumber, seatsPaidWithCredits: lugaresPagados, seats: seatCount, total: total.toFixed(2) },
      },
    })
  }

  // hz:0e9fdf20:D8 · como en Cobrar y en Mesas: la cuenta que respeta un precio deja su rastro, en ESTA transacción.
  const preciosRespetados = lines.flatMap((l, i) =>
    l.precioDeHoy === null
      ? []
      : {
          externalId: marcaDeLoReservado(reservationId, i),
          productId: l.productId,
          producto: l.productName,
          cantidad: l.quantity,
          precioRespetado: Number(l.unitPrice),
          precioActual: Number(l.precioDeHoy),
        },
  )
  if (preciosRespetados.length > 0)
    await writeLegacyActivityAuditTx(tx, {
      staffId: input.createdByStaffId,
      venueId,
      action: 'ORDER_PREVIOUS_PRICE_HONORED',
      entity: 'Order',
      entityId: created.id,
      data: { orderNumber, source: OrderSource.TPV, reservationId, lineas: preciosRespetados },
    })

  if (anticipo && medioDelAnticipo && conReintento) {
    const sinPropina = new Prisma.Decimal(0)
    const pago = await tx.payment.create({
      data: {
        venueId,
        orderId: created.id,
        amount: anticipo,
        tipAmount: sinPropina,
        method: medioDelAnticipo.method,
        source: 'OTHER',
        status: 'COMPLETED',
        type: 'REGULAR',
        fundsFlow: medioDelAnticipo.fundsFlow,
        // Ese dinero no pasó por la caja ni lo liquida Avoqado aquí: sin turno, sin comercio y sin quien lo cobró en el mostrador.
        shiftId: null,
        merchantAccountId: null,
        processedById: null,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: anticipo,
        tenderTypeId: medioDelAnticipo.tenderTypeId,
        tenderRevision: medioDelAnticipo.tenderRevision,
        // hz:0e9fdf20:D24: lo que dejó en la caja no se llama «Pagado en línea».
        tenderLabel: reservation.depositPaidWith ? rotuloDelAnticipo(reservation.depositPaidWith) : medioDelAnticipo.tenderLabel,
        tenderCountsAsCash: medioDelAnticipo.tenderCountsAsCash,
        tenderCaptureTip: medioDelAnticipo.tenderCaptureTip,
        tenderSatFormaPago: medioDelAnticipo.tenderSatFormaPago,
        // Una cuenta, un anticipo: el índice único [venueId, idempotencyKey] rechaza un segundo.
        idempotencyKey: `resdep:${created.id}`,
        // `processorId` se queda libre a propósito: es la llave de los cobros que procesó Avoqado (el depósito ya tiene la suya).
        processorData: {
          reservationId,
          depositProcessorRef: reservation.depositProcessorRef,
          depositPaidAt: reservation.depositPaidAt?.toISOString() ?? null,
          ...(reservation.depositRequestedAt ? { depositRequestedAt: reservation.depositRequestedAt.toISOString() } : {}),
          ...(reservation.depositPaidWith ? { depositPaidWith: reservation.depositPaidWith } : {}),
        },
      },
      select: { id: true },
    })
    await tx.paymentAllocation.create({ data: { paymentId: pago.id, orderId: created.id, amount: anticipo } })
    // Saldo, estado de cobro y los efectos de saldar (lealtad, vale de inventario) los escribe EL cierre de siempre.
    const { settleStandalonePaymentInTx } = await import('@/services/tpv/payment.tpv.service')
    await settleStandalonePaymentInTx(
      conReintento,
      venueId,
      created.id,
      { id: pago.id, amount: anticipo, tipAmount: sinPropina, shiftId: null },
      input.createdByStaffId ?? undefined,
    )
    const { enqueuePaymentCommissionInTx } = await import('@/services/tpv/paymentEffects.service')
    await enqueuePaymentCommissionInTx(tx, pago.id, undefined, { seRepite: true })
    const deposito = reservation.depositAmount!
    await tx.activityLog.create({
      data: {
        venueId,
        staffId: input.createdByStaffId ?? null,
        action: 'RESERVATION_DEPOSIT_APPLIED',
        entity: 'Order',
        entityId: created.id,
        data: {
          reservationId,
          orderNumber,
          paymentId: pago.id,
          applied: anticipo.toFixed(2),
          deposit: deposito.toFixed(2),
          ...(deposito.greaterThan(anticipo) ? { notApplied: deposito.minus(anticipo).toFixed(2) } : {}),
          // hz:2eb4740a:D15: por qué un 20 % rebajó menos: el resto habría dejado la cuenta debajo de lo que ya pagó.
          ...(descuentoQueNoCupo.gt(0) ? { discountNotApplied: descuentoQueNoCupo.toFixed(2) } : {}),
          total: total.toFixed(2),
        },
      },
    })
  }

  return { orderId: created.id, created: true }
}
