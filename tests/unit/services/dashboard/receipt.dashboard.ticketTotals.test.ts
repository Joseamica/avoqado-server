/**
 * IVA por producto, plan 7 (D3; r1 #4): el recibo del dashboard congela `ticketTotals` y el correo lo usa. Un recibo viejo
 * (sin totales congelados) de un cobro PARCIAL ya no manda el total de toda la orden.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { generateAndStoreReceipt, sendReceiptByEmail } from '@/services/dashboard/receipt.dashboard.service'

const prismaMock = prisma as any
const envio = () => (emailService.sendReceiptEmail as jest.Mock).mock.calls[0][1]

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(emailService, 'sendReceiptEmail').mockResolvedValue(true)
  prismaMock.digitalReceipt.update.mockResolvedValue({ id: 'r1' })
})

describe('generateAndStoreReceipt · ticketTotals', () => {
  const preparar = (pago: { amount: number; tipAmount: number }, orden: Record<string, unknown>) => {
    prismaMock.payment.count.mockResolvedValue(1)
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'pay_1',
      venueId: 'v1',
      orderId: 'o1',
      ...pago,
      type: 'REGULAR',
      method: 'CASH',
      status: 'COMPLETED',
      createdAt: new Date('2026-10-05T18:00:00.000Z'),
      processedById: null,
    })
    prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Testarudo', currency: 'MXN' })
    prismaMock.order.findUnique.mockResolvedValue({
      id: 'o1',
      orderNumber: 42,
      discountAmount: 0,
      serviceChargeAmount: 0,
      contratoDePrecio: 'DESCONOCIDO',
      status: 'COMPLETED',
      createdAt: new Date('2026-10-05T18:00:00.000Z'),
      ...orden,
    })
    prismaMock.orderItem.findMany.mockResolvedValue([])
    prismaMock.orderItemModifier.findMany.mockResolvedValue([])
    prismaMock.digitalReceipt.create.mockImplementation(async ({ data }: any) => ({ id: 'r1', ...data }))
  }

  it('D1 fotocopia: el snapshot congela la copia del ticket que guardó este cobro; sin copia no hay llave', async () => {
    const copia = {
      lineas: [{ nombre: 'Café', cantidad: 1, unitarioCents: 3000, totalCents: 3000 }],
      subtotalCents: 3000,
      descuentoCents: 300,
    }
    preparar({ amount: 27, tipAmount: 0, processorData: { lineasDelTicket: copia } } as any, { subtotal: 50, taxAmount: 0, total: 50 })
    await generateAndStoreReceipt('pay_1')
    expect(prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot.lineasDelTicket).toEqual(copia)
    jest.clearAllMocks()
    prismaMock.digitalReceipt.update.mockResolvedValue({ id: 'r1' })
    preparar({ amount: 116, tipAmount: 10 }, { subtotal: 100, taxAmount: 16, total: 116 })
    await generateAndStoreReceipt('pay_1')
    expect(prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot).not.toHaveProperty('lineasDelTicket', expect.anything())
  })

  it('🔴 hz:2949dded:D4: un pago que falló no tiene ticket, aunque ya exista uno de antes (diría «Total pagado»)', async () => {
    preparar({ amount: 500, tipAmount: 0 }, { subtotal: 500, taxAmount: 0, total: 500 })
    prismaMock.payment.findUnique.mockResolvedValue({ ...(await prismaMock.payment.findUnique()), status: 'FAILED' })
    prismaMock.digitalReceipt.findFirst.mockResolvedValue({ id: 'viejo', recipientEmail: null })
    await expect(generateAndStoreReceipt('pay_1', 'cliente@example.test')).rejects.toThrow(
      'Este pago no se completó, así que no tiene ticket.',
    )
    expect(prismaMock.digitalReceipt.create).not.toHaveBeenCalled()
    expect(prismaMock.digitalReceipt.update).not.toHaveBeenCalled()
  })

  it('🔴 hz:828283a6:D4: congela el folio de la venta (es texto: antes guardaba siempre 0)', async () => {
    preparar({ amount: 50, tipAmount: 0 }, { orderNumber: 'ORD-0000000000219', subtotal: 50, taxAmount: 0, total: 50 })
    await generateAndStoreReceipt('pay_1')
    expect(prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot.order.number).toBe('ORD-0000000000219')
  })

  it('🔴 hz:86fd7984:D1: congela el nombre de la forma de pago, sin cambiar `method`', async () => {
    preparar({ amount: 50, tipAmount: 0 }, { subtotal: 50, taxAmount: 0, total: 50 })
    const pago = await prismaMock.payment.findUnique()
    prismaMock.payment.findUnique.mockResolvedValue({ ...pago, method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })
    await generateAndStoreReceipt('pay_1')
    expect(prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot.payment).toMatchObject({
      method: 'OTHER',
      tenderLabel: 'Tarjeta de regalo',
    })
  })

  it('🔴 hz:4583764e:D3: congela a cuántos meses fue el cobro; uno de contado no lleva la llave', async () => {
    preparar({ amount: 50, tipAmount: 0 }, { subtotal: 50, taxAmount: 0, total: 50 })
    const pago = { ...(await prismaMock.payment.findUnique()), method: 'CREDIT_CARD' }
    const congelado = () => prismaMock.digitalReceipt.create.mock.calls.at(-1)[0].data.dataSnapshot.payment
    prismaMock.payment.findUnique.mockResolvedValue({ ...pago, processorData: { installments: 3 } })
    await generateAndStoreReceipt('pay_1')
    expect(congelado()).toMatchObject({ method: 'CREDIT_CARD', installments: 3 })
    prismaMock.payment.findUnique.mockResolvedValue({ ...pago, processorData: { cardBrand: 'VISA' } })
    await generateAndStoreReceipt('pay_1')
    expect(congelado()).not.toHaveProperty('installments')
  })

  it('el snapshot nuevo lleva los totales del cobro, del MISMO cobro y la MISMA orden que el resto (r2 R2-10)', async () => {
    preparar({ amount: 116, tipAmount: 10 }, { subtotal: 100, taxAmount: 16, total: 116 })
    await generateAndStoreReceipt('pay_1')
    const snapshot = prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot
    expect(snapshot.ticketTotals).toEqual({
      kind: 'COBRO',
      desglosado: true,
      subtotal: 100,
      serviceCharge: 0,
      addedTax: 16,
      tip: 10,
      total: 126,
    })
    expect(prismaMock.payment.findUnique).toHaveBeenCalledTimes(1)
    expect(snapshot.payment.totalAmount).toBe(snapshot.ticketTotals?.total)
  })

  it('🔴 A7-R6: descuento, cargo e IVA aparte: subtotal BRUTO y descuento en pesos, y la suma da lo cobrado', async () => {
    preparar({ amount: 121, tipAmount: 0 }, { subtotal: 100, discountAmount: 10, serviceChargeAmount: 15, taxAmount: 16, total: 121 })
    await generateAndStoreReceipt('pay_1')
    const snapshot = prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot
    expect(snapshot.ticketTotals).toEqual({
      kind: 'COBRO',
      desglosado: true,
      subtotal: 100,
      discount: 10,
      serviceCharge: 15,
      addedTax: 16,
      tip: 0,
      total: 121,
    })
    expect(snapshot.payment.totalAmount).toBe(snapshot.ticketTotals?.total)
  })
})

describe('sendReceiptByEmail · totales del correo', () => {
  // `payment` es el cobro VIVO que trae el `include` de hoy: corregido después de emitir el recibo. Nunca se usa para los totales.
  const recibo = (dataSnapshot: Record<string, unknown>) =>
    prismaMock.digitalReceipt.findUnique.mockResolvedValue({
      id: 'r1',
      accessKey: 'abcd1234',
      recipientEmail: 'cliente@x.mx',
      dataSnapshot,
      payment: { id: 'pay_1', amount: 999, tipAmount: 77 },
    })

  it('🔴 recibo viejo de un cobro PARCIAL de $50 sobre una orden de $116: el correo dice $50, sin IVA inventado', async () => {
    recibo({
      payment: { amount: 50, tipAmount: 0, method: 'CASH' },
      order: { subtotal: 100, taxAmount: 16, total: 116 },
      venue: { name: 'Testarudo' },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 50, taxAmount: 0, tipAmount: 0, totalAmount: 50, leyendaIva: true, esDevolucion: false })
    expect(envio().discountAmount).toBeUndefined()
  })

  it('🔴 un recibo viejo NO se recalcula con datos de hoy: no consulta el cobro ni la orden, usa lo que el recibo guardó', async () => {
    recibo({
      payment: { amount: 50, tipAmount: 5, method: 'CASH' },
      order: { subtotal: 100, taxAmount: 16, total: 116 },
      venue: { name: 'Testarudo' },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 50, tipAmount: 5, totalAmount: 55 })
    expect(prismaMock.payment.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.payment.count).not.toHaveBeenCalled()
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled()
  })

  // El recibo de la terminal y del POS guarda `orderNumber`; el del panel, `number` (0 en los viejos, que no saben su folio).
  it.each([
    ['de la terminal o el POS', { orderNumber: 'ORD-0000000000219' }, '000219'],
    ['del panel', { number: 'FAST-1798142529478' }, '529478'],
    ['de un folio corto', { orderNumber: 'A-12' }, 'A-12'],
    ['viejo del panel, con 0', { number: 0 }, undefined],
    ['sin folio', {}, undefined],
  ])('🔴 hz:828283a6:D4: el folio del correo es el corto del panel · recibo %s', async (_caso, order, folio) => {
    recibo({ payment: { amount: 50, tipAmount: 0, method: 'CASH' }, order, venue: { name: 'Un negocio' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio().orderNumber).toBe(folio)
  })

  it('🔴 hz:86fd7984:D1: el correo recibe el nombre que congeló el recibo; uno viejo, sin nombre', async () => {
    const pago = { amount: 50, tipAmount: 0, method: 'OTHER' }
    recibo({ payment: { ...pago, tenderLabel: 'Tarjeta de regalo' }, order: { total: 50 }, venue: { name: 'Un negocio' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ paymentMethod: 'OTHER', paymentMethodName: 'Tarjeta de regalo' })
    ;(emailService.sendReceiptEmail as jest.Mock).mockClear()
    recibo({ payment: pago, order: { total: 50 }, venue: { name: 'Un negocio' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio().paymentMethodName).toBeUndefined()
  })

  it('🔴 hz:4583764e:D3: el correo recibe el plazo que congeló el recibo; uno de contado, nada', async () => {
    const pago = { amount: 50, tipAmount: 0, method: 'CREDIT_CARD' }
    recibo({ payment: { ...pago, installments: 3 }, order: { total: 50 }, venue: { name: 'Un negocio' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ paymentMethod: 'CREDIT_CARD', installments: 3 })
    ;(emailService.sendReceiptEmail as jest.Mock).mockClear()
    recibo({ payment: pago, order: { total: 50 }, venue: { name: 'Un negocio' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio().installments).toBeUndefined()
  })

  it('recibo nuevo de una venta con IVA aparte y cargo: los renglones congelados', async () => {
    recibo({
      payment: { amount: 141, tipAmount: 10, method: 'CASH' },
      order: { subtotal: 100, taxAmount: 16, total: 141 },
      venue: { name: 'Testarudo' },
      ticketTotals: { kind: 'COBRO', desglosado: true, subtotal: 100, serviceCharge: 25, addedTax: 16, tip: 10, total: 151 },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({
      subtotal: 100,
      serviceChargeAmount: 25,
      taxAmount: 16,
      tipAmount: 10,
      totalAmount: 151,
      leyendaIva: false,
    })
    expect(envio().discountAmount).toBeUndefined()
  })

  it('🔴 hz:fe3173c2:D2: recibo de un pedido de Uber: el correo manda los cargos de la app congelados', async () => {
    recibo({
      payment: { amount: 199, tipAmount: 0, method: 'CARD' },
      order: { subtotal: 194, taxAmount: 0, total: 199 },
      venue: { name: 'Un negocio' },
      ticketTotals: { kind: 'COBRO', desglosado: true, subtotal: 194, deliveryFee: 5, serviceCharge: 0, addedTax: 0, tip: 0, total: 199 },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 194, deliveryFeeAmount: 5, serviceChargeAmount: 0, totalAmount: 199 })
  })

  it('🔴 A7-R6: recibo nuevo con descuento: el correo manda el subtotal BRUTO y el descuento congelados', async () => {
    recibo({
      payment: { amount: 121, tipAmount: 5, method: 'CASH' },
      order: { subtotal: 100, taxAmount: 16, total: 121 },
      venue: { name: 'Testarudo' },
      ticketTotals: { kind: 'COBRO', desglosado: true, subtotal: 100, discount: 10, serviceCharge: 15, addedTax: 16, tip: 5, total: 126 },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({
      subtotal: 100,
      discountAmount: 10,
      serviceChargeAmount: 15,
      taxAmount: 16,
      tipAmount: 5,
      totalAmount: 126,
      leyendaIva: false,
      esDevolucion: false,
    })
  })

  it('🔴 una devolución: importes en positivo y marcada como devolución', async () => {
    recibo({
      payment: { amount: -116, tipAmount: -10, method: 'CARD' },
      order: { subtotal: 100, taxAmount: 16, total: 116 },
      venue: { name: 'Testarudo' },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 116, taxAmount: 0, tipAmount: 10, totalAmount: 126, esDevolucion: true })
  })

  it('🔴 r2 R2-6: una devolución de SÓLO propina ($0 + −$10) sale como devolución de $10, no como cobro', async () => {
    recibo({
      payment: { amount: 0, tipAmount: -10, method: 'CARD' },
      order: { subtotal: 100, taxAmount: 0, total: 110 },
      venue: { name: 'Testarudo' },
    })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 0, tipAmount: 10, totalAmount: 10, esDevolucion: true })
  })

  it('🔴 un recibo cuyo snapshot no trae el cobro: el correo sale en $0 y deja un aviso en el log (revisión T3 m2)', async () => {
    recibo({ order: { subtotal: 100, taxAmount: 0, total: 100 }, venue: { name: 'Testarudo' } })
    await sendReceiptByEmail('r1', 'cliente@correo.mx')
    expect(envio()).toMatchObject({ subtotal: 0, totalAmount: 0 })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('$0'), expect.objectContaining({ receiptId: 'r1' }))
  })
})

// D41 «C» (tarjeta `hz:nube0000:naec8c3f`): el recibo del cobro en efectivo del POS (este generador) dice lo mismo en Mesas que en
// Mostrador. Coca $25 + Agua $20 de cortesía + Café $30, 10 % de cuenta, cobrado $49.50.
describe('generateAndStoreReceipt · la cortesía en $0 de Mesas (D41 «C»)', () => {
  const renglon = (id: string, nombre: string, total: number, extra: Record<string, unknown> = {}) => ({
    id,
    productName: nombre,
    quantity: 1,
    unitPrice: extra.unitPrice ?? total,
    total,
    discountAmount: 0,
    isCortesia: false,
    weightQuantity: null,
    product: null,
    ...extra,
  })

  it('Mesas congela $75 · −$25.50 y la Agua a su bruto; Mostrador igual', async () => {
    for (const [subtotal, descuento, agua] of [
      [55, 5.5, renglon('i2', 'Agua', 0, { unitPrice: 20, discountAmount: 20, isCortesia: true })],
      [75, 25.5, renglon('i2', 'Agua', 20, { discountAmount: 20, isCortesia: true })],
    ] as const) {
      jest.clearAllMocks()
      prismaMock.payment.count.mockResolvedValue(1)
      prismaMock.payment.findUnique.mockResolvedValue({
        id: 'pay_1',
        venueId: 'v1',
        orderId: 'o1',
        amount: 49.5,
        tipAmount: 0,
        type: 'REGULAR',
        method: 'CASH',
        status: 'COMPLETED',
        createdAt: new Date('2026-11-17T18:00:00.000Z'),
        processedById: null,
      })
      prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
      prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Testarudo', currency: 'MXN' })
      prismaMock.order.findUnique.mockResolvedValue({
        id: 'o1',
        orderNumber: 42,
        subtotal,
        discountAmount: descuento,
        serviceChargeAmount: 0,
        taxAmount: 0,
        total: 49.5,
        contratoDePrecio: 'IVA_INCLUIDO',
        status: 'COMPLETED',
        createdAt: new Date('2026-11-17T18:00:00.000Z'),
      })
      prismaMock.orderItem.findMany.mockResolvedValue([renglon('i1', 'Coca', 25), agua, renglon('i3', 'Café', 30)])
      prismaMock.orderItemModifier.findMany.mockResolvedValue([])
      prismaMock.digitalReceipt.create.mockImplementation(async ({ data }: any) => ({ id: 'r1', ...data }))
      await generateAndStoreReceipt('pay_1')
      const snapshot = prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot
      expect(snapshot.ticketTotals).toEqual({
        kind: 'COBRO',
        desglosado: true,
        subtotal: 75,
        discount: 25.5,
        ...(subtotal === 55 ? { cortesia: 20 } : {}),
        serviceCharge: 0,
        addedTax: 0,
        tip: 0,
        total: 49.5,
      })
      expect(snapshot.order.items.map((i: any) => i.totalPrice)).toEqual([25, 20, 30])
    }
  })
})

describe('generateAndStoreReceipt · combos (hz:eee2741e:D2)', () => {
  it('🔴 dos combos iguales son dos renglones con su precio, cada uno con sus piezas sin precio', async () => {
    jest.clearAllMocks()
    prismaMock.payment.count.mockResolvedValue(1)
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'pay_1',
      venueId: 'v1',
      orderId: 'o1',
      amount: 160,
      tipAmount: 0,
      type: 'REGULAR',
      method: 'CASH',
      status: 'COMPLETED',
      createdAt: new Date('2026-12-16T18:00:00.000Z'),
      processedById: null,
    })
    prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Negocio', currency: 'MXN' })
    prismaMock.order.findUnique.mockResolvedValue({
      id: 'o1',
      orderNumber: 42,
      subtotal: 160,
      discountAmount: 0,
      serviceChargeAmount: 0,
      taxAmount: 0,
      total: 160,
      contratoDePrecio: 'IVA_INCLUIDO',
      status: 'COMPLETED',
      createdAt: new Date('2026-12-16T18:00:00.000Z'),
    })
    const pieza = (id: string, productName: string, orderPromotionId: string) => ({
      id,
      productName,
      quantity: 1,
      unitPrice: 50,
      total: 40,
      discountAmount: 10,
      isCortesia: false,
      weightQuantity: null,
      product: null,
      orderPromotionId,
    })
    prismaMock.orderItem.findMany.mockResolvedValue([
      pieza('i1', 'Café', 'op1'),
      pieza('i2', 'Pan', 'op1'),
      pieza('i3', 'Café', 'op2'),
      { ...pieza('i4', 'Pan', 'op2'), isCortesia: true },
    ])
    prismaMock.orderItemModifier.findMany.mockResolvedValue([
      { orderItemId: 'i1', name: 'Leche de avena', price: 10, quantity: 1 },
      { orderItemId: 'i4', name: 'Mantequilla', price: 5, quantity: 1 },
    ])
    prismaMock.orderPromotion.findMany.mockResolvedValue([
      { id: 'op1', snapshotJson: { name: 'Combo Desayuno' } },
      { id: 'op2', snapshotJson: {} },
    ])
    prismaMock.digitalReceipt.create.mockImplementation(async ({ data }: any) => ({ id: 'r1', ...data }))
    await generateAndStoreReceipt('pay_1')
    const { items } = prismaMock.digitalReceipt.create.mock.calls[0][0].data.dataSnapshot.order
    expect(items.map((i: any) => [i.name, i.price, i.totalPrice, i.pieza ?? false])).toEqual([
      ['Combo Desayuno', 80, 80, false],
      ['Café', 0, 0, true],
      ['Pan', 0, 0, true],
      ['Combo', 80, 80, false],
      ['Café', 0, 0, true],
      ['Pan (Cortesía)', 0, 0, true],
    ])
    // El extra cobrado viaja con su precio; el de la pieza regalada, en 0: no se cobró.
    expect(items.map((i: any) => i.modifiers.map((m: any) => m.price))).toEqual([[], [10], [], [], [], [0]])
  })
})
