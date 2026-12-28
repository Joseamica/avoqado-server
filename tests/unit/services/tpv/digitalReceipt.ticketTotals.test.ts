/**
 * IVA por producto, plan 7 (D3; r1 #4, r2 R2-10): el recibo digital de la TPV congela, al crearse, los totales que muestra el
 * comprobante de ESE cobro, armados con el MISMO cobro y la MISMA orden que el resto del snapshot.
 */
import prisma from '@/utils/prismaClient'
import { generateDigitalReceipt } from '@/services/tpv/digitalReceipt.tpv.service'

const prismaMock = prisma as any

const centavos = (n: number) => Math.round(n * 100)

const cobro = (overrides: { amount?: number; tipAmount?: number; order?: Record<string, unknown> } = {}) => ({
  id: 'pay_1',
  orderId: 'o1',
  amount: overrides.amount ?? 115,
  tipAmount: overrides.tipAmount ?? 10,
  type: 'REGULAR',
  method: 'CASH',
  status: 'COMPLETED',
  splitType: 'FULLPAYMENT',
  createdAt: new Date('2026-10-05T18:00:00.000Z'),
  venue: { id: 'v1', name: 'La Ribera', currency: 'MXN' },
  order: {
    id: 'o1',
    orderNumber: 'A-7',
    type: 'DINE_IN',
    source: 'AVOQADO_ANDROID',
    subtotal: 100,
    discountAmount: 0,
    serviceChargeAmount: 15,
    taxAmount: 0,
    contratoDePrecio: 'IVA_INCLUIDO',
    status: 'COMPLETED',
    tipAmount: 10,
    total: 125,
    table: null,
    items: [],
    ...overrides.order,
  },
  processedBy: null,
})

const snapshotCreado = () => prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
  prismaMock.digitalReceipt.create.mockImplementation(async ({ data }: any) => ({ id: 'r1', accessKey: 'k1', ...data }))
  prismaMock.payment.count.mockResolvedValue(1)
  prismaMock.payment.findUnique.mockResolvedValue(cobro())
})

describe('generateDigitalReceipt · ticketTotals', () => {
  it('🔴 hz:86fd7984:D1: congela el nombre de la forma de pago; en efectivo no agrega la llave', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cobro(), method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().payment).toMatchObject({ method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })
    jest.clearAllMocks()
    prismaMock.payment.findUnique.mockResolvedValue(cobro())
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().payment).not.toHaveProperty('tenderLabel')
  })

  it('🔴 hz:4583764e:D3: congela a cuántos meses fue el cobro; uno de contado no lleva la llave', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cobro(), method: 'CREDIT_CARD', processorData: { installments: 3 } })
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().payment).toMatchObject({ method: 'CREDIT_CARD', installments: 3 })
    jest.clearAllMocks()
    prismaMock.payment.findUnique.mockResolvedValue({ ...cobro(), method: 'CREDIT_CARD', processorData: { cardBrand: 'VISA' } })
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().payment).not.toHaveProperty('installments')
  })

  it('D1 fotocopia (Codex plan r2 #3): este generador también congela la copia del ticket del cobro', async () => {
    const copia = {
      lineas: [{ nombre: 'Café', cantidad: 1, unitarioCents: 3000, totalCents: 3000 }],
      subtotalCents: 3000,
      descuentoCents: 300,
    }
    prismaMock.payment.findUnique.mockResolvedValue({ ...cobro(), processorData: { lineasDelTicket: copia } })
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().lineasDelTicket).toEqual(copia)
  })

  it('el snapshot nuevo lleva los totales del cobro: cargo en su renglón y todo cuadra', async () => {
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().ticketTotals).toEqual({
      kind: 'COBRO',
      desglosado: true,
      subtotal: 100,
      serviceCharge: 15,
      addedTax: 0,
      tip: 10,
      total: 125,
    })
  })

  it('🔴 r2 R2-10: los totales salen del MISMO cobro que el snapshot (una sola lectura) y son el mismo dinero', async () => {
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(prismaMock.payment.findUnique).toHaveBeenCalledTimes(1)
    expect(snapshot.payment.amount + snapshot.payment.tipAmount).toBe(snapshot.ticketTotals?.total)
    expect(prismaMock.payment.count.mock.calls[0][0].where).toMatchObject({ orderId: 'o1', status: 'COMPLETED' })
  })

  it('🔴 A7-R6: una venta con descuento congela el subtotal BRUTO y el descuento en pesos (las cifras del papel del cobro)', async () => {
    prismaMock.payment.findUnique.mockResolvedValue(
      cobro({ amount: 90, tipAmount: 0, order: { subtotal: 100, discountAmount: 10, serviceChargeAmount: 0, total: 90 } }),
    )
    await generateDigitalReceipt('pay_1')
    const t = snapshotCreado().ticketTotals
    expect(t).toEqual({ kind: 'COBRO', desglosado: true, subtotal: 100, discount: 10, serviceCharge: 0, addedTax: 0, tip: 0, total: 90 })
    expect(centavos(t.subtotal) - centavos(t.discount) + centavos(t.serviceCharge) + centavos(t.addedTax) + centavos(t.tip)).toBe(
      centavos(t.total),
    )
  })

  it('🔴 una devolución (importe negativo) se congela en magnitudes y como DEVOLUCION, sin IVA ni cargo', async () => {
    prismaMock.payment.findUnique.mockResolvedValue(cobro({ amount: -115, tipAmount: -10 }))
    await generateDigitalReceipt('pay_1')
    expect(snapshotCreado().ticketTotals).toEqual({
      kind: 'DEVOLUCION',
      desglosado: false,
      subtotal: 115,
      serviceCharge: 0,
      addedTax: 0,
      tip: 10,
      total: 125,
    })
  })

  it('control — los campos de siempre del snapshot siguen ahí (contrato aditivo)', async () => {
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(snapshot.payment).toMatchObject({ id: 'pay_1', amount: 115, tipAmount: 10 })
    expect(snapshot.order).toMatchObject({ subtotal: 100, taxAmount: 0, total: 125 })
    expect(snapshot.receiptInfo.taxRate).toBe(0.16)
  })
})

