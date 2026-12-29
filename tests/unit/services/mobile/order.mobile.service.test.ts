// El guard de ventas por sucursal (venueSalesGuard) NO es el objeto de esta suite:
// se prueba en tests/unit/services/venueSalesGuard.test.ts. Sin este mock, cada
// servicio de venta consulta venue.salesEnabled contra un prismaMock que no lo define.
// FT-GRAVES S-EF: payCashOrder encola la comisión del cobro en su transacción, igual que la terminal. No es objeto de esta
// suite (su prueba es tests/integration/commission/efectivoPosMovil.integration.test.ts).
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'
import { cancelOrder, createOrderWithItems, payCashOrder } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
import { contestarFilasDeDescuentos, usosSumados } from '../../../__helpers__/usoDelDescuento'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: jest.fn(() => null),
  },
}))

jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))

// Fase 2 (posting durable): payCashOrder crea el posting EN la tx del cobro y
// lo aplica post-commit. Defaults: posting creado + aplicado sin faltantes.
const mockCreateSalePosting = jest.fn()
const mockApplySalePosting = jest.fn()
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  __esModule: true,
  createSalePostingInTx: (...args: unknown[]) => mockCreateSalePosting(...args),
  applySalePosting: (...args: unknown[]) => mockApplySalePosting(...args),
}))
jest.mock('@/services/dashboard/autoReorder.service', () => ({
  __esModule: true,
  runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined),
}))

