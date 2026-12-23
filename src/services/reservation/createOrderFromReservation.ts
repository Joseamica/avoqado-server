import { lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { Prisma, OrderType, OrderSource, OrderStatus, PaymentStatus } from '@prisma/client'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import { PAGO_PARA_SALDO_SELECT, saldoPorCobrar } from '@/services/shared/orderBalance'
import { turnoAbiertoDeLaCaja } from '@/services/shared/turnoDeCaja'
import { cajaDeLaPeticion } from '@/services/shared/cajaDelAparato'
import type { TxConReintento } from '@/utils/serializableRetry'
import { creditosDeLaReserva, NOTA_PAGADA_CON_PAQUETE, productIdsDeLaReserva, tramosPorCreditos } from './loYaPagadoDeLaReserva'
import { marcaDeLoReservado, reservaTraeAnticipoPorAplicar, whereCuentaNoAnuladaPorElDeshacer } from './reservationPrepaymentPredicates'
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
  reserva: { depositAmount: Prisma.Decimal | null; depositStatus: string | null; refundStatus: string | null },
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
  tx: Prisma.TransactionClient,
  { reservationId, venueId }: { reservationId: string; venueId: string },
): Promise<{ destino: ({ id: string } & DestinoDeLaUnion) | null } | null> {
  // Manda la MARCA de la unión, no el estado (Astra): si dinero tardío le cambia el estado a la cuenta unida, su servicio sigue allá.
  // El índice `Order_reservationId_alive_or_merged_key` deja una sola por reserva.
  const unida = await tx.order.findFirst({
    where: { reservationId, venueId, mergedIntoOrderId: { not: null } },
    select: { mergedIntoOrderId: true },
  })
  if (!unida?.mergedIntoOrderId) return null
  let id = unida.mergedIntoOrderId
  // ponytail: tope de 10 uniones encadenadas (en la vida real son 1 o 2); más allá se trata como destino perdido.
  for (let salto = 0; salto < 10; salto++) {
    const fila = await tx.order.findFirst({
      where: { id, venueId },
      select: { id: true, orderNumber: true, status: true, paymentStatus: true, mergedIntoOrderId: true },
    })
    if (!fila) return { destino: null }
    if (!fila.mergedIntoOrderId)
      return { destino: { id: fila.id, orderNumber: fila.orderNumber, status: fila.status, paymentStatus: fila.paymentStatus } }
    id = fila.mergedIntoOrderId
  }
  return { destino: null }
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

/** La cuenta de una cita que todavía debe. `isTableOrder`: está en una mesa y se cobra ahí. */
export interface CuentaSinCobrar {
  id: string
  orderNumber: string
  amountDueCents: number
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
  return { id: cuenta.id, orderNumber: cuenta.orderNumber, amountDueCents, isTableOrder: cuenta.tableId != null }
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

/**
 * hz:fa9494ad:D14 · La cuenta de la llegada, con el anticipo que la clienta pagó en línea al reservar aplicado como un pago ya hecho
 * («Pagado en línea»): la caja cobra sólo lo que falta. Si el medio no está listo o algo de ese pago falla, la cuenta NO nace (la
 * llegada queda y el siguiente toque la abre): abrirla sin el anticipo es el cobro doble.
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
 * D20 0a (hz:fefa11b6:D20): the seats already paid with package credits come in at $0 («Pagada con paquete»), so the cashier never
 * charges them again and they never sit in «Sin cobrar» (see `loYaPagadoDeLaReserva.ts`).
 *
 * hz:fa9494ad:D14: sin `conReintento` NO se aplica el anticipo pagado en línea (cerrar la cuenta exige una transacción que repita
 * un interbloqueo). Así la llama quien crea la reserva en esa misma transacción, que no puede traerlo; si la reserva sí lo trae,
 * truena antes de crear nada. La llegada de una reserva que ya existía entra por `abrirCuentaDeLaLlegadaEnTx`.
 */
export async function createOrderFromReservation(
  tx: Prisma.TransactionClient,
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
  if (reservation.tableId) await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [reservation.tableId] })

  // partySize drives line quantity so a family of 3 paying 1 charge sees the
  // correct total automatically. Defaults to 1 for legacy bookings — math is
  // unchanged for any reservation that didn't opt into multi-seat pricing.
  const seatCount = reservation.partySize ?? 1

  // Resolve productId list: multi-service array if present, else single id.
  const productIds = productIdsDeLaReserva(reservation)
  if (productIds.length === 0) return null // class-only or product-less booking

  const products = await tx.product.findMany({
    where: { id: { in: productIds }, venueId },
    select: {
      id: true,
      name: true,
      sku: true,
      price: true,
      taxRate: true,
      category: { select: { name: true } },
    },
  })
  if (products.length === 0) return null
  const productById = new Map(products.map(p => [p.id, p]))

  // 3. Group modifiers by their tagged productId for line-level attachment.
  const modifiersByProduct = new Map<string, typeof reservation.modifiers>()
  for (const m of reservation.modifiers) {
    if (!modifiersByProduct.has(m.productId)) modifiersByProduct.set(m.productId, [])
    modifiersByProduct.get(m.productId)!.push(m)
  }

  // 4. Compute monetary totals.
  //
  // 🔴 DINERO: el precio del catálogo es FINAL — el IVA va DENTRO, no encima.
  //
  // Hasta el 2026-09-03 esto hacía `lineTax = lineSubtotal × product.taxRate` y lo
  // SUMABA al total. Con `Product.taxRate` en `@default(0.16)` y ningún formulario
  // que exponga el campo, eso inflaba 16% cada cita. Caso real: Amaena, orden
  // RES-14508324 — un paquete de $1,000 nació en $1,160, y la dueña confirmó que
  // el precio es $1,000. En México el precio en pantalla ya trae el IVA salvo que
  // diga "+ IVA" (misma convención que Fudo: "el precio indicado es el precio final
  // de venta, incluyendo los impuestos"; el impuesto se desglosa en el comprobante,
  // no se suma a la cuenta).
  //
  // 🔑 `taxAmount = 0` NO es cosmético: es el discriminador que el CFDI lee para
  // decidir que el precio trae el IVA adentro y desglosarlo hacia atrás
  // (`pricesIncludeIva` en `fiscal/cfdi.service.ts` → `splitIvaIncluded`). Dejarlo
  // en 0 alinea este camino con los otros ocho caminos de venta nativos, que ya lo
  // escriben así.
  //
  // ⚠️ Cuando exista un discriminador explícito de intención del negocio (hoy no se
  // puede distinguir "el dueño eligió 16%" de "el schema lo rellenó"), ESTE es el
  // único sitio de esta función que hay que tocar para volver a sumar el impuesto.
  let subtotal = new Prisma.Decimal(0)
  /** Impuesto SEPARADO de la cuenta. Cero por definición: el IVA va dentro del precio. */
  const SIN_IMPUESTO_SEPARADO = new Prisma.Decimal(0)
  type LineDraft = {
    productId: string
    productName: string
    productSku: string
    categoryName: string | null
    unitPrice: Prisma.Decimal
    taxAmount: Prisma.Decimal
    total: Prisma.Decimal
    modifiers: Array<{ name: string; quantity: number; price: Prisma.Decimal; modifierId: string | null }>
    quantity: number
    notes: string | null
  }
  const lines: LineDraft[] = []

  // D20 0a: los lugares de cada servicio ya pagados con créditos de esta reserva (sin créditos, un solo tramo: igual que antes).
  const tramosDe = tramosPorCreditos(productIds, seatCount, await creditosDeLaReserva(tx, { venueId, reservationId }))
  let lugaresPagados = 0

  for (const [indice, pid] of productIds.entries()) {
    const product = productById.get(pid)
    if (!product) continue
    for (const tramo of tramosDe[indice]) {
      if (tramo.pagado) lugaresPagados += tramo.quantity
      const lugares = tramo.quantity
      const unitPrice = tramo.pagado ? new Prisma.Decimal(0) : new Prisma.Decimal(product.price)
      // Line subtotal scales with the seats of this line (all seats when nothing is prepaid): a partySize=3 walk-in charges
      // 3× the class price in one transaction. seatCount=1 (the historical default) leaves the math identical.
      const lineSubtotal = unitPrice.mul(lugares)
      subtotal = subtotal.add(lineSubtotal)

      const modRows = modifiersByProduct.get(pid) ?? []
      const modLines: LineDraft['modifiers'] = []
      for (const m of modRows) {
        // Modifiers are per-seat add-ons: 1 "Esmalte de color" picked at
        // booking time times a family of 3 means 3 esmaltes on the bill.
        const lineTotalMod = new Prisma.Decimal(m.price).mul(m.quantity).mul(lugares)
        subtotal = subtotal.add(lineTotalMod)
        modLines.push({
          name: m.name ?? '',
          // `quantity` se queda PER-UNIT porque hay dos lectores que lo exigen: el analytics
          // de inventario multiplica el mismo por la cantidad del renglon
          // (`modifierInventoryAnalytics.service.ts`: `orderItemQty * modifierQty`), y el KDS
          // imprime "Nx <nombre>" — en 3 manicures con un esmalte cada una, "3x Esmalte" le
          // mentiria a quien prepara.
          quantity: m.quantity,
          // 🔴 …y por eso los lugares viajan en el PRECIO. El reporte de ingresos
          // (`lineRevenue.ts`) suma `unitPrice x quantity + Sum(price x quantity)` y NO
          // multiplica los modificadores por la cantidad del renglon. Sin los lugares aqui,
          // 3 manicures con esmalte se COBRAN en $450 y se REPORTAN en $350: el duenio ve un
          // numero y el banco otro. Es el mismo contrato que ya cumple el otro escritor de
          // esta tabla, los canales de delivery (`core/types.ts`: «`price` ya viene
          // multiplicado por la cantidad del padre»). D20 0a: con dos tramos, cada uno con SUS lugares.
          price: new Prisma.Decimal(m.price).mul(lugares),
          modifierId: m.modifierId,
        })
      }

      lines.push({
        productId: product.id,
        productName: product.name,
        productSku: product.sku,
        categoryName: product.category?.name ?? null,
        unitPrice,
        taxAmount: SIN_IMPUESTO_SEPARADO,
        // 🔴 DINERO (hz:e0a0a18d:D2): el total del renglón lleva SIEMPRE sus extras, como en la TPV y el POS. Todo recálculo de la cuenta
        // (agregar, quitar, anular, descontar, regalar) la rehace sumando estos totales: con sólo el servicio, los extras dejaban de
        // cobrarse. Vale igual para el renglón de $0 (pagado con paquete o gratis), que sin ellos la factura omitiría (D20 0a).
        // `m.price` ya viene por todos los lugares del renglón. El IVA está contenido en el precio.
        total: modLines.reduce((t, m) => t.add(m.price.mul(m.quantity)), lineSubtotal),
        modifiers: modLines,
        quantity: lugares,
        notes: tramo.pagado ? NOTA_PAGADA_CON_PAQUETE : null,
      })
    }
  }

  // El total de la cuenta ES la suma de precios de lista: el IVA ya está contenido.
  const total = subtotal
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
        sequence: i,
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
  }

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
        tenderLabel: medioDelAnticipo.tenderLabel,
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
      { id: pago.id, amount: anticipo, tipAmount: sinPropina },
      input.createdByStaffId ?? undefined,
    )
    const { enqueuePaymentCommissionInTx } = await import('@/services/tpv/paymentEffects.service')
    await enqueuePaymentCommissionInTx(tx, pago.id)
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
          total: total.toFixed(2),
        },
      },
    })
  }

  return { orderId: created.id, created: true }
}
