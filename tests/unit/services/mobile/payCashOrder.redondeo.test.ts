/**
 * Redondeo de efectivo (Task 3): el POS decide `r` (centavos con signo) y el SERVIDOR sólo comprueba su forma y lo guarda aparte.
 * La venta (`Payment.amount`, `Order.total`) queda EXACTA; el cajón recibe venta + propina + `r`; la respuesta dice el retenido con `r`.
 *
 * Mismos dobles que `payCashOrder.cashDrawer.test.ts` (fake store sobre prismaMock).
 */
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashSaleToDrawer: jest.fn().mockResolvedValue('POSTED'),
  cashSaleDrawerLocalId: (paymentId: string) => `pay:${paymentId}`,
}))

import { Decimal } from '@prisma/client/runtime/library'

import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

function tienda(total: number, opciones: { pagado?: number; thirdPartyCashDue?: number | null } = {}) {
  const row = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    venueId: 'venue-1',
    paymentStatus: 'PENDING' as string,
    status: 'CONFIRMED',
    subtotal: new Decimal(total),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    contratoDePrecio: 'IVA_INCLUIDO',
    total: new Decimal(total),
    paidAmount: new Decimal(opciones.pagado ?? 0),
    remainingBalance: new Decimal(total - (opciones.pagado ?? 0)),
    thirdPartyCashDue: opciones.thirdPartyCashDue == null ? null : new Decimal(opciones.thirdPartyCashDue),
    cashTipDue: opciones.thirdPartyCashDue == null ? null : new Decimal(0),
    version: 1,
    areaTicketCode: null,
  }
  const creados: any[] = []
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.order.findUnique.mockImplementation(async () => ({ ...row }))
  prismaMock.order.updateMany.mockImplementation(async ({ data }: any) => {
    row.paymentStatus = data.paymentStatus ?? row.paymentStatus
    row.version += 1
    return { count: 1 }
  })
  prismaMock.payment.findMany.mockResolvedValue(
    opciones.pagado ? [{ amount: new Decimal(opciones.pagado), tipAmount: new Decimal(0), type: 'REGULAR' }] : [],
  )
  prismaMock.payment.create.mockImplementation(async ({ data }: any) => {
    const creado = { id: `payment-${creados.length + 1}`, ...data, receipts: [] }
    creados.push(creado)
    return creado
  })
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', firstName: 'Ana', lastName: 'Cajera' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue({ id: 'caja-abierta' })
  return { row, creados }
}