describe('order.mobile.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    // payCashOrder sums prior COMPLETED payments (split-the-bill); default: none.
    prismaMock.payment.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue([])
    mockCreateSalePosting.mockResolvedValue({ id: 'posting-1', status: 'PENDING' })
    mockApplySalePosting.mockResolvedValue({ postingId: 'posting-1', applied: true, issues: [] })
  })

  it('persists discountAmount and computes total as subtotal - discount + tip when creating an order', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({
      id: 'staff-1',
      venueId: 'venue-1',
    })
    // validateStaffVenue (added in src/utils/staff-venue.util.ts) requires this mock
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: 'staff-1',
      venueId: 'venue-1',
      active: true,
    })
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'prod-1',
        name: 'Hamburguesa',
        price: new Decimal(100),
        sku: 'BURG-1',
        category: { name: 'Comida' },
      },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(125),
      discountAmount: new Decimal(10),
      taxAmount: new Decimal(0),
      total: new Decimal(120),
      createdAt: new Date('2026-04-18T10:00:00.000Z'),
      items: [
        {
          id: 'oi-1',
          productId: 'prod-1',
          productName: 'Hamburguesa',
          quantity: 1,
          unitPrice: new Decimal(100),
          total: new Decimal(100),
          product: { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100) },
          modifiers: [],
        },
        {
          id: 'oi-2',
          productId: null,
          productName: 'Otro importe',
          quantity: 1,
          unitPrice: new Decimal(25),
          total: new Decimal(25),
          product: null,
          modifiers: [],
        },
      ],
    })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'prod-1', quantity: 1 },
        { name: 'Otro importe', quantity: 1, unitPrice: 2500 },
      ],
      discount: 1000,
      tip: 500,
      source: 'AVOQADO_ANDROID',
    })

    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: new Decimal(125),
          discountAmount: new Decimal(10),
          tipAmount: new Decimal(5),
          total: new Decimal(120),
          remainingBalance: new Decimal(120),
          contratoDePrecio: 'IVA_INCLUIDO',
        }),
      }),
    )
    expect(result.discountAmount).toBe(10)
    expect(result.total).toBe(120)
  })

  // ── Walk-in class flow: link the sale to its reservation ──

  function mockBaseOrderCreate() {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-class', name: 'Yoga', price: new Decimal(300), sku: 'YOGA-1', category: { name: 'Clases' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(300),
      discountAmount: new Decimal(0),
      taxAmount: new Decimal(0),
      total: new Decimal(300),
      createdAt: new Date('2026-05-28T10:00:00.000Z'),
      items: [],
    })
  }

  it('links the order to the reservation when reservationId belongs to the venue', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'res-1' })

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-class', quantity: 1 }],
      source: 'AVOQADO_ANDROID',
      reservationId: 'res-1',
    })

    expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'res-1', venueId: 'venue-1' } }))
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reservationId: 'res-1' }) }),
    )
  })

  // hz:fa9494ad:D14: la cuenta de una reserva con anticipo pagado en línea la abre SÓLO su llegada (ahí entra «Pagado en línea»).
  // Si esta entrada la creara antes, «Llegó» devolvería esa cuenta con el total completo: el cobro doble.
  it('🔴 rechaza ligar la venta a una reserva con anticipo pagado en línea, sin crear la cuenta', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue({
      id: 'res-1',
      depositStatus: 'PAID',
      depositAmount: new Decimal(80),
      refundStatus: null,
    })

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-class', quantity: 1 }],
        source: 'AVOQADO_ANDROID',
        reservationId: 'res-1',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN',
      message: 'Esta reservación ya trae un pago en línea. Marca su llegada («Llegó») y cobra su cuenta: ahí ya viene descontado.',
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  // hz:62375354:D2 (Codex r4 #4): si releer la cuenta de la cita falla, el «no» del anticipo vale igual. Un 500 aquí la caja lo toma por
  // falta de red y da por cobrado el efectivo.
  it('🔴 con el anticipo pagado, si no se puede leer la cuenta de la cita, rechaza por el anticipo (409, no 500)', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue({
      id: 'res-1',
      depositStatus: 'PAID',
      depositAmount: new Decimal(80),
      refundStatus: null,
    })
    prismaMock.order.findFirst.mockRejectedValueOnce(new Error('se cerró la conexión'))

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-class', quantity: 1 }],
        source: 'AVOQADO_ANDROID',
        reservationId: 'res-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  // hz:e1c9f36f:D3 (Codex r1 #1): la cuenta de la llegada ya se juntó con otra (queda CANCELLED con `mergedIntoOrderId`, y el índice de
  // «una cuenta viva por reserva» ya no la ve). Ligarle otra venta con su servicio sería cobrarlo dos veces.
  it('🔴 rechaza ligar la venta a una cita cuya cuenta ya se juntó con otra, sin crear la cuenta', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'res-1', depositStatus: null, depositAmount: null, refundStatus: null })
    // `clearAllMocks` no borra implementaciones: se restaura al final para no ligar «unida» a las pruebas que siguen.
    const original = prismaMock.order.findFirst.getMockImplementation()
    prismaMock.order.findFirst.mockImplementation(((args: any) => {
      if (args?.where?.reservationId === 'res-1' && args?.where?.mergedIntoOrderId)
        return Promise.resolve({ mergedIntoOrderId: 'ord-bebida' })
      if (args?.where?.id === 'ord-bebida')
        return Promise.resolve({
          id: 'ord-bebida',
          orderNumber: 'ORD-7',
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          mergedIntoOrderId: null,
        })
      return Promise.resolve(null)
    }) as any)

    try {
      await expect(
        createOrderWithItems('venue-1', {
          descuentoConPermisoPropio: true,
          staffId: 'staff-1',
          items: [{ productId: 'prod-class', quantity: 1 }],
          source: 'AVOQADO_ANDROID',
          reservationId: 'res-1',
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_MERGED', message: expect.stringContaining('ORD-7') })
    } finally {
      prismaMock.order.findFirst.mockImplementation(original as any)
    }
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  // Codex c2 #1: el aviso del pago confirma el anticipo ENTRE la lectura de afuera (PENDIENTE) y la escritura. Dentro de la transacción,
  // bajo el candado de la fila de la reserva (el de la llegada y el del pago del depósito), se vuelve a leer: la cuenta no nace.
  it('🔴 un anticipo que se paga entre la lectura y la escritura se vuelve a leer bajo el candado de la reserva: no nace la cuenta', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst
      .mockResolvedValueOnce({ changedToReservationId: null }) // ¿es la de hoy?
      .mockResolvedValueOnce({ id: 'res-1', depositStatus: 'PENDING', depositAmount: new Decimal(80), refundStatus: null })
      .mockResolvedValueOnce({ id: 'res-1', depositStatus: 'PAID', depositAmount: new Decimal(80), refundStatus: null })
    const original = prismaMock.$queryRaw.getMockImplementation()
    const candados: string[] = []
    prismaMock.$queryRaw.mockImplementation((sql: any, ...resto: any[]) => {
      const texto = Array.isArray(sql) ? sql.join('?') : ''
      if (!texto.includes('"Reservation"')) return original?.(sql, ...resto)
      candados.push(texto)
      return Promise.resolve([{ changedToReservationId: null }])
    })
    try {
      await expect(
        createOrderWithItems('venue-1', {
          descuentoConPermisoPropio: true,
          staffId: 'staff-1',
          items: [{ productId: 'prod-class', quantity: 1 }],
          source: 'AVOQADO_ANDROID',
          reservationId: 'res-1',
        }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
    } finally {
      prismaMock.$queryRaw.mockImplementation(original!)
    }
    // hz:ca62cbc2:D1: la toma escribiéndola, para que un cambio de clase que ya la esperaba se repita y vea la venta.
    expect(candados).toEqual([expect.stringMatching(/UPDATE "Reservation"/)])
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it.each([
    ['devuelto', { depositStatus: 'REFUNDED', depositAmount: new Decimal(80), refundStatus: 'SUCCEEDED' }],
    ['con la devolución pedida', { depositStatus: 'PAID', depositAmount: new Decimal(80), refundStatus: 'PENDING' }],
    ['sin pagar', { depositStatus: 'PENDING', depositAmount: new Decimal(80), refundStatus: null }],
    ['sin anticipo', { depositStatus: null, depositAmount: null, refundStatus: null }],
  ])('un anticipo %s no estorba: la venta se liga como siempre', async (_caso, deposito) => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'res-1', ...deposito })

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-class', quantity: 1 }],
      source: 'AVOQADO_ANDROID',
      reservationId: 'res-1',
    })

    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reservationId: 'res-1' }) }),
    )
  })

  it('drops a reservationId that does not belong to the venue (no FK break, sale still created)', async () => {
    mockBaseOrderCreate()
    prismaMock.reservation.findFirst.mockResolvedValue(null) // foreign / unknown

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-class', quantity: 1 }],
      source: 'AVOQADO_ANDROID',
      reservationId: 'res-from-other-venue',
    })

    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reservationId: null }) }),
    )
  })

  it('does not query reservations when no reservationId is provided (regression)', async () => {
    mockBaseOrderCreate()

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-class', quantity: 1 }],
      source: 'AVOQADO_ANDROID',
    })

    expect(prismaMock.reservation.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ reservationId: null }) }),
    )
  })

  // D5 v5 (mesas40, 15-oct): el server NO recorta `OrderItem.notes`. La nota es identidad de la línea en el carrito
  // completo de la TPV y una fila recortada por un escritor deja de reconocerse ahí ($100 → $200, Codex r3). El tope vive
  // donde nace la nota: la captura del aparato. Producto y monto libre la guardan entera, como en `a2e999c0f`.
  it('D5 v5: una nota de 10,038 caracteres se guarda COMPLETA (producto y monto libre)', async () => {
    mockBaseOrderCreate()
    const notaLarga = 'a'.repeat(499) + '🌮' + 'b'.repeat(9_537)

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'prod-class', quantity: 1, notes: notaLarga },
        { name: 'Otro importe', quantity: 1, unitPrice: 2500, notes: notaLarga },
      ],
      source: 'AVOQADO_ANDROID',
    })

    const creados = (prismaMock.order.create as jest.Mock).mock.calls[0][0].data.items.create
    expect(notaLarga).toHaveLength(10_038)
    expect(creados.map((item: { notes: string | null }) => item.notes)).toEqual([notaLarga, notaLarga])
  })

  // ── Per-item discountId (mirrors TPV's itemDiscountId — order.tpv.service.ts) ──

  it('applies a PERCENTAGE item discount: reduces the line + rolls into order subtotal/discountAmount/total', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      { id: 'disc-pct', venueId: 'venue-1', name: '20% off', type: 'PERCENTAGE', value: new Decimal(20), active: true },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(20),
      taxAmount: new Decimal(0),
      total: new Decimal(80),
      createdAt: new Date('2026-06-30T10:00:00.000Z'),
      items: [],
    })

    contestarFilasDeDescuentos() // D19: el candado y las filas del contador de usos
    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-pct' }],
      source: 'AVOQADO_IOS',
    })

    // product price $100, 20% discount -> line discount $20, subtotal $100, total $80
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: new Decimal(100),
          discountAmount: new Decimal(20),
          total: new Decimal(80),
          items: {
            create: [
              expect.objectContaining({
                discountAmount: new Decimal(20),
                appliedDiscountId: 'disc-pct',
                total: new Decimal(100),
              }),
            ],
          },
        }),
      }),
    )
    expect(result.discountAmount).toBe(20)
    expect(result.total).toBe(80)
    // D19: el uso se suma dentro de la transacción de la venta, bajo el candado del descuento.
    expect(usosSumados()).toEqual(['disc-pct'])
  })

  it('applies a FIXED_AMOUNT item discount', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      { id: 'disc-fixed', venueId: 'venue-1', name: '$15 off', type: 'FIXED_AMOUNT', value: new Decimal(15), active: true },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(15),
      taxAmount: new Decimal(0),
      total: new Decimal(85),
      createdAt: new Date('2026-06-30T10:00:00.000Z'),
      items: [],
    })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-fixed' }],
      source: 'AVOQADO_IOS',
    })

    // product price $100, fixed $15 off -> line discount $15, total $85
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: new Decimal(100),
          discountAmount: new Decimal(15),
          total: new Decimal(85),
        }),
      }),
    )
    expect(result.discountAmount).toBe(15)
    expect(result.total).toBe(85)
  })

  it('rejects the whole order when discountId is invalid/foreign (mirrors TPV: reject, not silently ignore)', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([]) // not found / not in this venue

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-does-not-exist' }],
        source: 'AVOQADO_IOS',
      }),
    ).rejects.toThrow('Descuento no encontrado o no pertenece a esta sucursal: disc-does-not-exist')

    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  // ── Fix 1: mobile item discounts write OrderDiscount audit rows (mirrors TPV) ──

  it('writes an OrderDiscount audit row for an applied item discount', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      { id: 'disc-pct', venueId: 'venue-1', name: '20% off', type: 'PERCENTAGE', value: new Decimal(20), active: true },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(20),
      taxAmount: new Decimal(0),
      total: new Decimal(80),
      createdAt: new Date('2026-07-03T10:00:00.000Z'),
      items: [
        {
          id: 'oi-1',
          productId: 'prod-1',
          productName: 'Hamburguesa',
          quantity: 1,
          unitPrice: new Decimal(100),
          total: new Decimal(100),
          discountAmount: new Decimal(20),
          appliedDiscountId: 'disc-pct',
          product: { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100) },
          modifiers: [],
        },
      ],
    })
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' })

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-pct' }],
      source: 'AVOQADO_IOS',
    })

    expect(prismaMock.orderDiscount.create).toHaveBeenCalledWith({
      data: {
        orderId: 'order-1',
        discountId: 'disc-pct',
        type: 'PERCENTAGE',
        name: '20% off',
        value: new Decimal(20),
        amount: new Decimal(20),
        taxReduction: 0,
        isComp: false,
        isManual: true,
        compReason: null,
        appliedById: 'sv-1',
        appliedToItemIds: ['oi-1'],
        reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: true, descuentoId: 'disc-pct', renglones: { 'oi-1': 2000 } },
      },
    })
  })

  it('does not write an OrderDiscount row when no item discount was applied', async () => {
    mockBaseOrderCreate()

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-class', quantity: 1 }],
      source: 'AVOQADO_ANDROID',
    })

    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  // ── Fix 2: ITEM/CATEGORY discount scope enforcement (shared discount.service) ──

  it('rejects an ITEM discount applied to a non-targeted product', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-2', name: 'Refresco', price: new Decimal(30), category: { name: 'Bebidas' }, categoryId: 'cat-bebidas' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-item',
        venueId: 'venue-1',
        name: 'Solo hamburguesas',
        type: 'PERCENTAGE',
        value: new Decimal(20),
        active: true,
        scope: 'ITEM',
        targetItemIds: ['prod-1'], // does NOT include prod-2
      },
    ])

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-2', quantity: 1, discountId: 'disc-item' }],
        source: 'AVOQADO_IOS',
      }),
    ).rejects.toThrow('Descuento "Solo hamburguesas" no aplica a este producto')

    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('applies a CATEGORY discount when the product category matches', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' }, categoryId: 'cat-comida' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-cat',
        venueId: 'venue-1',
        name: '10% Comida',
        type: 'PERCENTAGE',
        value: new Decimal(10),
        active: true,
        scope: 'CATEGORY',
        targetCategoryIds: ['cat-comida'],
      },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(10),
      taxAmount: new Decimal(0),
      total: new Decimal(90),
      createdAt: new Date('2026-07-03T10:00:00.000Z'),
      items: [],
    })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-cat' }],
      source: 'AVOQADO_IOS',
    })

    expect(result.discountAmount).toBe(10)
    expect(result.total).toBe(90)
  })

  it('rejects a CATEGORY discount when the product category does not match', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-2', name: 'Refresco', price: new Decimal(30), category: { name: 'Bebidas' }, categoryId: 'cat-bebidas' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-cat',
        venueId: 'venue-1',
        name: '10% Comida',
        type: 'PERCENTAGE',
        value: new Decimal(10),
        active: true,
        scope: 'CATEGORY',
        targetCategoryIds: ['cat-comida'], // does NOT include cat-bebidas
      },
    ])

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-2', quantity: 1, discountId: 'disc-cat' }],
        source: 'AVOQADO_IOS',
      }),
    ).rejects.toThrow('Descuento "10% Comida" no aplica a la categoría de este producto')

    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('applies an ITEM discount with empty targetItemIds to any product (wildcard)', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-2', name: 'Refresco', price: new Decimal(30), category: { name: 'Bebidas' }, categoryId: 'cat-bebidas' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-item-wildcard',
        venueId: 'venue-1',
        name: '5% cualquier producto',
        type: 'PERCENTAGE',
        value: new Decimal(5),
        active: true,
        scope: 'ITEM',
        targetItemIds: [], // empty = applies to all products
      },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(30),
      discountAmount: new Decimal(1.5),
      taxAmount: new Decimal(0),
      total: new Decimal(28.5),
      createdAt: new Date('2026-07-03T10:00:00.000Z'),
      items: [],
    })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-2', quantity: 1, discountId: 'disc-item-wildcard' }],
      source: 'AVOQADO_IOS',
    })

    expect(result.discountAmount).toBe(1.5)
    expect(result.total).toBe(28.5)
  })

  it('applies a CATEGORY discount with empty targetCategoryIds to any category (wildcard)', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' }, categoryId: 'cat-comida' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-cat-wildcard',
        venueId: 'venue-1',
        name: '10% cualquier categoría',
        type: 'PERCENTAGE',
        value: new Decimal(10),
        active: true,
        scope: 'CATEGORY',
        targetCategoryIds: [], // empty = applies to all categories
      },
    ])
    prismaMock.order.create.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(10),
      taxAmount: new Decimal(0),
      total: new Decimal(90),
      createdAt: new Date('2026-07-03T10:00:00.000Z'),
      items: [],
    })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-cat-wildcard' }],
      source: 'AVOQADO_IOS',
    })

    expect(result.discountAmount).toBe(10)
    expect(result.total).toBe(90)
  })

  it('rejects an ORDER-scoped discount sent as a per-item discountId', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), category: { name: 'Comida' }, categoryId: 'cat-comida' },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'disc-order',
        venueId: 'venue-1',
        name: 'Descuento de orden',
        type: 'FIXED_AMOUNT',
        value: new Decimal(15),
        active: true,
        scope: 'ORDER',
      },
    ])

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1, discountId: 'disc-order' }],
        source: 'AVOQADO_IOS',
      }),
    ).rejects.toThrow('Descuento "Descuento de orden" es de alcance de orden y no puede aplicarse a un producto individual')

    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('marks discounted cash order as paid when customer pays the discounted total', async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(10),
      total: new Decimal(90),
      remainingBalance: new Decimal(90),
      venueId: 'venue-1',
    })
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: 'staff-1',
      venueId: 'venue-1',
      active: true,
    })
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
    // Cobro atómico (§5.4): la transición de pago es un `updateMany` CONDICIONAL
    // (CAS sobre `version`) evaluado DENTRO de la transacción, no un `update` ciego.
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })

    await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
    })

    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'order-1', venueId: 'venue-1', paymentStatus: { in: ['PENDING', 'PARTIAL'] } }),
        data: expect.objectContaining({
          paymentStatus: 'PAID',
          status: 'COMPLETED',
          paidAmount: new Decimal(90),
          remainingBalance: 0,
          total: new Decimal(90),
          version: { increment: 1 },
        }),
      }),
    )
  })

  // Split-the-bill: payments accumulate across calls — the FIRST half marks the
  // order PARTIAL, the SECOND half (with a prior COMPLETED payment on file)
  // converges to PAID. Regression for the bug where each payment was compared
  // to the full total in isolation and a split check never reached PAID.
  it('marks order PARTIAL on a half payment and PAID once cumulative payments cover the total', async () => {
    const orderRow = {
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      total: new Decimal(100),
      remainingBalance: new Decimal(100),
      venueId: 'venue-1',
    }
    prismaMock.order.findUnique.mockResolvedValue(orderRow)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: 'staff-1',
      venueId: 'venue-1',
      active: true,
    })
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })

    // First half: no prior payments → PARTIAL with $50 remaining.
    prismaMock.payment.findMany.mockResolvedValue([])
    await payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1' })
    expect(prismaMock.order.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentStatus: 'PARTIAL',
          paidAmount: new Decimal(50),
          remainingBalance: 50,
        }),
      }),
    )
    // 🔴 El abono parcial ya NO escribe `status`. Antes ponía `PENDING`, o sea
    // que devolvía de etapa una comanda ya CONFIRMED/PREPARING por un evento de
    // caja. Detalle y la regla completa:
    // `tests/unit/services/mobile/orderStatus.partialPayment.test.ts`.
    expect(prismaMock.order.updateMany.mock.calls.at(-1)![0].data).not.toHaveProperty('status')

    // Second half: one COMPLETED $50 payment on file → cumulative $100 → PAID.
    prismaMock.order.findUnique.mockResolvedValue({ ...orderRow, paymentStatus: 'PARTIAL' })
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(50), tipAmount: new Decimal(0) }])
    await payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1' })
    // `toHaveBeenCalledWith`, no `Last`: al quedar PAID corre `awardLoyaltyForPaidOrder`,
    // que escribe DESPUÉS su propio `order.updateMany` con la marca de lealtad
    // (`loyaltyProcessedAt`). Esa marca lleva otro `where` y sólo toca campos de lealtad,
    // así que no revierte nada — pero deja de ser la última. Lo que esta prueba cuida es
    // que el cobro haya escrito PAID/COMPLETED, no que nadie escriba después.
    // (El abono PARCIAL de arriba conserva `Last`: no queda pagada, así que no hay lealtad.)
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentStatus: 'PAID',
          status: 'COMPLETED',
          paidAmount: new Decimal(100),
          remainingBalance: 0,
        }),
      }),
    )
  })

  // 🔴 La COSTURA que no cubría nadie. `loyaltyOnPaidOrder.test.ts` prueba el helper con su
  // PROPIO mock de Prisma, y `payCashOrder.loyalty.test.ts` prueba la llamada con el helper
  // MOCKEADO. El helper real corriendo dentro de `payCashOrder` —que es lo que pasa en
  // producción— no lo ejercitaba ninguna de las dos, y por ahí se coló que `orderCustomer`
  // faltara en el mock global (2026-09-02): cada cobro en efectivo entraba al catch del
  // helper y marcaba `loyaltyLastError`, con las pruebas en verde. Esto caza esa familia
  // entera — cualquier modelo que el helper consulte y el mock no declare la tumba.
  it('🔴 al saldar la cuenta la lealtad COMPLETA: la orden queda procesada y sin loyaltyLastError', async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      total: new Decimal(100),
      remainingBalance: new Decimal(100),
      venueId: 'venue-1',
    })
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.payment.findMany.mockResolvedValue([])

    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1' })

    const marcas = prismaMock.order.updateMany.mock.calls.map((call: unknown[]) => (call[0] as { data: Record<string, unknown> }).data)
    expect(marcas).toContainEqual(expect.objectContaining({ loyaltyProcessedAt: expect.any(Date), loyaltyLastError: null }))
    expect(marcas.filter((d: Record<string, unknown>) => d.loyaltyLastError)).toEqual([])
  })

  // ── Aviso de inventario post-cobro (Square-parity, mockup ②) ──
  // La deducción corre DESPUÉS de registrar el cobro y nunca lo bloquea; lo que
  // cambia es que la respuesta ahora trae `inventoryWarning` para que el POS
  // pinte el toast ámbar. El contrato es el mismo OrderInventoryWarning del TPV.
  // Pedidos en línea fase 2 (T8): la caja no cobra un pedido que ya se pagó con tarjeta en línea; pagar al recoger, como hoy.
  describe('payCashOrder — pedido en línea con tarjeta', () => {
    const preparar = (paymentMode: 'CARD_ONLINE' | 'PAY_AT_PICKUP') => {
      prismaMock.order.findUnique.mockResolvedValue({
        id: 'order-1',
        orderNumber: 'WEB-1',
        paymentStatus: 'PENDING',
        subtotal: new Decimal(100),
        discountAmount: new Decimal(0),
        total: new Decimal(100),
        remainingBalance: new Decimal(100),
        venueId: 'venue-1',
        source: 'WEB',
      })
      prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
      prismaMock.shift.findFirst.mockResolvedValue(null)
      prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
      prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
      prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
      prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
      prismaMock.payment.findMany.mockResolvedValue([])
      prismaMock.onlineOrder.findFirst.mockResolvedValue({
        paymentMode,
        charge: paymentMode === 'CARD_ONLINE' ? { id: 'ch1', status: 'AUTHORIZED', paymentIntentId: 'pi_1' } : null,
      } as any)
    }

    it('sobre un pedido CARD_ONLINE → 409 ONLINE_ORDER_PAID_BY_CARD y ningún Payment', async () => {
      preparar('CARD_ONLINE')
      await expect(payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'ONLINE_ORDER_PAID_BY_CARD',
      })
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
    })

    it('un pedido PAY_AT_PICKUP se cobra en efectivo igual que hoy (regresión)', async () => {
      preparar('PAY_AT_PICKUP')
      await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1' })
      expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    })
  })

  describe('payCashOrder — inventoryWarning post-cobro', () => {
    const arrangeFullyPaid = () => {
      prismaMock.order.findUnique.mockResolvedValue({
        id: 'order-1',
        orderNumber: 'ORD-1',
        paymentStatus: 'PENDING',
        subtotal: new Decimal(45),
        discountAmount: new Decimal(0),
        total: new Decimal(45),
        remainingBalance: new Decimal(45),
        venueId: 'venue-1',
      })
      prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
      prismaMock.shift.findFirst.mockResolvedValue(null)
      prismaMock.payment.create.mockResolvedValue({ id: 'payment-1' })
      prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
      prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
      prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    }

    it('trae INSUFFICIENT_INVENTORY cuando la venta dejó stock en negativo (la deducción SÍ corrió)', async () => {
      arrangeFullyPaid()
      mockApplySalePosting.mockResolvedValue({
        postingId: 'posting-1',
        applied: true,
        issues: [
          { productId: 'p1', productName: 'Cerveza Corona', requested: 1, available: -1, reason: 'la venta dejó el stock en negativo' },
        ],
      })

      const res = await payCashOrder('venue-1', 'order-1', { amount: 4500, tip: 0, staffId: 'staff-1' })

      expect(res.inventoryWarning).toBeDefined()
      expect(res.inventoryWarning!.code).toBe('INSUFFICIENT_INVENTORY')
      expect(res.inventoryWarning!.inventoryDeducted).toBe(true)
      expect(res.inventoryWarning!.message).toContain('Cerveza Corona')
      expect(res.status).toBe('COMPLETED')
    })

    it('trae INVENTORY_NOT_DEDUCTED cuando la deducción de un producto falló', async () => {
      arrangeFullyPaid()
      mockApplySalePosting.mockResolvedValue({
        postingId: 'posting-1',
        applied: false,
        issues: [{ productId: 'p1', productName: 'Hamburguesa BBQ', requested: 2, available: null, reason: 'DB timeout' }],
      })

      const res = await payCashOrder('venue-1', 'order-1', { amount: 4500, tip: 0, staffId: 'staff-1' })

      expect(res.inventoryWarning!.code).toBe('INVENTORY_NOT_DEDUCTED')
      expect(res.inventoryWarning!.inventoryDeducted).toBe(false)
      expect(res.status).toBe('COMPLETED')
    })

    it('sin faltantes NO incluye inventoryWarning (campo aditivo)', async () => {
      arrangeFullyPaid()
      mockApplySalePosting.mockResolvedValue({ postingId: 'posting-1', applied: true, issues: [] })

      const res = await payCashOrder('venue-1', 'order-1', { amount: 4500, tip: 0, staffId: 'staff-1' })

      expect(res.inventoryWarning).toBeUndefined()
      expect(res.status).toBe('COMPLETED')
      // El posting nació DENTRO de la transacción del cobro.
      expect(mockCreateSalePosting).toHaveBeenCalled()
    })

    it('si la deducción revienta, el cobro responde COMPLETED igual (never-throws)', async () => {
      arrangeFullyPaid()
      mockApplySalePosting.mockRejectedValue(new Error('boom'))

      const res = await payCashOrder('venue-1', 'order-1', { amount: 4500, tip: 0, staffId: 'staff-1' })

      expect(res.status).toBe('COMPLETED')
      expect(res.inventoryWarning).toBeUndefined()
    })

    it('un pago PARCIAL no deduce ni trae aviso', async () => {
      arrangeFullyPaid()

      const res = await payCashOrder('venue-1', 'order-1', { amount: 2000, tip: 0, staffId: 'staff-1' })

      // Pago PARCIAL: ni posting ni aplicación.
      expect(mockCreateSalePosting).not.toHaveBeenCalled()
      expect(mockApplySalePosting).not.toHaveBeenCalled()
      expect(res.inventoryWarning).toBeUndefined()
    })
  })
})

