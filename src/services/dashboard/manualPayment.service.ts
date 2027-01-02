import { type OrderStatus, Payment, PaymentFundsFlow, Prisma, TransactionStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { BadRequestError, NotFoundError, ConflictError } from '@/errors/AppError'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { avisarEfectivoConTarjetaEnDuda } from '@/services/shared/avisoDeEfectivoConTarjetaEnDuda'
import { earnPoints } from '@/services/dashboard/loyalty.dashboard.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import { updateCustomerMetrics } from '@/services/dashboard/customer.dashboard.service'
import { cerrarLealtadDeLaVenta, registrarErrorDeLealtad } from '@/services/shared/cierreDeLealtad'

import type { CreateManualPaymentInput } from '@/schemas/dashboard/manualPayment.schema'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import { assertVenueSalesEnabledInTx } from '@/utils/ventasApagadas'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { alQuedarPagadaEnTx } from '../creditPacks/entregaDelFolio'
import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { cajaDelPago } from '@/services/shared/cajaDelAparato'
import { laPeticionDijoSuCaja, prepararCajaDelCobro } from '@/services/shared/cajaDelCobro'
import { paymentCountsAsDrawerCash } from '@/services/shared/tenderSemantics'
import {
  claimShiftForCapturedPayment,
  lockExistingOrderForPayment,
  marcasDeLaCorreccion,
  recordPendingPaymentShiftReconciliation,
  resolvePaymentShiftReconciliationEnabled,
  guardarLaCajaDelCobroEnTx,
  ventaDeEncargoEnSuTurnoTx,
} from '@/services/shared/paymentShiftClaim'
import { countPriorCompletedPayments } from '@/services/shared/priorCompletedPayments'
import { rechazarAccionDeCobroSobreRappiEnEfectivo } from '@/services/shared/rappiEfectivoGuard'
import { assertNotCardOnlineOrderInTx, esCuentaDeFolioEnTx } from '@/services/online-ordering/card/guards'
import {
  estadoParaCobrar,
  notarDineroEnFolioCerradoEnTx,
  reabrirSiRecibeDinero,
  textoDeCuentaAnulada,
} from '@/services/shared/cuentaCancelada'
import { contratoDePagoManual } from '@/services/fiscal/contratoDePrecio'
import { operationHash } from '@/utils/operationHash'
import { withDeadlockRetry, isRetryableDbError } from '@/utils/serializableRetry'
import { enqueuePaymentCommissionInTx } from '@/services/tpv/paymentEffects.service'
import type { FolioCambiado } from '@/services/online-ordering/constants'
import { publicarFolioCambiado } from '@/services/online-ordering/traySocket'
import { esVentaYaCobrada } from '@/services/shared/ligaDeClienteEnVenta'
import { computeOrderBalance, type OrderBalance } from '@/services/shared/orderBalance'
import { beneficiarioDeLaVenta } from '@/services/shared/beneficiarioDeLaVenta'
import { loVistoCambio } from '@/services/shared/loVistoCambio'
import { encargoCambiado } from '@/services/workOrders/candado'
import { revisarAbono } from '@/services/workOrders/contenido'
import { anotarMovimientoEnTx, cuantoEntro, type Correccion } from '@/services/workOrders/dinero'

/**
 * 🔴 R7-1 (ronda 7 post-QA de sellos tardíos; decisión del founder del 16-oct, «como Square»): una venta cobrada queda CERRADA. El
 * pago manual rechaza una venta existente PAID o REFUNDED para TODOS (con o sin permiso: es regla de producto); lo extra se registra
 * como venta nueva. Precedente en `docs/decisiones-de-producto/precedentes.md` (el último del 16-oct).
 */
export const MENSAJE_VENTA_YA_COBRADA = 'Esta venta ya está cobrada. Para cobrar algo extra, registra una venta nueva.'
export const CODIGO_VENTA_YA_COBRADA = 'ORDER_ALREADY_PAID'
export const MENSAJE_CUENTA_ANULADA = 'No se puede registrar un pago en una orden cancelada o eliminada'
export const estaAnulada = (cuenta: { status: OrderStatus }) => cuenta.status === 'CANCELLED' || cuenta.status === 'DELETED'

/**
 * hz:39ee10e9:D9 · Lo que se autoriza al registrar un pago en una cuenta, además del importe: de quién es, a quiénes se les cuenta la visita,
 * si este pago la deja pagada (entonces entrega, premia y descuenta) y si estaba anulada (la reabre). El saldo no: un abono sigue siendo
 * bueno si pidieron algo más.
 */
export const loQueAutorizaElPago = (
  cuenta: { status: OrderStatus; customerId: string | null; orderCustomers: Array<{ customerId: string; isPrimary: boolean }> },
  quedaPagada: boolean,
): string =>
  operationHash([
    estaAnulada(cuenta),
    beneficiarioDeLaVenta(cuenta.orderCustomers.find(c => c.isPrimary)?.customerId, cuenta.customerId) ?? null,
    cuenta.orderCustomers.map(c => c.customerId).sort(),
    quedaPagada,
  ])

/** Lo que una cuenta debe hoy y cómo la deja este pago, con las cuentas de `createManualPayment` y sin escribir nada. */
export function cuentaConEstePago(
  cuenta: Parameters<typeof loQueAutorizaElPago>[0] &
    Parameters<typeof computeOrderBalance>[0] & {
      originSystem: string
      source: string | null
      payments: Parameters<typeof computeOrderBalance>[1]
    },
  pago: { amount: number; tipAmount: number },
) {
  const anulada = estaAnulada(cuenta)
  const pagos = [...cuenta.payments, { ...pago, type: 'REGULAR' as const }]
  // La de un pedido en línea anulado se reabre al recibirlo.
  const cubre = computeOrderBalance(cuenta, pagos).isFullyPaid
  const alCobrar = { ...cuenta, status: anulada ? estadoParaCobrar(cuenta, pago.amount + pago.tipAmount, cubre) : cuenta.status }
  const conEste = computeOrderBalance(alCobrar, pagos)
  const debe = computeOrderBalance(alCobrar, cuenta.payments).remainingBalance
  return { anulada, debe, conEste, visto: loQueAutorizaElPago(cuenta, conEste.isFullyPaid) }
}

type PagoPedido = CreateManualPaymentInput & { idempotencyKey?: string; visto?: string }
/**
 * Lo que sólo sabe quien cobra desde el encargo; nunca viene del cuerpo. `expectedRemaining`: lo que faltaba en su pantalla. `corrige`: no es
 * otro abono, ése se anotó de menos; se suma a la caja y al turno donde entró, nunca a los de hoy.
 */
interface DeEncargo {
  expectedRemaining?: Prisma.Decimal
  corrige?: Correccion & { paymentId: string }
}
const huellaDelPago = (venueId: string, staffId: string, input: PagoPedido) =>
  operationHash({
    ...input,
    idempotencyKey: undefined,
    visto: undefined,
    staffId,
    venueId,
    amount: new Prisma.Decimal(input.amount).toString(),
    tipAmount: new Prisma.Decimal(input.tipAmount ?? '0').toString(),
    taxAmount: new Prisma.Decimal(input.taxAmount ?? '0').toString(),
    discountAmount: new Prisma.Decimal(input.discountAmount ?? '0').toString(),
  })
/** El pago que ya se guardó con esa llave. Si la llave es de otra operación, la rechaza. */
export async function pagoYaRegistrado(db: Pick<Prisma.TransactionClient, 'payment'>, venueId: string, staffId: string, input: PagoPedido) {
  if (!input.idempotencyKey) return null
  const previous = await db.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: input.idempotencyKey } } })
  if (
    previous &&
    (previous.processorData as Record<string, unknown> | null)?.manualPaymentRequestHash !== huellaDelPago(venueId, staffId, input)
  ) {
    throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
  }
  return previous
}