const pagar = (input: Record<string, unknown>) =>
  payCashOrder('venue-1', 'order-1', { tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-1', ...input } as any)

const alCajon = () => (postCashSaleToDrawer as jest.Mock).mock.calls[0]?.[0]

describe('payCashOrder · redondeo de efectivo', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(postCashSaleToDrawer as jest.Mock).mockResolvedValue('POSTED')
  })

  it('$39.92 con r=+8 «hacia arriba»: venta exacta, ajuste aparte, retenido $40.00 y el cajón recibe el ajuste', async () => {
    const { creados } = tienda(39.92)
    const r = await pagar({ amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })

    expect(creados).toHaveLength(1)
    expect(Number(creados[0].amount)).toBe(39.92)
    expect(Number(creados[0].cashRoundingAmount)).toBe(0.08)
    expect(r).toMatchObject({ amount: 3992, tipAmount: 0, cashRoundingCents: 8, cashRetainedCents: 4000, orderPaymentStatus: 'PAID' })
    expect(r.orderTotalCents).toBe(3992)
    expect(alCajon()).toMatchObject({ amount: 39.92, tipAmount: 0 })
    expect(Number(alCajon().cashRoundingAmount)).toBe(0.08)
  })

  it.each([
    ['un r que no es del modo (−42 con «hacia arriba»)', { cashRoundingCents: -42, cashRoundingMode: 'UP' }],
    ['un r con el modo apagado', { cashRoundingCents: 8, cashRoundingMode: 'OFF' }],
    ['un r sin modo', { cashRoundingCents: 8 }],
    ['un r con un método que no es efectivo', { cashRoundingCents: 8, cashRoundingMode: 'UP', method: 'CREDIT_CARD' }],
    [
      'un r con un tipo de pago propio',
      { cashRoundingCents: 8, cashRoundingMode: 'UP', tenderTypeId: 'cmtender0000000000000000', tenderRevision: 1 },
    ],
  ])('400 con %s y nada se escribe', async (_caso, extra) => {
    const { creados } = tienda(39.92)
    await expect(pagar({ amount: 3992, ...extra })).rejects.toMatchObject({ statusCode: 400 })
    expect(creados).toHaveLength(0)
  })

  it('400 en una cuenta de plataforma por cobrar, también con lo de terceros en $0.00 (mismo predicado del reparto)', async () => {
    const { creados } = tienda(195.3, { thirdPartyCashDue: 0 })
    await expect(pagar({ amount: 19530, cashRoundingCents: 20, cashRoundingMode: 'UP' })).rejects.toMatchObject({ statusCode: 400 })
    expect(creados).toHaveLength(0)
  })

  it('un abono de $39.92 de una cuenta de $100 va con r=0 y se acepta (saldo $60.08)', async () => {
    tienda(100)
    const r = await pagar({ amount: 3992, cashRoundingCents: 0, cashRoundingMode: 'UP' })
    expect(r).toMatchObject({ cashRoundingCents: 0, cashRetainedCents: 3992, remainingBalanceCents: 6008, orderPaymentStatus: 'PARTIAL' })
  })

  it('quedan $0.02 «hacia abajo»: r=−2 es 400 (nunca a $0); con r=0 se cobra exacto', async () => {
    tienda(0.02)
    await expect(pagar({ amount: 2, cashRoundingCents: -2, cashRoundingMode: 'DOWN' })).rejects.toMatchObject({ statusCode: 400 })
    const r = await pagar({ amount: 2, cashRoundingCents: 0, cashRoundingMode: 'DOWN', idempotencyKey: 'llave-2' })
    expect(r).toMatchObject({ orderPaymentStatus: 'PAID', cashRetainedCents: 2, cashRoundingCents: 0 })
    expect(Number(alCajon().cashRoundingAmount)).toBe(0)
  })

  it('venta $0.10 + propina $5.29 «hacia abajo» (r=−39): venta y propina exactas, retenido $5.00', async () => {
    const { creados } = tienda(0.1)
    const r = await pagar({ amount: 10, tip: 529, cashRoundingCents: -39, cashRoundingMode: 'DOWN' })
    expect(Number(creados[0].amount)).toBe(0.1)
    expect(Number(creados[0].tipAmount)).toBe(5.29)
    expect(Number(creados[0].cashRoundingAmount)).toBe(-0.39)
    expect(r).toMatchObject({ amount: 10, tipAmount: 529, cashRoundingCents: -39, cashRetainedCents: 500 })
  })

  it('la misma llave otra vez devuelve el cobro existente con su ajuste (8 y 4000), sin crear otro', async () => {
    const { creados } = tienda(39.92)
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-viejo',
      orderId: 'order-1',
      status: 'COMPLETED',
      type: 'REGULAR',
      method: 'CASH',
      amount: new Decimal(39.92),
      tipAmount: new Decimal(0),
      cashRoundingAmount: new Decimal(0.08),
      thirdPartyCashAmount: null,
      posRawData: null,
      receipts: [],
    })
    const r = await pagar({ amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(creados).toHaveLength(0)
    expect(r).toMatchObject({ paymentId: 'payment-viejo', cashRoundingCents: 8, cashRetainedCents: 4000, changeCents: 0 })
  })

  it('recorte por sobrepago (otro aparato abonó): se registra el saldo y el cajón recibe lo retenido + r', async () => {
    const { creados } = tienda(39.92, { pagado: 19.92 })
    const r = await pagar({ amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(Number(creados[0].amount)).toBe(20)
    expect(Number(creados[0].cashRoundingAmount)).toBe(0.08)
    expect(r).toMatchObject({ amount: 2000, cashRoundingCents: 8, cashRetainedCents: 2008, changeCents: 1992 })
  })

  it('recorte con r negativo que dejaría el cajón bajo cero: se topa en 0 y se guarda el r efectivo (−retenido)', async () => {
    const { creados } = tienda(39.92, { pagado: 39.72 })
    const r = await pagar({ amount: 3992, cashRoundingCents: -42, cashRoundingMode: 'DOWN' })
    expect(Number(creados[0].amount)).toBe(0.2)
    expect(Number(creados[0].cashRoundingAmount)).toBe(-0.2)
    expect(r).toMatchObject({ amount: 20, cashRoundingCents: -20, cashRetainedCents: 0 })
    expect(Number(alCajon().cashRoundingAmount)).toBe(-0.2)
  })

  it('app vieja (sin los campos): como hoy, r=0', async () => {
    const { creados } = tienda(39.92)
    const r = await pagar({ amount: 3992 })
    expect(Number(creados[0].cashRoundingAmount ?? 0)).toBe(0)
    expect(r).toMatchObject({ cashRoundingCents: 0, cashRetainedCents: 3992 })
  })
})
