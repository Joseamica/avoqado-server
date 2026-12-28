/**
 * Las órdenes del POS móvil (Android/iOS) nacen atadas al turno de caja del negocio.
 *
 * 🔴 El defecto (medido el 3-sep-2026): desde la fase 1 del turno del negocio, `getActiveShifts`
 * cuenta las órdenes de un turno agrupando por `Order.shiftId`, y `createOrderWithItems` del
 * móvil no lo escribía. Un negocio que vende SÓLO desde la tablet veía el dinero correcto y
 * «0 órdenes».
 *
 * Y los dos caminos de separar cheque, que son el caso interesante: ahí el turno **se HEREDA del
 * origen**, no se resuelve. Separar una cuenta a caballo de un cambio de turno partiría una sola
 * comida entre dos cortes; heredar copia un hecho, resolver inventaría uno.
 */
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  __esModule: true,
  recalculateOrderTotals: jest.fn().mockResolvedValue({ total: 0 }),
}))

import { Decimal } from '@prisma/client/runtime/library'
import { createOrderWithItems, splitOrderItems, splitOrderBySeat } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
// D3 (hz:bfdfe409:D3): separar, dividir y fusionar leen los cobros registrados y pasan el origen por la puerta de lo que baja el
// total; aquí no hay cobros ni terminal (lo prueban las de integración, `quitarConAbono`).
jest.mock('@/services/shared/cuentaConAbono', () => ({
  ...jest.requireActual('@/services/shared/cuentaConAbono'),
  abonoDeLaCuentaEnTx: jest.fn(),
  alBajarElTotalEnTx: jest.fn(),
}))

const VENUE = 'venue-1'
const TURNO = { venueId: VENUE, cashRegisterId: null, status: 'OPEN', endTime: null }

const PRODUCTO = {
  id: 'prod-1',
  name: 'Café',
  price: new Decimal(50),
  sku: 'CAF-1',
  soldByWeight: false,
  category: { name: 'Bebidas' },
}

/** Devuelve una orden mínima válida; las aserciones leen el PAYLOAD del create. */
function ecoDeCreacion() {
  prismaMock.order.create.mockImplementation(async (args: any) => ({
    id: 'order-1',
    orderNumber: 'ORD-1',
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    subtotal: args.data.subtotal ?? new Decimal(0),
    discountAmount: args.data.discountAmount ?? new Decimal(0),
    taxAmount: new Decimal(0),
    total: args.data.total ?? new Decimal(0),
    version: 1,
    createdAt: new Date('2026-09-03T10:00:00.000Z'),
    items: (args.data.items?.create ?? []).map((it: any, i: number) => ({
      id: `oi-${i}`,
      productId: it.productId,
      productName: it.productName,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      total: it.total,
      discountAmount: it.discountAmount ?? new Decimal(0),
      appliedDiscountId: null,
      product: it.productId ? { id: it.productId, name: it.productName } : null,
      modifiers: [],
    })),
  }))
}

const datosDeLaOrden = () => (prismaMock.order.create as jest.Mock).mock.calls[0]?.[0]?.data

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: VENUE } as any)
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: VENUE, active: true } as any)
  prismaMock.product.findMany.mockResolvedValue([PRODUCTO] as any)
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.payment.findMany.mockResolvedValue([])
  ecoDeCreacion()
})