// ── Idempotency via externalId (offline-retry safety, mirrors TPV createOrder) ──

describe('createOrderWithItems — enums del body validados ANTES de tocar la DB (/full-testing 2026-08-18)', () => {
  // Un `source`/`orderType` fuera del enum llegaba a `tx.order.create()` y Prisma reventaba con 500
  // + ruta absoluta del servicio en el body. Es un dato inválido del cliente: 400 en español.
  it('source fuera del enum → BadRequestError, sin llamar a order.create', async () => {
    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1 }],
        source: 'WHATEVER',
      } as any),
    ).rejects.toThrow(/origen de la orden/i)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('orderType fuera del enum → BadRequestError, sin llamar a order.create', async () => {
    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1 }],
        source: 'AVOQADO_ANDROID',
        orderType: 'NOPE',
      } as any),
    ).rejects.toThrow(/tipo de orden/i)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })
})

describe('createOrderWithItems idempotency (externalId)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
  })

  const existingOrderRow = {
    id: 'order-existing',
    orderNumber: 'ORD-OLD',
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    subtotal: new Decimal(100),
    discountAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    total: new Decimal(100),
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
    items: [
      {
        id: 'oi-1',
        productId: 'prod-1',
        productName: 'Hamburguesa',
        quantity: 1,
        unitPrice: new Decimal(100),
        total: new Decimal(100),
        product: { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100) },
        modifiers: [],
      },
    ],
  }

  function mockHappyCreatePath() {
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Hamburguesa', price: new Decimal(100), sku: 'BURG-1', category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
  }

  // 1. NEW FEATURE TESTS

  it('returns the existing order without creating when externalId matches', async () => {
    prismaMock.order.findUnique.mockResolvedValue(existingOrderRow)

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1 }],
      externalId: 'retry-key-1',
    })

    expect(prismaMock.order.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId_externalId: { venueId: 'venue-1', externalId: 'retry-key-1' } },
      }),
    )
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(result.id).toBe('order-existing')
    expect(result.orderNumber).toBe('ORD-OLD')
  })

  it('persists the normalized externalId on the created order', async () => {
    mockHappyCreatePath()
    prismaMock.order.findUnique.mockResolvedValue(null)
    prismaMock.order.create.mockResolvedValue(existingOrderRow)

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1 }],
      externalId: '  retry-key-2  ',
    })

    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ externalId: 'retry-key-2' }),
      }),
    )
  })

  it('returns the winner when a concurrent duplicate is blocked by the unique index (P2002)', async () => {
    mockHappyCreatePath()
    prismaMock.order.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(existingOrderRow)
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
      meta: { target: ['venueId', 'externalId'] },
    } as any)
    prismaMock.order.create.mockRejectedValue(p2002)

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1 }],
      externalId: 'retry-key-3',
    })

    expect(result.id).toBe('order-existing')
  })

  it('treats blank externalId as absent (no lookup, created with null)', async () => {
    mockHappyCreatePath()
    prismaMock.order.create.mockResolvedValue(existingOrderRow)

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1 }],
      externalId: '   ',
    })

    expect(prismaMock.order.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ externalId: null }),
      }),
    )
  })

  // 2. REGRESSION TESTS

  it('still creates orders normally when externalId is not provided', async () => {
    mockHappyCreatePath()
    prismaMock.order.create.mockResolvedValue(existingOrderRow)

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'prod-1', quantity: 1 }],
    })

    expect(prismaMock.order.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
    expect(result.id).toBe('order-existing')
  })

  it('still rethrows non-P2002 create errors unchanged', async () => {
    mockHappyCreatePath()
    prismaMock.order.findUnique.mockResolvedValue(null)
    prismaMock.order.create.mockRejectedValue(new Error('db down'))

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1 }],
        externalId: 'retry-key-4',
      }),
    ).rejects.toThrow('db down')
  })
})