/**
 * Record a manual payment (admin-only). Two modes:
 *
 *   1. `input.orderId` provided → attach payment to existing order, update
 *      paidAmount/remainingBalance/paymentStatus. Cannot exceed order total.
 *
 *   2. `input.orderId` omitted → bookkeeping entry for money that never passed
 *      through Avoqado. A shadow Order of type=MANUAL_ENTRY is created with
 *      subtotal=amount, paymentStatus=PAID, no items. Revenue reports keep it,
 *      operational reports (kitchen, KDS) can filter by type.
 *
 * Inventario (fase 5.6): el modo 1 deja su vale durable (`InventoryPosting`) en
 * la MISMA transacción que marca la orden PAID, y lo aplica tras el commit.
 * Antes no descontaba nada — la orden se marcaba pagada y la mercancía salía
 * sin bajar del almacén. El modo 2 crea una orden sombra SIN renglones, así que
 * su vale nace SKIPPED: no hay qué descontar, pero queda constancia.
 *
 * Side effects NOT handled here (by design — out of V1 scope):
 *   - Socket.io broadcast
 *   - Receipt email
 */
export async function createManualPayment(
  venueId: string,
  staffId: string,
  /** `visto`: `loQueAutorizaElPago` como se enseñó. Si con el candado puesto ya es otra cosa, no se guarda nada. */
  input: PagoPedido,
  retryAttempt = 0,
  deEncargo?: DeEncargo,
): Promise<Payment> {
  const { expectedRemaining, corrige } = deEncargo ?? {}
  const amount = new Prisma.Decimal(input.amount)
  const tipAmount = new Prisma.Decimal(input.tipAmount ?? '0')
  const taxAmount = new Prisma.Decimal(input.taxAmount ?? '0')
  const discountAmount = new Prisma.Decimal(input.discountAmount ?? '0')
  // 🔴 D12: lo COBRADO sin propina, lo que guarda el cobro (como cualquier otro). En la orden sombra el «Monto» es el subtotal:
  // el cliente pagó monto + IVA − descuento. Antes el cobro guardaba el monto solo y no cuadraba con la venta (caja, turno,
  // reportes y el tope de lo reembolsable leen el cobro). Con orden existente el IVA y el descuento no aplican.
  const cobrado = input.orderId ? amount : amount.plus(taxAmount).minus(discountAmount)
  if (cobrado.lessThan(0)) throw new BadRequestError('El descuento no puede exceder el monto más el IVA')
  if (input.idempotencyKey !== undefined && !/^[A-Za-z0-9_-]{8,64}$/.test(input.idempotencyKey)) {
    throw new BadRequestError('La llave de idempotencia debe tener de 8 a 64 caracteres alfanuméricos, guiones o guiones bajos')
  }
  const requestHash = input.idempotencyKey ? huellaDelPago(venueId, staffId, input) : null
  const existingAttempt = (db: Pick<Prisma.TransactionClient, 'payment'>) => pagoYaRegistrado(db, venueId, staffId, input)
  const previous = await existingAttempt(prisma)
  if (previous) return previous
  if (!input.orderId) await assertVenueSalesEnabled(venueId)

  // Validate waiter exists and belongs to this venue (don't let a client
  // forge an arbitrary staff ID and attribute a commission to someone
  // who isn't part of the venue).
  if (input.waiterId) {
    const staffVenue = await prisma.staffVenue.findFirst({
      where: { staffId: input.waiterId, venueId, active: true },
      select: { staffId: true },
    })
    if (!staffVenue) {
      throw new BadRequestError('El mesero seleccionado no pertenece a esta sucursal')
    }
  }

  // Validate customer belongs to this venue (cross-tenant isolation).
  if (input.customerId) {
    const customer = await prisma.customer.findFirst({
      where: { id: input.customerId, venueId },
      select: { id: true },
    })
    if (!customer) {
      throw new BadRequestError('El cliente seleccionado no pertenece a esta sucursal')
    }
  }

  // Validate table belongs to this venue (only meaningful for shadow orders).
  if (input.tableId) {
    const table = await prisma.table.findFirst({
      where: { id: input.tableId, venueId },
      select: { id: true },
    })
    if (!table) {
      throw new BadRequestError('La mesa seleccionada no pertenece a esta sucursal')
    }
  }

  // Serializable isolation prevents the "lost update" race where two concurrent
  // payments both read paidAmount=X and each pass the "does not exceed total"
  // check, ending with sum(payments) > total. Under Serializable one of them
  // fails with a serialization error instead of silently overpaying.
  // Capture loyalty + customer-metrics side-effect inputs from inside the tx so
  // we can fire them AFTER the tx commits — keeps downstream failures from
  // rolling back the payment (matches the TPV pattern).
  //
  // Modo1 delega a la regla común; las sombras conservan sus métricas y earnPoints propios.
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  // R11-8: los vales v7 de la venta; se importa ANTES de abrir la transacción (para no cargar módulos dentro de ella).
  const { lockAreaTicketCheckoutHierarchy, cerrarSesionDeValesAlCerrarLaVenta } = await import(
    '@/services/mobile/areaTicketV7.mobile.service'
  )

  // Keep the canonical transaction/budget visible to the financial architecture guards.
  // R65 b: todo lo que el cuerpo deja para después del commit (lealtad, métricas, vale, sesión) nace DENTRO de cada intento y sale en el
  // retorno; un intento abortado por 40P01 no deja nada a medias.
  const bundle = await withDeadlockRetry(
    async tx => {
      let loyaltyCustomerId: string | null = null
      let legacyCustomer: { id: string; firstName: string | null; lastName: string | null } | null = null
      let loyaltyOrderTotal: Prisma.Decimal = new Prisma.Decimal(0)
      let loyaltyOrderId: string = ''
      let loyaltyShouldEarn = false
      const metricsCustomerIds = new Set<string>()
      const metricsState: { orderTotal: Prisma.Decimal | null } = { orderTotal: null }
      const postingState: { id: string | null } = { id: null }
      // hz:433063d4:D18: lo que la reapertura de un folio dejó cambiado; se publica DESPUÉS del commit (nace en cada intento).
      const folioCambiado: FolioCambiado = {}
      const sesionState: { cerrada: boolean } = { cerrada: false }

      // 🔴 R11-8: PRIMERA sentencia, la jerarquía de vales (sesión → vales → venta; `null` sin sesión), ANTES del candado de la
      // venta: el mismo orden que la finalización y el registrador de la terminal. Cerrar aquí la sesión sin ella sería venta →
      // sesión, al revés, y una terminal que registra a la vez se interbloquearía con este pago.
      const vales = input.orderId ? await lockAreaTicketCheckoutHierarchy(tx, { venueId, orderId: input.orderId }) : null
      sesionState.cerrada = false
      const previous = await existingAttempt(tx)
      if (previous) return { replay: previous }
      let anchorOrderId: string
      let anchorOrderTotal: Prisma.Decimal
      // T18f: el saldo CANÓNICO de la cuenta existente tras este pago (`computeOrderBalance`); null en la orden sombra.
      let saldoCanonico: OrderBalance | null = null
      let aggregatedTipAmount: Prisma.Decimal = tipAmount
      let isShadow = false
      // Captured from the existing order in Mode 1 so the post-payment update
      // can recompute Order.total = subtotal - discount + cumulative tips.
      let orderSubtotal: Prisma.Decimal = new Prisma.Decimal(0)
      let orderDiscount: Prisma.Decimal = new Prisma.Decimal(0)
      // Renglones de la orden existente: el vale de inventario los necesita
      // para nacer en ESTA misma transacción cuando el pago la salda.
      let orderItems: unknown[] = []
      let yaEstabaPagada = false
      let esDeEncargo = false
      // S9 v5 (B3): lo que la nota necesita de la cuenta existente (Modo 1); la sombra no es de folio.
      let paraLaNota: { source: string | null; reabierta: boolean } | null = null

      // Disciplina global de locks para dinero sobre una orden durable:
      // Order → Payment (si aplica) → Shift. Una sombra todavía no tiene fila
      // Order, así que conserva el camino seguro Shift → INSERT Order.
      if (input.orderId) {
        await lockExistingOrderForPayment(tx, { venueId, orderId: input.orderId })
        // hz:ddfcd1d0:D5 (Codex r7 #2): una sucursal con las ventas apagadas no cobra una cuenta, tampoco desde el panel (como el efectivo del POS,
        // Codex r3 #1). Bajo el candado de las ventas, después del de la venta: o termina antes del apagado o ya lo lee.
        await assertVenueSalesEnabledInTx(tx, venueId)
        // Bajo ese candado y antes de la primera escritura (el reclamo del turno), lo que la venta dice HOY. El reintento por
        // serialización vuelve a entrar aquí desde cero, así que también vuelve a evaluar la regla.
        const venta = await tx.order.findFirst({
          where: { id: input.orderId, venueId },
          select: { paymentStatus: true, thirdPartyCashDue: true },
        })
        // Rappi 2b (T7): el pago manual no sabe repartir venta, propina y lo de Rappi ⇒ 409 antes de escribir.
        if (venta) rechazarAccionDeCobroSobreRappiEnEfectivo(venta)
        // Pedidos en línea fase 2: un pedido pagado con tarjeta en línea no recibe un pago manual (bajo el mismo candado).
        await assertNotCardOnlineOrderInTx(tx, { venueId, orderId: input.orderId })
        // 🔴 R7-1: venta ya cobrada (PAID/REFUNDED) ⇒ 400 para todos. Cierra de raíz re-cobrar una venta cobrada (tras un
        // reembolso, o tras corregir/cancelar su cobro en el panel, la venta sigue PAID y el saldo de aquí se reabría) y, con eso,
        // colar un cliente con su lealtad (Codex r9/r10/r11). La caja del POS ya lo rechazaba («Order is already paid»). R8-1: ningún
        // cobro que entra por otro canal la baja a PARTIAL, así que esta regla no se esquiva. (R8-3a: la regla R5-1 —cambiar el
        // cliente de una venta cobrada pedía `payments:create`— quedó muerta detrás de ésta y se quitó.)
        if (venta && esVentaYaCobrada(venta)) throw new BadRequestError(MENSAJE_VENTA_YA_COBRADA, CODIGO_VENTA_YA_COBRADA)
      }
      const priorCompletedPaymentCount = input.orderId ? await countPriorCompletedPayments(tx, { venueId, orderId: input.orderId }) : 0

      // ── ¿A QUÉ TURNO SE LE SUMA ESTE PAGO? ──────────────────────────────────────────────
      //
      // El turno abierto del NEGOCIO, no el de quien lo captura (`@/services/shared/turnoDeCaja.ts`):
      // quién cobró vive en `processedById`.
      //
      // 🔴 El claim ES el incremento, y va PRIMERO: un `updateMany` condicionado a
      // `{ venueId, status: 'OPEN', endTime: null }`, igual que los tres rieles de reembolso. Antes
      // era un `shift.update({ where: { id } })` al FINAL de la transacción, y eso tenía dos
      // agujeros de dinero: sin `venueId` aceptaba el turno de OTRO negocio, y sin `status` sumaba
      // ventas a un turno ya CERRADO — reescribiendo hacia atrás un corte que una persona ya firmó.
      //
      // 🔴 Y va antes de crear nada porque el `shiftId` se estampa en la orden sombra y en el
      // `Payment`: sellarlos con un turno cuyo claim no ganó dejaría dinero colgando de un turno al
      // que nunca se le sumó, y un recálculo desde los pagos discreparía de su propio `totalSales`.
      // El UPDATE además toma el candado de la fila, así que un cierre concurrente espera a que
      // esta transacción termine y ve el incremento.
      //
      // ⚠️ PRECIO DECLARADO, a medir antes de un sábado ocupado: reclamar al PRINCIPIO significa que
      // el candado sobre la fila del `Shift` se sostiene durante TODA esta transacción (órdenes,
      // artículos, inventario, lealtad), y **todo pago del negocio contiende sobre esa misma fila**
      // porque el turno es uno solo. Es correcto —es justo lo que impide sellar un `shiftId` cuyo
      // claim no ganó— pero convierte el turno en un punto de serialización. Si aparece contención,
      // la salida NO es soltar el candado: es acortar la transacción (sacar de ella lo que no es
      // dinero), porque mover el claim al final devuelve el agujero que este cambio cerró.
      const shiftClaim = await claimShiftForCapturedPayment(tx, {
        venueId,
        amountPesos: cobrado,
        tipPesos: tipAmount,
        // Una Order se cuenta al primer cobro durable; abonos posteriores no la
        // vuelven a contar. La sombra nace y se salda con este primer cobro.
        incrementTotalOrders: !input.orderId || priorCompletedPaymentCount === 0,
        // Sin orden, la sombra nace después de este claim y SIN renglones: nunca es una cuenta de tarjetas.
        orderId: input.orderId ?? null,
        delCobro: corrige,
      })
      const shiftId = shiftClaim.shiftId

      if (input.orderId) {
        // Mode 1 — attach to existing order
        // Fetch ALL OrderCustomer rows (not filtered by isPrimary) so we can
        // increment customer metrics for every customer associated with the
        // order, while loyalty points still go only to the primary. Mirrors
        // TPV's payment.tpv.service.ts handling.
        const order = await tx.order.findFirst({
          where: { id: input.orderId, venueId },
          include: {
            payments: { where: { status: TransactionStatus.COMPLETED } },
            customer: { select: { id: true, firstName: true, lastName: true } },
            orderCustomers: { select: { customerId: true, isPrimary: true } },
            // Sin los renglones el vale nacería vacío y la venta seguiría sin
            // descontar del almacén — que es justo el hueco que este include cierra.
            items: { include: { modifiers: { include: { modifier: true } } } },
          },
        })

        if (!order) {
          throw new NotFoundError('Orden no encontrada')
        }

        // Reject payments on terminated orders. Without this guard, an admin
        // could attach cash to a CANCELLED/DELETED order and revenue reports
        // would credit a sale that the customer never confirmed.
        // 🔴 S9 (P2-5): salvo la cuenta anulada de un FOLIO. Lo que aquí se registra es dinero YA capturado (una transferencia tardía,
        // el resto de un abono sin red), y el folio ya vale el precio que vio la clienta (su beneficio quedó como cortesía al anularlo):
        // se revive en ESTA transacción con la regla de siempre (`reabrirSiRecibeDinero`, como el POS y la TPV) y se salda con la
        // aritmética de hoy. Las demás cuentas anuladas lo siguen rechazando.
        let estadoAlCobrar = order.status
        if (estaAnulada(order)) {
          if (!(await esCuentaDeFolioEnTx(tx, { venueId, orderId: order.id }))) {
            throw new BadRequestError(textoDeCuentaAnulada(order.mergedIntoOrderId, MENSAJE_CUENTA_ANULADA))
          }
          estadoAlCobrar = await reabrirSiRecibeDinero(tx, {
            venueId,
            orderId: order.id,
            status: order.status,
            originSystem: order.originSystem,
            source: order.source,
            cobrado: amount.plus(tipAmount),
            // Codex r13 #1: ¿lo cobrado cubre lo que la cuenta debe TAL COMO ESTÁ (cancelada)? Es lo que decide si el folio pasa a
            // «Por entregar». Con IVA incluido (los folios nacen así) es exactamente el saldo de la cuenta viva.
            cubreComoCancelada: computeOrderBalance(order, [...order.payments, { amount, tipAmount, type: 'REGULAR' }]).isFullyPaid,
            canal: 'manualPayment',
            idempotencyKey: input.idempotencyKey ?? null,
            staffId,
            folioCambiado,
          })
        }
        // La cuenta con el estado con el que RECIBE este dinero: los saldos de abajo se calculan con él.
        const cuenta = { ...order, status: estadoAlCobrar }
        paraLaNota = { source: order.source, reabierta: estadoAlCobrar !== order.status }

        anchorOrderId = order.id

        // Capture subtotal/discount for the post-payment Order.total recomputation
        // below (TPV alignment). Stored on closure so the order.update branch can
        // reuse them without re-fetching.
        orderSubtotal = new Prisma.Decimal(order.subtotal)
        orderDiscount = new Prisma.Decimal(order.discountAmount ?? 0)
        orderItems = order.items ?? []
        yaEstabaPagada = order.paymentStatus === 'PAID'
        esDeEncargo = order.workOrderId != null

        // 🔴 T18f (Codex fase 2 r3 #2): lo pagado, el total y el saldo salen de la función CANÓNICA (`computeOrderBalance`), la misma
        // que usa la terminal (`updateOrderTotalsForStandalonePayment`): propinas dentro del total y de lo pagado, IVA aparte según el
        // contrato, y un REFUND NO reabre saldo (antes se sumaban TODOS los COMPLETED, con el reembolso negativo restando).
        // Las filas ya vienen con `type`: sin él un reembolso sería indistinguible de un cobro negativo.
        const saldoAntes = computeOrderBalance(cuenta, order.payments)
        saldoCanonico = computeOrderBalance(cuenta, [...order.payments, { amount, tipAmount, type: 'REGULAR' }])
        aggregatedTipAmount = saldoCanonico.tipAmount
        anchorOrderTotal = saldoCanonico.total

        // Dos abonos, o dos correcciones, con la misma cifra a la vista: con la cuenta tomada, el segundo ya ve otra.
        if (expectedRemaining && !saldoAntes.remainingBalance.equals(expectedRemaining)) throw encargoCambiado()
        if (corrige && !(await cuantoEntro(tx, corrige.paymentId)).entro.equals(corrige.before)) throw encargoCambiado()
        if (esDeEncargo) revisarAbono(order, amount, saldoAntes.remainingBalance, corrige?.before)
        if (saldoCanonico.paidAmount.greaterThan(anchorOrderTotal)) {
          throw new BadRequestError(`El pago excede el saldo pendiente. Pendiente: ${saldoAntes.remainingBalance.toFixed(2)}`)
        }

        // Con el candado de la cuenta: quien le cambie personas también la toma y la marca (`marcarLaCuenta`), así que `order` es la de hoy.
        if (input.visto && loQueAutorizaElPago(order, saldoCanonico.isFullyPaid) !== input.visto) throw loVistoCambio()

        // La regla común lee las ligas persistidas tras el commit; el respaldo es sólo el cliente heredado de ESTA orden.
        if (saldoCanonico.isFullyPaid) {
          loyaltyOrderId = order.id
          legacyCustomer = order.customerId
            ? { id: order.customerId, firstName: order.customer?.firstName ?? null, lastName: order.customer?.lastName ?? null }
            : null
          loyaltyOrderTotal = Prisma.Decimal.max(new Prisma.Decimal(0), anchorOrderTotal.minus(aggregatedTipAmount))
        }

        // If admin attached a customer and the order didn't have one (no
        // primary OrderCustomer AND no legacy customerId), create the link as
        // primary so future reports / loyalty know who paid.
        const hasPrimary = order.orderCustomers.some(oc => oc.isPrimary)
        if (input.customerId && !order.customerId && !hasPrimary) {
          await tx.orderCustomer.create({
            data: { orderId: order.id, customerId: input.customerId, isPrimary: true },
          })
        }
      } else {
        // Mode 2 — create shadow order to anchor this standalone payment.
        // Amounts follow the usual invoice structure:
        //   subtotal = amount (the line value the admin claims)
        //   + taxAmount  (IVA the admin declares, 0 default)
        //   - discountAmount (promo the admin applied, 0 default)
        //   + tipAmount
        //   = total (what the client actually paid).
        isShadow = true
        const shadowTotal = cobrado.plus(tipAmount)
        const orderNumber = `ORD-MANUAL-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
        const shadow = await tx.order.create({
          data: {
            venueId,
            // 🔴 La orden sombra ancla un cobro que está ocurriendo AHORA: cae en el mismo
            // turno que su `Payment`, reusando el `shiftId` ya resuelto arriba (nunca una
            // segunda consulta, que podría devolver otro turno si alguien cierra caja en medio).
            shiftId,
            orderNumber,
            type: 'MANUAL_ENTRY',
            source: 'DASHBOARD_MANUAL',
            status: 'COMPLETED',
            paymentStatus: 'PAID',
            // Única ruta donde un humano teclea el IVA a mano: sólo un valor > 0
            // demuestra "aparte" (`contratoDePagoManual`). 0 o ausente no se adivina.
            contratoDePrecio: contratoDePagoManual(taxAmount.toFixed(2)),
            subtotal: amount,
            taxAmount,
            discountAmount,
            total: shadowTotal,
            paidAmount: shadowTotal,
            remainingBalance: new Prisma.Decimal(0),
            tipAmount,
            completedAt: new Date(),
            // Optional attributions — set when admin provides them so reports
            // by table / customer pick these manual entries up too.
            ...(input.tableId ? { tableId: input.tableId } : {}),
            // Task 2b: con cliente, la sombra nace con su obligación de lealtad en la MISMA escritura que la deja PAID (la
            // recupera el reconciliador si el proceso muere antes de acreditarla), con quien la registró como autor del sello.
            ...(input.customerId ? { customerId: input.customerId, loyaltyEligibleAt: new Date(), loyaltyStaffId: staffId } : {}),
            // createdBy = the admin who recorded it (audit trail).
            // servedBy = the waiter who gets tip / commission credit.
            createdById: staffId,
            servedById: input.waiterId ?? staffId,
            // Attribution + audit trail inside posRawData JSON so any future
            // report can tell "this came from the admin dashboard, not a
            // real order".
            posRawData: {
              manualEntry: true,
              recordedByStaffId: staffId,
              ...(input.waiterId ? { waiterId: input.waiterId } : {}),
              ...(input.customerId ? { customerId: input.customerId } : {}),
              ...(input.tableId ? { tableId: input.tableId } : {}),
              ...(input.reason ? { reason: input.reason } : {}),
            },
          },
        })
        anchorOrderId = shadow.id
        anchorOrderTotal = shadowTotal

        // If a customer was attached, also create the OrderCustomer link as
        // primary so loyalty / per-customer reports surface this entry. Queue
        // both metrics + loyalty for the attached customer (no secondaries on
        // shadow orders — they're single-customer by definition).
        if (input.customerId) {
          await tx.orderCustomer.create({
            data: { orderId: shadow.id, customerId: input.customerId, isPrimary: true },
          })
          metricsCustomerIds.add(input.customerId)
          metricsState.orderTotal = shadowTotal
          loyaltyCustomerId = input.customerId
          loyaltyOrderId = shadow.id
          loyaltyOrderTotal = Prisma.Decimal.max(new Prisma.Decimal(0), shadowTotal.minus(tipAmount))
          loyaltyShouldEarn = true
        }
      }

      // Gross/net amounts include tip — same convention as TPV recordFastPayment.
      // VenueTransaction.grossAmount and Payment.netAmount must include tip so
      // settlement reports total the actual cash collected, not just the sale price.
      const grossWithTip = cobrado.plus(tipAmount)

      // Sólo quien dijo en qué caja cobra (un encargo): los demás cobros a mano se guardan como siempre.
      if (laPeticionDijoSuCaja()) await prepararCajaDelCobro(tx, venueId, { clientCreatedAt: null })
      const payment = await tx.payment.create({
        data: {
          venueId,
          orderId: anchorOrderId,
          shiftId,
          idempotencyKey: input.idempotencyKey ?? null,
          amount: cobrado,
          tipAmount,
          method: input.method,
          source: input.source,
          externalSource: input.externalSource ?? null,
          // 🔑 Clasificación financiera SERVER-OWNED (auditoría 2026-08-15): este endpoint
          // registra dinero que Avoqado NO procesó — una terminal ajena (BBVA), una
          // transferencia directa, un cobro en otra app. La VENTA sí se registra (Avoqado
          // centraliza use o no la TPV) y cuenta en ventas, corte, inventario y reportes;
          // lo que NUNCA debe hacer es sumar al saldo "por depositar", porque ese dinero
          // ya lo tiene el negocio o se lo deposita el otro banco.
          // Efectivo capturado a mano sí entra al cajón; el resto es registro externo.
          fundsFlow: input.method === 'CASH' ? PaymentFundsFlow.CASH_DRAWER : PaymentFundsFlow.EXTERNAL_RECORDED,
          status: 'COMPLETED',
          processedById: staffId,
          // Fee fields are required on Payment model — manual payments have no processor fees.
          feePercentage: new Prisma.Decimal(0),
          feeAmount: new Prisma.Decimal(0),
          netAmount: grossWithTip,
          // Payment has no dedicated notes column. Preserve the admin's reason
          // (and tag the provenance) inside processorData so it's auditable.
          processorData: {
            manualEntry: true,
            ...(requestHash ? { manualPaymentRequestHash: requestHash } : {}),
            shadowOrder: isShadow,
            recordedByStaffId: staffId,
            ...(input.reason ? { reason: input.reason } : {}),
            ...(corrige ? { corrige: corrige.paymentId, before: corrige.before, after: corrige.after } : {}),
          },
          // La caja de origen, si sigue abierta, la guarda `guardarLaCajaDelCobroEnTx`.
          posRawData: corrige && (await marcasDeLaCorreccion(tx, venueId, corrige, shiftId, () => undefined)),
        },
      })

      await recordPendingPaymentShiftReconciliation(tx, {
        claim: shiftClaim,
        venueId,
        paymentId: payment.id,
        orderId: anchorOrderId,
        staffId,
        channel: 'manualPayment',
        amountPesos: cobrado,
        tipPesos: tipAmount,
        reconciliationEnabled,
      })

      // hz:de3ca3e4:D1 (v12.3 B1): la gaveta abierta de su caja se GUARDA en el pago aquí (ayudante común de los escritores de efectivo):
      // si alguien firma antes de que se anote el movimiento, entra NORMAL a ese corte.
      await guardarLaCajaDelCobroEnTx(tx, {
        venueId,
        paymentId: payment.id,
        caja: cajaDelPago(payment),
        llegada: payment.createdAt,
        horaDelCobro: payment.horaDelCobro ?? null,
        efectivo: paymentCountsAsDrawerCash(payment),
        pedida: corrige?.sesionId,
      })
      if (corrige) {
        const deCuanto = { before: corrige.before, after: corrige.after }
        await anotarMovimientoEnTx(tx, payment.id, staffId, 'WORK_ORDER_PAYMENT_CORRECTED', deCuanto)
      } else if (esDeEncargo) await anotarMovimientoEnTx(tx, payment.id, staffId, 'WORK_ORDER_PAYMENT_ADDED')

      // Mirror the TPV recordFastPayment side effects so financial reports stay
      // aligned. These three writes used to be skipped for manual payments,
      // causing settlement / shift / payment-allocation reports to under-count
      // by the manual sales total.

      // 1. VenueTransaction — drives settlement / payout reports.
      await tx.venueTransaction.create({
        data: {
          venueId,
          paymentId: payment.id,
          type: 'PAYMENT',
          grossAmount: grossWithTip,
          feeAmount: new Prisma.Decimal(0),
          netAmount: grossWithTip,
          status: 'PENDING',
        },
      })

      // 2. PaymentAllocation — joins payment ↔ order amount allocation.
      // For manual payments we always allocate the full payment to its anchor
      // order (no split). Mode 1 partial payments still create one allocation
      // per call; the order accumulates them via PaymentAllocation rows.
      await tx.paymentAllocation.create({
        data: {
          paymentId: payment.id,
          orderId: anchorOrderId,
          amount: cobrado,
        },
      })

      // Only update existing-order totals in Mode 1; shadow orders were
      // already created with final values and don't need a second update.
      if (!isShadow) {
        // ✅ TPV ALIGNMENT: paidAmount and Order.total must include cumulative tips.
        // TPV's recordOrderPayment treats paidAmount as "cash collected (amount + tip)"
        // and recomputes Order.total = subtotal + tax - discount + cumulative tips.
        // Without this, reports that join Order.total vs Payment.netAmount see
        // different sums (e.g. order.total=100, payment.netAmount=110, paidAmount=100).
        // T18f: el saldo canónico calculado arriba (Modo 1; la sombra no entra a esta rama).
        const saldo = saldoCanonico!
        const newTotalPaid = saldo.paidAmount
        const fullyPaid = saldo.isFullyPaid

        await tx.order.update({
          where: { id: anchorOrderId },
          data: {
            paymentStatus: fullyPaid ? 'PAID' : 'PARTIAL',
            paidAmount: newTotalPaid,
            remainingBalance: saldo.remainingBalance,
            tipAmount: aggregatedTipAmount,
            total: anchorOrderTotal,
            // Flip status to COMPLETED only when the order is fully settled —
            // matches the TPV path. Without this, "orders by status" reports
            // count fully-paid orders as still pending.
            ...(fullyPaid ? { status: 'COMPLETED', completedAt: new Date() } : {}),
            ...(fullyPaid && !yaEstabaPagada ? { loyaltyEligibleAt: new Date(), loyaltyStaffId: staffId } : {}),
          },
        })
        if (esDeEncargo && fullyPaid && !yaEstabaPagada) await ventaDeEncargoEnSuTurnoTx(tx, { orderId: anchorOrderId, shiftId })
        // 🔴 S9 v5 (B3): la nota del dinero que entra (un folio «Nadie» anulado avisa una vez y renueva su recuperación).
        if (paraLaNota) {
          await notarDineroEnFolioCerradoEnTx(tx, {
            venueId,
            orderId: anchorOrderId,
            entra: cobrado.plus(tipAmount), // lo mismo que se escribió en la fila, en pesos
            source: paraLaNota.source,
            reabierta: paraLaNota.reabierta,
            canal: 'manualPayment',
            paymentId: payment.id,
            idempotencyKey: input.idempotencyKey ?? null,
            staffId,
          })
        }

        // Vale durable de inventario, atómico con la transición a PAID. Sólo al
        // SALDAR (un abono parcial no descuenta, igual que en el TPV) y sólo si
        // la orden no venía ya pagada, para no abrir un segundo vale sobre una
        // venta que ya dedujo.
        if (fullyPaid && !yaEstabaPagada) {
          const posting = await createSalePostingInTx(tx, {
            venueId,
            orderId: anchorOrderId,
            items: orderItems as any,
            staffId,
          })
          postingState.id = posting?.id ?? null
          // 🔴 R11-8: este vale ya tomó todos los renglones (también los del vale v7): la sesión deja de presentarse cobrable.
          if (vales) sesionState.cerrada = await cerrarSesionDeValesAlCerrarLaVenta(tx, vales.session, { venueId, orderId: anchorOrderId })
          // R8: el pago manual que salda una cuenta de tarjetas activa sus sobres en la MISMA transacción.
          await alQuedarPagadaEnTx(tx, {
            venueId,
            orderId: anchorOrderId,
            staffId,
            items: orderItems as Array<{ giftCardId?: string | null }>,
          })
        }
      }
      // Reference unused vars so TS doesn't complain — they're captured for
      // possible future expansion (per-payment breakdown, audit detail).
      void orderSubtotal
      void orderDiscount
      // FT-GRAVES T2: el MISMO gancho de comisión que la terminal, con el dinero. El esquema decide a quién; sin persona, nada.
      // Sin llave, un choque no se repite (ver el `catch` de abajo).
      await enqueuePaymentCommissionInTx(tx, payment.id, undefined, { seRepite: !!input.idempotencyKey })

      logger.info('Manual payment created', {
        paymentId: payment.id,
        orderId: anchorOrderId,
        venueId,
        staffId,
        amount: cobrado.toFixed(2),
        source: input.source,
        externalSource: input.externalSource,
        shadowOrder: isShadow,
        waiterId: input.waiterId ?? null,
      })

      return {
        result: payment,
        loyaltyCustomerId,
        legacyCustomer,
        loyaltyOrderTotal,
        loyaltyOrderId,
        loyaltyShouldEarn,
        metricsCustomerIds,
        metricsState,
        postingState,
        sesionState,
        folioCambiado,
      }
    },
    { etiqueta: 'createManualPayment', isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000, maxWait: 5_000 },
  ).catch(async error => {
    // Sólo con llave: sin ella, el choque es lo único que impide que un doble clic guarde el mismo pago dos veces.
    if (input.idempotencyKey && (error?.code === 'P2002' || isRetryableDbError(error))) {
      const winner = await existingAttempt(prisma)
      if (winner) {
        return { replay: winner }
      }
      if (isRetryableDbError(error)) {
        if (retryAttempt >= 2)
          throw new ConflictError('Conflicto de concurrencia. Reintenta con la misma llave de idempotencia.', 'PAYMENT_RETRY_REQUIRED')
        await new Promise(resolve => setTimeout(resolve, 50 * 2 ** retryAttempt))
        // Fresh invocation resets every post-commit effect; the outer attempt must not repeat them.
        const retried = await createManualPayment(venueId, staffId, input, retryAttempt + 1, deEncargo)
        return { replay: retried }
      }
    }
    throw error
  })
  // A unique-key loser rolled back ALL its writes. Never repeat customer metrics or other effects.
  if ('replay' in bundle) return bundle.replay as Payment
  const {
    result,
    loyaltyCustomerId,
    legacyCustomer,
    loyaltyOrderTotal,
    loyaltyOrderId,
    loyaltyShouldEarn,
    metricsCustomerIds,
    metricsState,
    postingState,
    sesionState,
    folioCambiado,
  } = bundle
  publicarFolioCambiado(venueId, result.orderId, folioCambiado)

  // Audit only the committed attempt, never an aborted Serializable retry.
  logAction({
    staffId,
    venueId,
    action: 'payment.manual.create',
    entity: 'Payment',
    entityId: result.id,
    data: {
      orderId: result.orderId,
      shadowOrder: !input.orderId,
      amount: amount.toFixed(2),
      tipAmount: tipAmount.toFixed(2),
      taxAmount: taxAmount.toFixed(2),
      discountAmount: discountAmount.toFixed(2),
      method: input.method,
      source: input.source,
      externalSource: input.externalSource ?? null,
      waiterId: input.waiterId ?? null,
      reason: input.reason ?? null,
      // R11-8: este pago cerró la venta y con ella su sesión de vales (dejó de ofrecer «cobrar el resto»).
      ...(sesionState.cerrada ? { sesionDeValesCerrada: true } : {}),
    },
  })

  // D10-B: una orden existente puede traer una tarjeta en duda (una orden sombra acaba de nacer: no). Sin esperarlo.
  if (input.orderId) void avisarEfectivoConTarjetaEnDuda(result)

  // 🔴 EL CAJÓN SUMA LA VENTA EN EFECTIVO (simétrico con el PAY_OUT del reembolso).
  //
  // Saldar una orden a mano era el ÚLTIMO camino de efectivo que no tocaba el
  // cajón: el reembolso SÍ resta automáticamente, así que un negocio que cobra
  // por aquí veía puro faltante inventado en su arqueo.
  //
  // Va FUERA de la tx a propósito, igual que los otros tres enganches: si la
  // escritura del cajón fallara, el pago ya cobrado no puede revertirse por eso.
  // `postCashSaleToDrawer` nunca lanza y es idempotente por paymentId, y es él
  // —vía `tenderSemantics`— quien decide si ese dinero entró de verdad al cajón;
  // aquí NO se filtra por `method === 'CASH'` (un vale con `countsAsPhysicalCash`
  // también es billete en la caja).
  await postCashSaleToDrawer({
    venueId,
    paymentId: result.id,
    caja: cajaDelPago(result),
    method: result.method,
    fundsFlow: result.fundsFlow,
    tenderTypeId: result.tenderTypeId,
    tenderCountsAsCash: result.tenderCountsAsCash,
    status: result.status,
    type: result.type,
    amount: result.amount,
    tipAmount: result.tipAmount,
    staffId,
    orderId: result.orderId,
  })

  // Aplicar el vale de inventario YA COMMITEADO el cobro. Nunca puede tumbar un
  // pago registrado: si truena, el posting queda pendiente y el sweeper lo
  // retoma — el dinero es un hecho, la deducción es reintentable.
  if (postingState.id) {
    try {
      await applySalePosting(postingState.id, staffId)
    } catch (deductionError: any) {
      logger.error('⚠️ Failed to apply inventory posting on manual payment (payment still succeeded)', {
        orderId: loyaltyOrderId,
        postingId: postingState.id,
        error: deductionError?.message ?? String(deductionError),
      })
    }
  }

  // Task 2b (Codex r3 #2): la sombra con cliente conserva sus números de siempre en línea —la visita CON propina, los puntos
  // SIN ella— y al terminar se cierra o deja su error igual que la regla compartida (`awardLoyaltyForPaidOrder`). Con error,
  // el reconciliador la recupera con la regla compartida (puntos sobre la misma base; la visita, si faltó, sin propina).
  const erroresDeLealtad: string[] = []
  if (!input.orderId && metricsCustomerIds.size > 0 && metricsState.orderTotal) {
    const metricsAmount = Number(metricsState.orderTotal.toString())
    for (const customerId of metricsCustomerIds) {
      try {
        await updateCustomerMetrics(customerId, metricsAmount, loyaltyOrderId, venueId)
        logger.info('📊 Customer metrics updated (manual payment)', {
          orderId: loyaltyOrderId,
          customerId,
          amount: metricsAmount,
        })
      } catch (metricsError: any) {
        erroresDeLealtad.push(`metrics:${customerId}:${metricsError?.message ?? String(metricsError)}`)
        logger.error('⚠️ Failed to update customer metrics on manual payment (payment still succeeded)', {
          orderId: loyaltyOrderId,
          customerId,
          venueId,
          error: metricsError?.message,
        })
      }
    }
  }

  // Step 2 — loyalty for the resolved primary customer only.
  if (input.orderId && loyaltyOrderId) {
    try {
      await awardLoyaltyForPaidOrder({
        venueId,
        orderId: loyaltyOrderId,
        orderTotal: loyaltyOrderTotal.toNumber(),
        staffId,
        legacyCustomer,
      })
    } catch (error) {
      logger.error('⚠️ Failed to award manual payment loyalty; reconciler will retry', { orderId: loyaltyOrderId, venueId, error })
    }
  } else if (loyaltyShouldEarn && loyaltyCustomerId) {
    const totalAsNumber = Number(loyaltyOrderTotal.toString())

    // Resolve StaffVenue.id for proper FK on LoyaltyTransaction.createdById.
    // earnPoints internally writes a LoyaltyTransaction whose createdById
    // references StaffVenue.id (NOT Staff.id). Passing the raw staffId silently
    // fails the FK and the loyalty transaction is dropped (caught below). TPV
    // resolves StaffVenue first — we mirror that.
    let staffVenueId: string | undefined = undefined
    try {
      const staffVenue = await prisma.staffVenue.findFirst({
        where: { staffId, venueId },
        select: { id: true },
      })
      staffVenueId = staffVenue?.id
    } catch (sfErr: any) {
      logger.warn('Could not resolve StaffVenue for loyalty FK; loyalty will use undefined createdBy', {
        staffId,
        venueId,
        error: sfErr?.message,
      })
    }

    try {
      const loyaltyResult = await earnPoints(venueId, loyaltyCustomerId, totalAsNumber, loyaltyOrderId, staffVenueId)
      logger.info('🎁 Loyalty points earned (manual payment)', {
        orderId: loyaltyOrderId,
        customerId: loyaltyCustomerId,
        orderTotal: totalAsNumber,
        pointsEarned: loyaltyResult.pointsEarned,
        newBalance: loyaltyResult.newBalance,
      })
    } catch (loyaltyError: any) {
      erroresDeLealtad.push(`loyalty:${loyaltyCustomerId}`)
      logger.error('⚠️ Failed to earn loyalty points on manual payment (payment still succeeded)', {
        orderId: loyaltyOrderId,
        customerId: loyaltyCustomerId,
        venueId,
        error: loyaltyError?.message,
      })
    }
    try {
      if (erroresDeLealtad.length === 0) await cerrarLealtadDeLaVenta(venueId, loyaltyOrderId, { leyoSinCliente: false })
      else await registrarErrorDeLealtad(venueId, loyaltyOrderId, erroresDeLealtad.join(' | '))
    } catch (markerError: any) {
      logger.error('⚠️ Loyalty outcome marker failed on manual payment; reconciler will retry', {
        orderId: loyaltyOrderId,
        venueId,
        error: markerError?.message ?? String(markerError),
      })
    }
  }

  // REFERRAL HOOK: trigger referral qualification if this manual payment closed an order with a pending referral
  if (loyaltyOrderId) {
    try {
      const { onOrderPaid } = await import('@/services/referrals/referralQualification.service')
      await onOrderPaid({ orderId: loyaltyOrderId, venueId })
    } catch (err) {
      console.error('[referral hook] onOrderPaid failed for order', loyaltyOrderId, err)
    }
  }

  return result
}

/**
 * List active staff of a venue that can be attributed as the waiter for a
 * manual payment. Returns a flat, display-ready shape so the frontend can
 * populate a Select without further shaping.
 */
export async function getEligibleWaiters(venueId: string) {
  const rows = await prisma.staffVenue.findMany({
    where: { venueId, active: true },
    select: {
      role: true,
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
    },
    orderBy: { staff: { firstName: 'asc' } },
  })

  return rows.map(r => ({
    id: r.staff.id,
    firstName: r.staff.firstName,
    lastName: r.staff.lastName,
    email: r.staff.email,
    role: r.role,
  }))
}

/**
 * Returns up to `limit` distinct externalSource values used on this venue,
 * ordered by frequency. Powers the combobox autocomplete so admins pick
 * existing entries instead of retyping and risking typos.
 */
export async function getExternalSources(venueId: string, limit = 10): Promise<string[]> {
  const rows = await prisma.payment.groupBy({
    by: ['externalSource'],
    where: {
      venueId,
      externalSource: { not: null },
    },
    _count: { _all: true },
    orderBy: { _count: { externalSource: 'desc' } },
    take: limit,
  })

  return rows.map(r => r.externalSource).filter((s): s is string => Boolean(s))
}