describe('createOrderWithItems (POS móvil) — cae en el turno del NEGOCIO', () => {
  const input = { staffId: 'staff-1', items: [{ productId: 'prod-1', quantity: 1 }], source: 'POS' } as any

  it('con turno abierto, la orden nace atada a ese turno', async () => {
    prismaMock.shift.findFirst.mockResolvedValue({ id: 'turno-negocio' } as any)

    await createOrderWithItems(VENUE, input)

    expect(datosDeLaOrden().shiftId).toBe('turno-negocio')
    // Por NEGOCIO, no por quien vende: el selector «Vendedor» cambia ese staffId en cada cobro.
    expect((prismaMock.shift.findFirst as jest.Mock).mock.calls[0][0].where).toEqual(TURNO)
  })

  it('sin turno abierto la venta SIGUE ocurriendo, con la orden sin turno', async () => {
    prismaMock.shift.findFirst.mockResolvedValue(null)

    await createOrderWithItems(VENUE, input)

    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
    expect(datosDeLaOrden().shiftId ?? null).toBeNull()
  })

  // 🔴 «Cobrar sin red» (S5, D4): la cola de la terminal manda el turno en que se VENDIÓ; nunca se le estampa uno que no sea el vivo.
  describe('el turno de la venta (shiftIdDeLaVenta)', () => {
    it('= el vivo ⇒ como hoy: la orden nace en él', async () => {
      prismaMock.shift.findFirst.mockResolvedValue({ id: 'turno-A' } as any)

      await createOrderWithItems(VENUE, { ...input, shiftIdDeLaVenta: 'turno-A' })

      expect(datosDeLaOrden().shiftId).toBe('turno-A')
    })

    it('cerrado y otro abierto ⇒ la orden queda SIN turno: no se mezcla con el nuevo', async () => {
      prismaMock.shift.findFirst.mockResolvedValue({ id: 'turno-B' } as any)

      await createOrderWithItems(VENUE, { ...input, shiftIdDeLaVenta: 'turno-A' })

      expect(datosDeLaOrden().shiftId).toBeNull()
    })

    it('cerrado y ninguno abierto ⇒ sin turno', async () => {
      prismaMock.shift.findFirst.mockResolvedValue(null)

      await createOrderWithItems(VENUE, { ...input, shiftIdDeLaVenta: 'turno-A' })

      expect(datosDeLaOrden().shiftId ?? null).toBeNull()
    })

    // 🔴 Codex servidor r1 #1: sólo un turno REAL de ESTE negocio saca la orden del vivo; uno inventado o de otro negocio se ignora.
    it.each(['NO-EXISTE', 'turno-de-otro-negocio'])('%s ⇒ se ignora: la orden nace en el vivo, como hoy', async pedido => {
      // El vivo es B; por id sólo existe A, y sólo en este negocio.
      prismaMock.shift.findFirst.mockImplementation((async ({ where }: any) =>
        typeof where?.id === 'string'
          ? where.id === 'turno-A' && where.venueId === VENUE
            ? { id: 'turno-A' }
            : null
          : { id: 'turno-B' }) as any)

      await createOrderWithItems(VENUE, { ...input, shiftIdDeLaVenta: pedido })

      expect(datosDeLaOrden().shiftId).toBe('turno-B')
      expect(prismaMock.shift.findFirst).toHaveBeenCalledWith({ where: { id: pedido, venueId: VENUE }, select: { id: true } })
    })

    it('sin shiftIdDeLaVenta (o null) ⇒ como hoy: el vivo', async () => {
      prismaMock.shift.findFirst.mockResolvedValue({ id: 'turno-B' } as any)

      await createOrderWithItems(VENUE, { ...input, shiftIdDeLaVenta: null })

      expect(datosDeLaOrden().shiftId).toBe('turno-B')
    })
  })
})