describe('cancelOrder — guard against live terminal charges', () => {
  // The activity-log service is mocked globally in tests/__helpers__/setup.ts —
  // assert against the mocked logAction, not prisma.activityLog.
  const { logAction } = require('@/services/dashboard/activity-log.service')

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING', status: 'CONFIRMED' })
    prismaMock.order.update.mockResolvedValue({ id: 'order-1', status: 'CANCELLED' })
    prismaMock.table.findMany.mockResolvedValue([])
    prismaMock.order.findMany.mockImplementation(async () => {
      const row = await prismaMock.order.findUnique.getMockImplementation()?.({ where: { id: 'order-1', venueId: 'venue-1' } })
      return row ? [{ ...row, tableId: null, createdAt: new Date('2026-10-01T00:00:00Z') }] : []
    })
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = Array.isArray(query) ? query.join(' ') : ''
      // hz:a8104ac8:D1: la búsqueda de canjes de lealtad; estas cuentas de prueba no traen ninguno.
      if (sql.includes('"OrderDiscount"')) return []
      // D25: «¿qué platillos de comanda viven en otra cuenta?»; estas pruebas no traen comandas.
      if (sql.includes('"KdsOrderItem"')) return []
      if (sql.includes('FROM "Venue"')) return [{ id: 'venue-1' }]
      if (sql.includes('FROM "Order"')) return [{ id: 'order-1' }]
      if (sql.includes('pg_advisory_xact_lock')) return []
      // hz:e313e873:D1: la marca de que este abono maneja la versión de la cuenta.
      if (sql.includes('set_config')) return [{ set_config: '' }]
      throw new Error('Unexpected cancel fixture SQL')
    })
  })

  it('409s when the order has a terminal charge without an accredited outcome (incl. CANCEL_REQUESTED) — the order must stay open', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'REQ-LIVE' })

    await expect(cancelOrder('venue-1', 'order-1', 'cliente se fue', 'staff-1')).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('cancels normally when the guard query finds no unresolved terminal charge and audits ORDER_CANCELLED', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)

    await cancelOrder('venue-1', 'order-1', 'cliente se fue', 'staff-1')

    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ORDER_CANCELLED', entity: 'Order', entityId: 'order-1', staffId: 'staff-1', venueId: 'venue-1' }),
    )
  })

  it('cancelling WITHOUT a reason leaves the customer notes untouched (it used to overwrite them with the order status)', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    await cancelOrder('venue-1', 'order-1')
    expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'CANCELLED', kitchenPendingAt: null } }))
  })

  // 🔴 D6 · B v2 (hz:1d10e3f9:D6, Codex B r2 #4, founder 5-dic «a»): anular NUNCA devuelve el PIN del descuento de cuenta. Si la venta
  // anulada revive al sincronizar, ya trae su PIN; la que se rehace pide el PIN otra vez (como Square).
  it('🔴 D6 B v2: anular una venta sin cobrar NO devuelve el PIN de su descuento de cuenta', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    await cancelOrder('venue-1', 'order-1', 'cliente se fue', 'staff-1')
    expect(prismaMock.order.update).toHaveBeenCalled()
    expect(prismaMock.permissionOverride.updateMany).not.toHaveBeenCalled()
  })

  // hz:e82938e1:D38: la anulación ya retiró las comandas; si dejaba la marca de «por mandar a cocina» y el dinero ya capturado
  // reabría la cuenta antes del barrido (cada minuto), el barrido armaba la comanda de una cancelada reabierta (la regla S1 dice que no).
  it('🔴 D38: anular limpia la marca de «por mandar a cocina», con motivo o sin él', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    await cancelOrder('venue-1', 'order-1', 'cliente se fue', 'staff-1')
    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED', kitchenPendingAt: null }) }),
    )
  })

  // Ola 4: el POS manda dónde vio la cuenta (`esperado.tableId`); bajo el candado de la anulación, si ya no está viva ahí ⇒ 409
  // ORDER_MOVED y no se anula nada. Sin `esperado`, como hoy (las pruebas de arriba).
  describe('esperado (Ola 4)', () => {
    beforeEach(() => prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null))

    it('en el mismo lugar (sin mesa) ⇒ se anula', async () => {
      await cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: null })
      expect(prismaMock.order.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
      )
    })

    it('movida a otra mesa ⇒ 409 ORDER_MOVED y no se anula', async () => {
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: 'mesa-3' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_MOVED',
        details: { orderIds: ['order-1'] },
      })
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    // Ola 5 (r9 #4): la cuenta ya no existe cuando se toma el candado (404). Con esperado ⇒ 409 ORDER_MOVED; sin él, el 404.
    it('la cuenta desapareció ⇒ 409 ORDER_MOVED con su id; sin esperado, 404', async () => {
      prismaMock.order.findMany.mockResolvedValue([])
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: null })).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_MOVED',
        details: { orderIds: ['order-1'] },
      })
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1')).rejects.toMatchObject({ statusCode: 404 })
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    // hz:95925cb6:D16: la respuesta de «Anular» se perdió y la cola la repite con su `esperado`: ya está anulada, no «cambió de lugar»
    // (salía la franja falsa «1 operación necesita revisión»). hz:95925cb6:D1 ya la daba por hecha sin `esperado`.
    it('🔴 ya anulada ⇒ se da por hecha, sin reescribir la cuenta', async () => {
      prismaMock.order.findMany.mockResolvedValue([
        { id: 'order-1', tableId: null, status: 'CANCELLED', paymentStatus: 'PENDING', servedById: null },
      ])
      prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING', status: 'CANCELLED' })
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: null })).resolves.toBeUndefined()
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    // Codex r1 #2: «Fusionar cuentas» deja el origen CANCELLED, pero sus productos se siguen debiendo en la otra cuenta.
    it('🔴 cancelada porque se UNIÓ a otra ⇒ 409 ORDER_MOVED: nadie anuló esos productos', async () => {
      prismaMock.order.findMany.mockResolvedValue([
        { id: 'order-1', tableId: null, status: 'CANCELLED', paymentStatus: 'PENDING', servedById: null },
      ])
      prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING', status: 'CANCELLED' })
      prismaMock.order.count.mockResolvedValue(1)
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: null })).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_MOVED',
      })
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    it('ya cobrada ⇒ 409 ORDER_MOVED (no el 400 de hoy) y no se anula', async () => {
      prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PAID', status: 'CONFIRMED' })
      await expect(cancelOrder('venue-1', 'order-1', 'x', 'staff-1', undefined, { tableId: null })).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_MOVED',
      })
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })
  })

  it('regression: still rejects cancelling a PAID order before ever consulting the terminal guard', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PAID', status: 'CONFIRMED' })

    await expect(cancelOrder('venue-1', 'order-1')).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.terminalPaymentRequest.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  // 🔴 Auditoría de permisos de piso, caso #9: esta ruta pasó al permiso ACOTADO
  // `orders:cancel-unpaid`, que le da al mostrador deshacer la venta que el POS acaba de
  // crear. Para que "sin cobrar" sea verdad y no un nombre bonito, la cancelación tiene
  // que ser INCAPAZ de tocar una orden con dinero encima. PAID ya se rechazaba; PARTIAL
  // no, y una cuenta a medio pagar que se cancelaba se llevaba el registro del dinero ya
  // cobrado. Aplica a todos, MANAGER+ incluido: con pagos hechos se reembolsa primero.
  it('rechaza cancelar una orden PARTIAL: ese dinero ya se cobró y hay que reembolsarlo primero', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PARTIAL', status: 'CONFIRMED' })

    await expect(cancelOrder('venue-1', 'order-1')).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.terminalPaymentRequest.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('una orden PENDING (sin un solo peso encima) sí se cancela — es el caso del cliente que se arrepiente', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING', status: 'CONFIRMED' })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)

    await cancelOrder('venue-1', 'order-1', 'cliente se arrepintió', 'staff-1')

    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    )
  })
  it('🔴 payCashOrder resuelve y reclama dentro de tx antes de crear el Payment', async () => {
    const orderRow = {
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      status: 'CONFIRMED',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      serviceChargeAmount: new Decimal(0),
      total: new Decimal(100),
      remainingBalance: new Decimal(100),
      version: 1,
      areaTicketCode: null,
      venueId: 'venue-1',
    }
    prismaMock.order.findUnique.mockResolvedValue(orderRow)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    // Si el servicio consulta antes de abrir la tx, sellaría este candidato obsoleto.
    prismaMock.shift.findFirst.mockResolvedValue({ id: 'shift-obsoleto', status: 'OPEN' })
    prismaMock.payment.create.mockResolvedValue({ id: 'payment-1', method: 'CASH', amount: new Decimal(100), tipAmount: new Decimal(0) })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.payment.findMany.mockResolvedValue([])

    const ops: string[] = []
    const shiftFindFirst = jest.fn(async () => {
      ops.push('shift.findFirst')
      return { id: 'shift-negocio', status: 'OPEN' }
    })
    const shiftUpdateMany = jest.fn(async () => {
      ops.push('shift.updateMany')
      return { count: 1 }
    })
    const tx = {
      ...prismaMock,
      shift: { ...prismaMock.shift, findFirst: shiftFindFirst, updateMany: shiftUpdateMany },
      order: {
        ...prismaMock.order,
        updateMany: jest.fn(async (args: any) => {
          ops.push('order.updateMany')
          return prismaMock.order.updateMany(args)
        }),
      },
      payment: {
        ...prismaMock.payment,
        create: jest.fn(async (args: any) => {
          ops.push('payment.create')
          return prismaMock.payment.create(args)
        }),
      },
    }
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(tx))

    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1' })

    expect(prismaMock.shift.findFirst).not.toHaveBeenCalled()
    expect(shiftFindFirst).toHaveBeenCalledWith({
      where: { venueId: 'venue-1', cashRegisterId: null, endTime: null, status: { in: ['OPEN', 'CLOSING'] } },
      orderBy: { startTime: 'desc' },
      select: { id: true, status: true },
    })
    expect(shiftUpdateMany).toHaveBeenCalledWith({
      where: { id: 'shift-negocio', venueId: 'venue-1', status: 'OPEN', endTime: null },
      data: expect.objectContaining({ totalOrders: { increment: 1 } }),
    })
    const data = prismaMock.payment.create.mock.calls.at(-1)![0].data
    expect(data.shiftId).toBe('shift-negocio')
    expect(data.processedById).toBe('staff-1')
    expect(prismaMock.shift.update).not.toHaveBeenCalled()
    expect(ops.indexOf('shift.updateMany')).toBeLessThan(ops.indexOf('payment.create'))
  })

  it('🔴 si el cierre gana el claim, payCashOrder conserva el cobro sin stale shiftId y audita dentro de tx', async () => {
    const orderRow = {
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      status: 'CONFIRMED',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      serviceChargeAmount: new Decimal(0),
      total: new Decimal(100),
      remainingBalance: new Decimal(100),
      version: 1,
      areaTicketCode: null,
      venueId: 'venue-1',
    }
    prismaMock.order.findUnique.mockResolvedValue(orderRow)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.shift.findFirst.mockResolvedValue({ id: 'shift-obsoleto', status: 'OPEN' })
    prismaMock.payment.findMany.mockResolvedValue([])
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.payment.create.mockResolvedValue({
      id: 'payment-race',
      method: 'CASH',
      amount: new Decimal(100),
      tipAmount: new Decimal('12.34'),
    })
    prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
    prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })

    const ops: string[] = []
    const shiftUpdateMany = jest.fn(async () => {
      ops.push('shift.updateMany')
      return { count: 0 }
    })
    const activityCreate = jest.fn(async (args: any) => {
      ops.push('activityLog.create')
      return prismaMock.activityLog.create(args)
    })
    const tx = {
      ...prismaMock,
      shift: {
        ...prismaMock.shift,
        findFirst: jest.fn().mockResolvedValue({ id: 'shift-que-cerro', status: 'OPEN' }),
        updateMany: shiftUpdateMany,
      },
      activityLog: { ...prismaMock.activityLog, create: activityCreate },
      payment: {
        ...prismaMock.payment,
        create: jest.fn(async (args: any) => {
          ops.push('payment.create')
          return prismaMock.payment.create(args)
        }),
      },
    }
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(tx))

    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 1234, staffId: 'staff-1', idempotencyKey: 'mobile-race' })

    const data = prismaMock.payment.create.mock.calls.at(-1)![0].data
    expect(data.shiftId ?? null).toBeNull()
    expect(prismaMock.shift.update).not.toHaveBeenCalled()
    expect(activityCreate.mock.calls[0][0]).toEqual({
      data: expect.objectContaining({
        action: 'PAYMENT_WITHOUT_SHIFT',
        entity: 'Payment',
        entityId: 'payment-race',
        venueId: 'venue-1',
        data: expect.objectContaining({
          reason: 'CLAIM_LOST',
          candidateShiftId: 'shift-que-cerro',
          channel: 'payCashOrder',
          amountPesos: '100.00',
          tipPesos: '12.34',
        }),
      }),
    })
    expect(ops.indexOf('shift.updateMany')).toBeLessThan(ops.indexOf('payment.create'))
    expect(ops.indexOf('payment.create')).toBeLessThan(ops.indexOf('activityLog.create'))
  })
})