// D41 «C» (tarjeta `hz:nube0000:naec8c3f`): Coca $25 + Agua $20 de cortesía + Café $30, 10 % de cuenta, cobrado $49.50. Mesas guarda
// la Agua en $0 (su regalo en el `discountAmount` del renglón); Mostrador, a precio lleno + descuento. El recibo dice lo mismo.
describe('generateDigitalReceipt · la cortesía en $0 de Mesas (D41 «C»)', () => {
  const renglon = (id: string, nombre: string, total: number, extra: Record<string, unknown> = {}) => ({
    id,
    productName: nombre,
    quantity: 1,
    unitPrice: extra.unitPrice ?? total,
    total,
    discountAmount: 0,
    isCortesia: false,
    weightQuantity: null,
    modifiers: [],
    areaTicketLine: null,
    releasedAreaTicketLineId: null,
    fulfillmentArea: null,
    product: { name: nombre },
    ...extra,
  })
  const coca = renglon('i1', 'Coca', 25)
  const cafe = renglon('i3', 'Café', 30)

  it('Mesas congela $75 · −$25.50 y la Agua a su bruto: los renglones suman el subtotal', async () => {
    const agua = renglon('i2', 'Agua', 0, { unitPrice: 20, discountAmount: 20, isCortesia: true })
    prismaMock.payment.findUnique.mockResolvedValue(
      cobro({
        amount: 49.5,
        tipAmount: 0,
        order: { subtotal: 55, discountAmount: 5.5, serviceChargeAmount: 0, total: 49.5, items: [coca, agua, cafe] },
      }),
    )
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(snapshot.ticketTotals).toEqual({
      kind: 'COBRO',
      desglosado: true,
      subtotal: 75,
      discount: 25.5,
      cortesia: 20,
      serviceCharge: 0,
      addedTax: 0,
      tip: 0,
      total: 49.5,
    })
    expect(snapshot.items.map((i: any) => i.total)).toEqual([25, 20, 30])
    expect(snapshot.items.reduce((s: number, i: any) => s + i.total, 0)).toBe(snapshot.ticketTotals.subtotal)
  })

  it('Codex r1 #7: el recibo de una DEVOLUCIÓN de esa venta deja la Agua como se guardó ($0): no hay desglose que cuadrar', async () => {
    const agua = renglon('i2', 'Agua', 0, { unitPrice: 20, discountAmount: 20, isCortesia: true })
    prismaMock.payment.findUnique.mockResolvedValue({
      ...cobro({
        amount: -10,
        tipAmount: 0,
        order: { subtotal: 55, discountAmount: 5.5, serviceChargeAmount: 0, total: 49.5, items: [coca, agua, cafe] },
      }),
      type: 'REFUND',
    })
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(snapshot.ticketTotals).toMatchObject({ kind: 'DEVOLUCION', desglosado: false, total: 10 })
    expect(snapshot.ticketTotals).not.toHaveProperty('cortesia')
    expect(snapshot.items.map((i: any) => i.total)).toEqual([25, 0, 30])
  })

  it('Codex r2 #2: con copia D1 (un «Monto personalizado» por toda la cuenta) el recibo se guarda como hoy', async () => {
    const agua = renglon('i2', 'Agua', 0, { unitPrice: 20, discountAmount: 20, isCortesia: true })
    const copia = {
      lineas: [{ nombre: 'Pago parcial', cantidad: 1, unitarioCents: 4950, totalCents: 4950 }],
      subtotalCents: 4950,
      descuentoCents: 0,
    }
    prismaMock.payment.findUnique.mockResolvedValue({
      ...cobro({
        amount: 49.5,
        tipAmount: 0,
        order: { subtotal: 55, discountAmount: 5.5, serviceChargeAmount: 0, total: 49.5, items: [coca, agua, cafe] },
      }),
      processorData: { lineasDelTicket: copia },
    })
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(snapshot.ticketTotals).toEqual({
      kind: 'COBRO',
      desglosado: true,
      subtotal: 55,
      discount: 5.5,
      serviceCharge: 0,
      addedTax: 0,
      tip: 0,
      total: 49.5,
    })
    expect(snapshot.items.map((i: any) => i.total)).toEqual([25, 0, 30])
    expect(snapshot.lineasDelTicket).toEqual(copia)
  })

  it('Mostrador (a precio lleno + descuento) sigue igual: $75 · −$25.50 y la Agua en $20', async () => {
    const agua = renglon('i2', 'Agua', 20, { discountAmount: 20, isCortesia: true })
    prismaMock.payment.findUnique.mockResolvedValue(
      cobro({
        amount: 49.5,
        tipAmount: 0,
        order: { subtotal: 75, discountAmount: 25.5, serviceChargeAmount: 0, total: 49.5, items: [coca, agua, cafe] },
      }),
    )
    await generateDigitalReceipt('pay_1')
    const snapshot = snapshotCreado()
    expect(snapshot.ticketTotals).toMatchObject({ desglosado: true, subtotal: 75, discount: 25.5, total: 49.5 })
    expect(snapshot.items.map((i: any) => i.total)).toEqual([25, 20, 30])
  })
})