describe('separar cheque — el turno se HEREDA del origen, no se resuelve', () => {
  // Candado canónico del ORIGEN (Plan3b): la cuenta existe en este venue.
  beforeEach(() => {
    // T-S (hz:cf2c4372:D4): lo que separar lee para partir, exigir que cuadre y sacar la huella; aquí sin cargos, sin canjes y en ceros.
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
    prismaMock.couponRedemption.findMany.mockResolvedValue([])
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-origen' } as any)
    prismaMock.serviceCharge.findMany.mockResolvedValue([])
    prismaMock.order.findMany.mockResolvedValue([
      { id: 'order-origen', tableId: 'mesa-1', status: 'PENDING', paymentStatus: 'PENDING', createdAt: new Date(0) },
    ] as any)
    prismaMock.table.findMany.mockImplementation(async (args: any) =>
      args.where.currentOrderId ? [] : ([{ id: 'mesa-1', number: '1', status: 'OCCUPIED', currentOrderId: 'order-origen' }] as any),
    )
    prismaMock.$queryRaw.mockImplementation(async (query: any, ...values: any[]) => {
      const sql = Array.isArray(query) ? query.join('?') : query.sql
      if (sql.includes('FROM "Venue"') && sql.includes('FOR KEY SHARE')) return [{ id: VENUE }]
      if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')) return values[1].map((id: string) => ({ id }))
      if (sql.includes('FROM "Table"') && sql.includes('FOR NO KEY UPDATE')) return [{ id: 'mesa-1' }]
      if (sql.includes('pg_advisory_xact_lock')) return [] // D25: dividir toma el candado de comandas de la cuenta
      if (sql.includes('FROM "OrderDiscount"')) return [] // T-S: lo que cobró cada renglón; aquí sin descuentos
      if (sql.includes('order_number_next()')) return [{ folio: 'ORD-0000000000077' }] // D30: el tronco lo da la base
      if (sql.includes('FROM "ProductModifierGroup"')) return [] // D13: los grupos de extras de los productos de la venta
      throw new Error(`Unexpected raw statement: ${sql}`)
    })
  })

  function cuentaOrigen(shiftId: string | null, items: any[]) {
    return {
      id: 'order-origen',
      orderNumber: 'ORD-0',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      tableId: 'mesa-1',
      covers: 4,
      servedById: 'staff-1',
      type: 'DINE_IN',
      paidAmount: new Decimal(0),
      shiftId,
      items,
      orderDiscounts: [],
      serviceCharges: [],
      cobrosPorServicioQuitados: [],
    }
  }

  it('splitOrderItems: el cheque nuevo lleva el turno del origen', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      cuentaOrigen('turno-de-la-comida', [
        { id: 'it-1', orderPromotionId: null },
        { id: 'it-2', orderPromotionId: null },
      ]) as any,
    )
    prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 } as any)

    await splitOrderItems(VENUE, 'order-origen', ['it-1'], 'staff-1')

    expect(datosDeLaOrden().shiftId).toBe('turno-de-la-comida')
    // 🔴 Y NO se consultó el turno abierto: heredar copia un hecho del origen; resolver
    // «el turno de ahora» partiría una misma mesa entre dos cortes.
    expect(prismaMock.shift.findFirst).not.toHaveBeenCalled()
  })

  it('splitOrderItems: si el origen no tiene turno, el hijo tampoco (no se inventa uno)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      cuentaOrigen(null, [
        { id: 'it-1', orderPromotionId: null },
        { id: 'it-2', orderPromotionId: null },
      ]) as any,
    )
    prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 } as any)

    await splitOrderItems(VENUE, 'order-origen', ['it-1'], 'staff-1')

    expect(datosDeLaOrden().shiftId ?? null).toBeNull()
    expect(prismaMock.shift.findFirst).not.toHaveBeenCalled()
  })

  it('splitOrderBySeat: cada cheque por asiento hereda el turno del origen', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      cuentaOrigen('turno-de-la-comida', [
        { id: 'it-1', seat: 1 },
        { id: 'it-2', seat: 2 },
      ]) as any,
    )
    prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 } as any)

    await splitOrderBySeat(VENUE, 'order-origen', 'staff-1')

    expect(datosDeLaOrden().shiftId).toBe('turno-de-la-comida')
    expect(prismaMock.shift.findFirst).not.toHaveBeenCalled()
  })

  // D30 (17-nov): el folio lo pone la base; el reloj y el azar ya no deciden nada.
  describe('D30 · el folio de la cuenta nueva lo pone la base', () => {
    let reloj: jest.SpyInstance
    let azar: jest.SpyInstance
    beforeEach(() => {
      reloj = jest.spyOn(Date, 'now').mockReturnValue(1_794_963_374_538)
      azar = jest.spyOn(Math, 'random').mockReturnValue(0.5)
      prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 } as any)
    })
    afterEach(() => {
      reloj.mockRestore()
      azar.mockRestore()
    })

    it('splitOrderItems: la cuenta separada no manda folio y responde el insertado', async () => {
      prismaMock.order.findFirst.mockResolvedValue(
        cuentaOrigen('t', [
          { id: 'it-1', orderPromotionId: null },
          { id: 'it-2', orderPromotionId: null },
        ]) as any,
      )
      prismaMock.order.create.mockResolvedValue({ id: 'order-hija', orderNumber: 'ORD-0000000000042', version: 1 } as any)

      const r: any = await splitOrderItems(VENUE, 'order-origen', ['it-1'], 'staff-1')

      expect(datosDeLaOrden()).not.toHaveProperty('orderNumber')
      expect(JSON.stringify(r)).toContain('ORD-0000000000042')
    })

    // Auditoría de apps viejas (18-nov): ya no hay tronco ni `-S<asiento>`; cada cuenta toma su folio del valor por defecto de la base.
    it('splitOrderBySeat: cada asiento nace sin folio propio y la respuesta trae el que puso la base', async () => {
      prismaMock.order.findFirst.mockResolvedValue(
        cuentaOrigen('t', [
          { id: 'it-1', seat: 1 },
          { id: 'it-2', seat: 2 },
          { id: 'it-3', seat: 3 },
        ]) as any,
      )
      let siguiente = 77
      prismaMock.order.create.mockImplementation(async (args: any) => {
        const orderNumber = `ORD-${String(++siguiente).padStart(13, '0')}`
        return { id: `hija-${orderNumber}`, ...args.data, orderNumber }
      })

      const r = await splitOrderBySeat(VENUE, 'order-origen', 'staff-1')

      const creadas = (prismaMock.order.create as jest.Mock).mock.calls.map(([a]: any) => a.data)
      expect(creadas).toHaveLength(2)
      creadas.forEach(d => expect(d).not.toHaveProperty('orderNumber'))
      expect(creadas.map(d => d.customerName)).toEqual(['Asiento 2', 'Asiento 3'])
      const pedidos = (prismaMock.$queryRaw as jest.Mock).mock.calls.filter(([q]: any) =>
        (Array.isArray(q) ? q.join('?') : q.sql).includes('order_number_next()'),
      )
      expect(pedidos).toHaveLength(0)
      // Cada respuesta apunta a SU hija con el folio que realmente puso la base: dos folios distintos, sin sufijo.
      expect(r.created.map((c: any) => [c.id, c.orderNumber])).toEqual([
        ['hija-ORD-0000000000078', 'ORD-0000000000078'],
        ['hija-ORD-0000000000079', 'ORD-0000000000079'],
      ])
    })
  })
})