describe('cancelOrder — libera la mesa aunque la cuenta sea el último hijo de una división (R2-TABLE-01)', () => {
  // Un hijo de SPLIT_ORDER nunca recibe `Table.currentOrderId`: tras pagar el padre, el puntero sigue en el padre PAID.
  // Cancelar ese último hijo buscaba la mesa sólo por `currentOrderId = hijo` y la dejaba OCCUPIED apuntando al padre.
  const CHILD = 'split-child-1'
  const TABLE = 'table-9'
  let tableId: string | null
  let pointer: string
  let sibling: string | null

  beforeEach(() => {
    jest.clearAllMocks()
    tableId = TABLE
    pointer = 'parent-paid'
    sibling = null
    const rows = () => [
      { id: CHILD, tableId, status: 'CONFIRMED', paymentStatus: 'PENDING', createdAt: new Date('2026-10-01T00:00:00Z') },
      { id: 'parent-paid', tableId: TABLE, status: 'COMPLETED', paymentStatus: 'PAID', createdAt: new Date('2026-09-30T00:00:00Z') },
      ...(sibling
        ? [{ id: sibling, tableId: TABLE, status: 'CONFIRMED', paymentStatus: 'PENDING', createdAt: new Date('2026-10-01T01:00:00Z') }]
        : []),
    ]
    prismaMock.order.findMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] }; tableId?: { in: string[] } } }) =>
      rows().filter(row =>
        where.id
          ? where.id.in.includes(row.id)
          : where.tableId && row.tableId && where.tableId.in.includes(row.tableId) && row.status !== 'COMPLETED',
      ),
    )
    prismaMock.table.findMany.mockImplementation(
      async ({ where }: { where: { id?: { in: string[] }; currentOrderId?: { in: string[] } } }) =>
        tableId && (where.id?.in.includes(TABLE) || where.currentOrderId?.in.includes(pointer))
          ? [{ id: TABLE, number: '9', status: 'OCCUPIED', currentOrderId: pointer }]
          : [],
    )
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockImplementation(async (query: unknown, ...values: unknown[]) => {
      const sql = Array.isArray(query)
        ? query.join(' ')
        : query && typeof query === 'object' && 'strings' in query && Array.isArray(query.strings)
          ? query.strings.join(' ')
          : ''
      // hz:a8104ac8:D1: la búsqueda de canjes de lealtad; estas cuentas de prueba no traen ninguno.
      if (sql.includes('"OrderDiscount"')) return []
      // D25: «¿qué platillos de comanda viven en otra cuenta?»; estas pruebas no traen comandas.
      if (sql.includes('"KdsOrderItem"')) return []
      if (sql.includes('FROM "Venue"')) return [{ id: 'venue-1' }]
      if (sql.includes('FROM "Order"'))
        return rows()
          .filter(row => values.some(value => (Array.isArray(value) ? value.includes(row.id) : value === row.id)))
          .map(row => ({ id: row.id }))
      if (sql.includes('FROM "Table"')) return [{ id: TABLE }]
      if (sql.includes('pg_advisory_xact_lock')) return []
      throw new Error('Unexpected split-child cancel fixture SQL')
    })
    prismaMock.order.findUnique.mockResolvedValue({ id: CHILD, paymentStatus: 'PENDING', status: 'CONFIRMED' })
    prismaMock.order.update.mockResolvedValue({ id: CHILD, status: 'CANCELLED' })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.table.update.mockResolvedValue({})
    prismaMock.order.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.id === CHILD) return Promise.resolve({ tableId: TABLE })
      // Ninguna otra cuenta viva en la mesa: el padre ya está COMPLETED.
      return Promise.resolve(null)
    })
  })

  it('el puntero apunta al padre pagado → reconcilia por el tableId del hijo y libera la mesa', async () => {
    prismaMock.table.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.currentOrderId === CHILD) return Promise.resolve(null)
      if (where.id === TABLE) return Promise.resolve({ id: TABLE, number: '9' })
      return Promise.resolve(null)
    })

    await cancelOrder('venue-1', CHILD, 'cliente se fue', 'staff-1')

    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: TABLE },
      data: { status: 'AVAILABLE', currentOrderId: null },
      select: { id: true, number: true, status: true, currentOrderId: true },
    })
  })

  it('si aún queda otra cuenta viva en la mesa, re-apunta a ella en vez de liberar', async () => {
    sibling = 'sibling-1'
    prismaMock.table.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.currentOrderId === CHILD) return Promise.resolve(null)
      if (where.id === TABLE) return Promise.resolve({ id: TABLE, number: '9' })
      return Promise.resolve(null)
    })
    prismaMock.order.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.id === CHILD) return Promise.resolve({ tableId: TABLE })
      if (where.tableId === TABLE) return Promise.resolve({ id: 'sibling-1' })
      return Promise.resolve(null)
    })

    await cancelOrder('venue-1', CHILD)

    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: TABLE },
      data: { status: 'OCCUPIED', currentOrderId: 'sibling-1' },
      select: { id: true, number: true, status: true, currentOrderId: true },
    })
  })

  it('regresión: una orden sin mesa no escribe ninguna mesa', async () => {
    tableId = null
    prismaMock.table.findFirst.mockResolvedValue(null)
    prismaMock.order.findFirst.mockResolvedValue({ tableId: null })

    await cancelOrder('venue-1', CHILD)

    expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'CANCELLED', kitchenPendingAt: null } }))
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('regresión: cuando el puntero SÍ apunta a la cuenta, libera por el camino de siempre (una sola escritura)', async () => {
    pointer = CHILD
    prismaMock.table.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.currentOrderId === CHILD) return Promise.resolve({ id: TABLE, number: '9' })
      return Promise.resolve(null)
    })

    await cancelOrder('venue-1', CHILD)

    expect(prismaMock.table.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: TABLE },
      data: { status: 'AVAILABLE', currentOrderId: null },
      select: { id: true, number: true, status: true, currentOrderId: true },
    })
  })
})