// hz:eee2741e:D2: un combo de $80 (Café $50 + Pan $50, con $20 de rebaja repartidos) y un Agua suelta de $20.
describe('generateDigitalReceipt · combos', () => {
  const renglon = (id: string, nombre: string, unitPrice: number, total: number, orderPromotionId: string | null = null) => ({
    id,
    productName: nombre,
    quantity: 1,
    unitPrice,
    total,
    discountAmount: unitPrice - total,
    isCortesia: false,
    weightQuantity: null,
    modifiers: [],
    product: { name: nombre },
    orderPromotionId,
  })

  it('🔴 el combo sale con su nombre y su precio, y sus piezas sin precio debajo; los renglones siguen sumando el subtotal', async () => {
    prismaMock.orderPromotion.findMany.mockResolvedValue([{ id: 'op1', snapshotJson: { name: 'Combo Desayuno' } }])
    prismaMock.payment.findUnique.mockResolvedValue(
      cobro({
        amount: 100,
        tipAmount: 0,
        order: {
          subtotal: 100,
          serviceChargeAmount: 0,
          total: 100,
          items: [
            { ...renglon('i1', 'Café', 50, 40.01, 'op1'), modifiers: [{ name: 'Leche de avena', quantity: 1, price: 10 }] },
            renglon('i2', 'Agua', 20, 20),
            { ...renglon('i3', 'Pan', 50, 39.99, 'op1'), isCortesia: true, modifiers: [{ name: 'Mantequilla', quantity: 1, price: 5 }] },
          ],
        },
      }),
    )
    await generateDigitalReceipt('pay_1')
    const { items, ticketTotals } = snapshotCreado()
    expect(items.map((i: any) => [i.productName, i.unitPrice, i.total, i.pieza ?? false])).toEqual([
      ['Combo Desayuno', 80, 80, false],
      ['Café', 0, 0, true],
      ['Pan (Cortesía)', 0, 0, true],
      ['Agua', 20, 20, false],
    ])
    expect(items.reduce((s: number, i: any) => s + centavos(i.total), 0)).toBe(centavos(ticketTotals.subtotal))
    // El extra cobrado viaja con su precio; el de la pieza regalada, en 0: no se cobró.
    expect(items.map((i: any) => i.modifiers.map((m: any) => m.price))).toEqual([[], [10], [0], []])
  })

  it('sin combos no consulta nada y los renglones salen como siempre', async () => {
    prismaMock.payment.findUnique.mockResolvedValue(
      cobro({
        amount: 20,
        tipAmount: 0,
        order: { subtotal: 20, serviceChargeAmount: 0, total: 20, items: [renglon('i2', 'Agua', 20, 20)] },
      }),
    )
    await generateDigitalReceipt('pay_1')
    expect(prismaMock.orderPromotion.findMany).not.toHaveBeenCalled()
    expect(snapshotCreado().items).toHaveLength(1)
    expect(snapshotCreado().items[0]).not.toHaveProperty('pieza')
  })
})