describe('D30 · la venta de mostrador del POS móvil no manda folio', () => {
  it('con el reloj congelado, la orden nace sin folio propio y la respuesta trae el de la base', async () => {
    const reloj = jest.spyOn(Date, 'now').mockReturnValue(1_794_963_374_538)
    prismaMock.shift.findFirst.mockResolvedValue(null)
    prismaMock.order.create.mockImplementation(async (args: any) => ({
      id: 'order-1',
      orderNumber: 'ORD-0000000000042',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: args.data.subtotal ?? new Decimal(0),
      discountAmount: new Decimal(0),
      taxAmount: new Decimal(0),
      total: args.data.total ?? new Decimal(0),
      version: 1,
      createdAt: new Date('2026-09-03T10:00:00.000Z'),
      items: [],
    }))
    try {
      const r: any = await createOrderWithItems(VENUE, {
        staffId: 'staff-1',
        items: [{ productId: 'prod-1', quantity: 1 }],
        source: 'POS',
      } as any)

      expect(datosDeLaOrden()).not.toHaveProperty('orderNumber')
      expect(JSON.stringify(r)).toContain('ORD-0000000000042')
      expect(JSON.stringify(r)).not.toContain('1794963374538')
    } finally {
      reloj.mockRestore()
    }
  })
})
