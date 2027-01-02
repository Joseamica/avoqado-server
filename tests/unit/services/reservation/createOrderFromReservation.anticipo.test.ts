/**
 * hz:fa9494ad:D14 · La clienta pagó un anticipo en línea al reservar. Al marcar su llegada, la cuenta nace con ese dinero aplicado como
 * un pago «Pagado en línea», y la caja cobra sólo lo que falta. Antes la cuenta nacía por el total y la cajera volvía a cobrar el anticipo.
 *
 * Aquí, la forma exacta de lo que se escribe (con dobles). El recorrido contra la base real vive en
 * `tests/integration/reservations/check-in-anticipo-en-linea.integration.test.ts`.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({ __esModule: true, settleStandalonePaymentInTx: jest.fn() }))
jest.mock('@/services/tpv/paymentEffects.service', () => ({ __esModule: true, enqueuePaymentCommissionInTx: jest.fn() }))
jest.mock('@/services/reservation/reservationPrepaymentTender', () => ({
  __esModule: true,
  resolveReservationPrepaymentTenderInTx: jest.fn(),
}))

import { Prisma } from '@prisma/client'
import { abrirCuentaDeLaLlegadaEnTx, createOrderFromReservation } from '@/services/reservation/createOrderFromReservation'
import { resolveReservationPrepaymentTenderInTx } from '@/services/reservation/reservationPrepaymentTender'
import { settleStandalonePaymentInTx } from '@/services/tpv/payment.tpv.service'
import { enqueuePaymentCommissionInTx } from '@/services/tpv/paymentEffects.service'
import { prismaMock } from '@tests/__helpers__/setup'

const VENUE = 'venue-1'
const PAGADO_EL = new Date('2026-12-01T18:00:00.000Z')
const MEDIO = {
  tenderTypeId: 'tt-linea',
  tenderRevision: 1,
  method: 'OTHER',
  tenderLabel: 'Pagado en línea',
  tenderCountsAsCash: false,
  tenderCaptureTip: false,
  tenderSatFormaPago: null,
  tenderCommissionPercent: null,
  fundsFlow: 'EXTERNAL_RECORDED',
}

function reserva(over: Record<string, unknown> = {}) {
  return {
    id: 'reservation-1',
    status: 'CHECKED_IN',
    changedToReservationId: null,
    productId: 'product-1',
    productIds: [],
    partySize: 1,
    tableId: null,
    customerId: null,
    guestName: 'Ana',
    guestPhone: null,
    guestEmail: null,
    specialRequests: null,
    assignedStaffId: 'staff-coach',
    modifiers: [],
    depositAmount: new Prisma.Decimal(80),
    depositStatus: 'PAID',
    depositProcessorRef: 'pi_123',
    depositPaidAt: PAGADO_EL,
    refundStatus: null,
    ...over,
  }
}
const abrir = () =>
  abrirCuentaDeLaLlegadaEnTx(prismaMock, { reservationId: 'reservation-1', venueId: VENUE, createdByStaffId: 'staff-recepcion' })
const pagoEscrito = () => (prismaMock.payment.create as jest.Mock).mock.calls[0]?.[0]?.data

describe('la cuenta de la llegada nace con el anticipo pagado en línea', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    prismaMock.order.findFirst.mockResolvedValue(null)
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
    // hz:0e9fdf20:D8: sin historial de precios, rige el de hoy.
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([]) // hz:2eb4740a:D15: ningún descuento que se ponga solo
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'product-1', name: 'Yoga', sku: 'YOGA-1', price: new Prisma.Decimal(200), taxRate: new Prisma.Decimal(0), category: null },
    ] as any)
    prismaMock.order.create.mockResolvedValue({ id: 'order-1' } as any)
    prismaMock.orderItem.create.mockResolvedValue({ id: 'item-1' } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-linea' } as any)
    ;(resolveReservationPrepaymentTenderInTx as jest.Mock).mockResolvedValue(MEDIO)
    prismaMock.reservation.findFirst.mockResolvedValue(reserva() as any)
  })

  it('🔴 anticipo de $80 en una clase de $200: un pago «Pagado en línea» de $80 y la cuenta se cierra con el cierre común', async () => {
    await expect(abrir()).resolves.toEqual({ orderId: 'order-1', created: true })

    const pago = pagoEscrito()
    expect(pago).toEqual(
      expect.objectContaining({
        venueId: VENUE,
        orderId: 'order-1',
        method: 'OTHER',
        source: 'OTHER',
        status: 'COMPLETED',
        type: 'REGULAR',
        fundsFlow: 'EXTERNAL_RECORDED',
        tenderTypeId: 'tt-linea',
        tenderRevision: 1,
        tenderLabel: 'Pagado en línea',
        tenderCountsAsCash: false,
        tenderSatFormaPago: null,
        // No es dinero de la caja ni lo liquida Avoqado: sin turno, sin comercio, sin comisión de procesador.
        shiftId: null,
        merchantAccountId: null,
        processedById: null,
        // Una llegada, un anticipo: la base rechaza un segundo con la misma llave.
        idempotencyKey: 'resdep:order-1',
        processorData: { reservationId: 'reservation-1', depositProcessorRef: 'pi_123', depositPaidAt: PAGADO_EL.toISOString() },
      }),
    )
    expect(Number(pago.amount)).toBe(80)
    expect(Number(pago.tipAmount)).toBe(0)
    expect(Number(pago.netAmount)).toBe(80)
    expect(Number(pago.feeAmount)).toBe(0)
    // `processorId` queda libre: es de los cobros que SÍ procesó Avoqado (dedupe de avisos).
    expect(pago).not.toHaveProperty('processorId')

    expect(prismaMock.paymentAllocation.create).toHaveBeenCalledWith({
      data: { paymentId: 'pay-linea', orderId: 'order-1', amount: pago.amount },
    })
    // El saldo, el estado de cobro y los efectos de saldar los escribe EL cierre de siempre, no una cuenta hecha a mano aquí.
    expect(settleStandalonePaymentInTx).toHaveBeenCalledWith(
      prismaMock,
      VENUE,
      'order-1',
      { id: 'pay-linea', amount: pago.amount, tipAmount: pago.tipAmount, shiftId: null },
      'staff-recepcion',
    )
    expect(enqueuePaymentCommissionInTx).toHaveBeenCalledWith(prismaMock, 'pay-linea', undefined, { seRepite: true })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        venueId: VENUE,
        action: 'RESERVATION_DEPOSIT_APPLIED',
        entity: 'Order',
        entityId: 'order-1',
        staffId: 'staff-recepcion',
        data: expect.objectContaining({ reservationId: 'reservation-1', paymentId: 'pay-linea', applied: '80.00', deposit: '80.00' }),
      }),
    })
  })

  it('el que pidió el personal deja dicho cuándo lo pidió: con eso el rechazo del reembolso manda a «Devolver anticipo» (hz:0e9fdf20:D1)', async () => {
    const pedidoEl = new Date('2026-11-30T18:00:00.000Z')
    prismaMock.reservation.findFirst.mockResolvedValue(reserva({ depositRequestedAt: pedidoEl }) as any)
    await abrir()
    expect(pagoEscrito().processorData).toEqual({
      reservationId: 'reservation-1',
      depositProcessorRef: 'pi_123',
      depositPaidAt: PAGADO_EL.toISOString(),
      depositRequestedAt: pedidoEl.toISOString(),
    })
  })

  it('🔴 un anticipo mayor que la cuenta se aplica hasta el total (nunca un pago mayor que lo que se debe) y el rastro dice cuánto sobró', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(reserva({ depositAmount: new Prisma.Decimal(300) }) as any)
    await abrir()
    expect(Number(pagoEscrito().amount)).toBe(200)
    expect((prismaMock.activityLog.create as jest.Mock).mock.calls.at(-1)[0].data.data).toEqual(
      expect.objectContaining({ applied: '200.00', deposit: '300.00', notApplied: '100.00' }),
    )
  })

  it.each([
    ['sigue pendiente de pago', { depositStatus: 'PENDING' }],
    ['es sólo un apartado en la tarjeta', { depositStatus: 'CARD_HOLD' }],
    ['ya se devolvió', { depositStatus: 'REFUNDED' }],
    ['se perdió por no llegar', { depositStatus: 'FORFEITED' }],
    ['venció', { depositStatus: 'EXPIRED' }],
    ['está en disputa', { depositStatus: 'DISPUTED' }],
    ['tiene una devolución pedida', { refundStatus: 'PENDING' }],
    ['tiene una devolución hecha', { refundStatus: 'SUCCEEDED' }],
    ['tiene una devolución que falló', { refundStatus: 'FAILED' }],
    ['es de $0', { depositAmount: new Prisma.Decimal(0) }],
    ['no existe', { depositAmount: null, depositStatus: null }],
  ])('un anticipo que %s no se aplica: la cuenta nace como siempre', async (_caso, over) => {
    prismaMock.reservation.findFirst.mockResolvedValue(reserva(over) as any)
    await expect(abrir()).resolves.toEqual({ orderId: 'order-1', created: true })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(settleStandalonePaymentInTx).not.toHaveBeenCalled()
    expect(resolveReservationPrepaymentTenderInTx).not.toHaveBeenCalled()
  })

  it('una cuenta que ya nace en $0 (todo pagado con paquete) no recibe un pago de $0', async () => {
    prismaMock.creditTransaction.findMany.mockResolvedValue([
      { type: 'REDEEM', quantity: -1, creditItemBalance: { productId: 'product-1' } },
    ] as any)
    await abrir()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('🔴 si el medio «Pagado en línea» no está listo, la cuenta NO nace (abrirla sin el anticipo es el cobro doble)', async () => {
    ;(resolveReservationPrepaymentTenderInTx as jest.Mock).mockRejectedValue(new Error('El medio de pago «Pagado en línea» no está listo'))
    await expect(abrir()).rejects.toThrow(/no está listo/)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('🔴 quien abre la cuenta sin la transacción con reintento no puede dejar fuera un anticipo: truena antes de crear nada', async () => {
    await expect(createOrderFromReservation(prismaMock, { reservationId: 'reservation-1', venueId: VENUE })).rejects.toThrow(/anticipo/i)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  // Codex c1 #1: el deshacer de la llegada toma el MISMO candado. Leída sin él, la reserva podía estar ya «Confirmada» (deshecha) y la
  // cuenta nacía con su anticipo vivo de todos modos.
  it('🔴 toma el candado de la fila de la reserva ANTES de leer sus cuentas y la reserva', async () => {
    await abrir()

    const llamadas = (prismaMock.$queryRaw as jest.Mock).mock.calls as [string[], ...unknown[]][]
    const i = llamadas.findIndex(([trozos]) => /FROM "Reservation" WHERE id = \? AND "venueId" = \? FOR UPDATE/.test(trozos.join('?')))
    expect(i).toBeGreaterThanOrEqual(0)
    expect(llamadas[i].slice(1)).toEqual(['reservation-1', VENUE])
    const candado = (prismaMock.$queryRaw as jest.Mock).mock.invocationCallOrder[i]
    expect(candado).toBeLessThan((prismaMock.order.findFirst as jest.Mock).mock.invocationCallOrder[0])
    expect(candado).toBeLessThan((prismaMock.reservation.findFirst as jest.Mock).mock.invocationCallOrder[0])
  })

  // Llegada → deshacer → llegada: la cuenta del primero quedó anulada (con su anticipo devuelto). La nueva llegada no la reabre: abre
  // otra con su anticipo y su propia llave.
  it('🔴 una llegada nueva tras deshacer la anterior: no reabre la cuenta anulada, abre otra con su anticipo y su llave', async () => {
    ;(prismaMock.order.findFirst as jest.Mock).mockImplementation(async ({ where }: any) => (where.status ? null : { id: 'order-anulada' }))
    prismaMock.order.create.mockResolvedValue({ id: 'order-2' } as any)

    await expect(abrir()).resolves.toEqual({ orderId: 'order-2', created: true })
    expect(pagoEscrito()).toEqual(expect.objectContaining({ orderId: 'order-2', idempotencyKey: 'resdep:order-2' }))
    expect(Number(pagoEscrito().amount)).toBe(80)
  })

  it('regresión: la cuenta que ya existe se devuelve tal cual, sin otro anticipo', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ id: 'order-existente' } as any)
    await expect(abrir()).resolves.toEqual({ orderId: 'order-existente', created: false })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
})
