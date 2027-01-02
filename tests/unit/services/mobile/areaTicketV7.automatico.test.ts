/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · la venta de vales con un producto suelto que la caja rebajó sola: el renglón, su fila, el total, el uso y el
 * rastro dicen lo que vio el cliente. Los renglones del vale nunca lo llevan, y una venta sin `autoDiscount` se arma idéntica a la de siempre.
 */
import { AreaTicketCheckoutStatus, AreaTicketStatus, FulfillmentMode, Prisma } from '@prisma/client'

import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import { canonicalSnapshotHash, materializeAreaTicketCheckout } from '@/services/mobile/areaTicketV7.mobile.service'
import { buildOrderItemsData } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-auto-vales'
const CAJA = 'checkout-device'
const D = (n: string | number) => new Prisma.Decimal(n)
const HACE_UNA_HORA = new Date(Date.now() - 3_600_000)

const REGLA: ReglaDeCaja = {
  id: 'auto-1',
  name: 'Tardes',
  value: 20,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const auto = (cambio: Partial<ReglaDeCaja> = {}, venueId = VENUE) => ({
  firma: firmarReglaDeCaja(venueId, { ...REGLA, ...cambio }, HACE_UNA_HORA),
  addedAt: new Date().toISOString(),
})
/** El descuento de hoy en la base, igual a la regla firmada salvo `cambio`. */
const deHoy = (cambio: object = {}) => ({
  ...REGLA,
  venueId: VENUE,
  active: true,
  autoApplyInPos: true,
  type: 'PERCENTAGE',
  value: D(20),
  scope: 'ITEM',
  targetItemIds: [],
  targetCategoryIds: [],
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  requiresApproval: false,
  compReason: null,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  ...cambio,
})

/** Un vale de $90 (jamón de $100 con 10 % dado en su área), reclamado en la caja. */
function valeDe90() {
  const now = new Date()
  const lines = [
    {
      id: 'line-jamon',
      clientLineId: 'c-jamon',
      productId: 'p-jamon',
      productNameSnapshot: 'Jamón',
      skuSnapshot: null,
      categoryNameSnapshot: null,
      modifiersSnapshot: [],
      quantity: D(1),
      weightKg: null,
      unitPrice: D(100),
      discountAmount: D(10),
      appliedDiscountId: 'd10',
      taxAmount: D(0),
      total: D(100),
      notes: null,
      createdAt: now,
    },
  ]
  return {
    id: 't1',
    code: '9000000001',
    status: AreaTicketStatus.CLAIMED,
    fulfillmentAreaId: 'area-1',
    fulfillmentModeSnapshot: FulfillmentMode.HOLD_UNTIL_PAID,
    fulfillmentArea: { id: 'area-1', name: 'Cremería', fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID },
    sourceTerminalId: 'terminal-area',
    sourceTerminal: { id: 'terminal-area', name: 'Cremería' },
    issuedByStaffId: 'staff-area',
    currency: 'MXN',
    subtotal: D(100),
    discountAmount: D(10),
    taxAmount: D(0),
    total: D(90),
    pricingSnapshotHash: canonicalSnapshotHash('MXN', lines as any),
    printStatus: 'NOT_PRINTED',
    version: 1,
    issuedAt: now,
    printedAt: null,
    claimedAt: now,
    claimExpiresAt: new Date(now.getTime() + 60_000),
    paidAt: null,
    expiresAt: null,
    orderId: null,
    checkoutSessionId: 'checkout-session',
    lines,
    fulfillment: null,
    externalSettlement: null,
  }
}

/** Los descuentos que hay en la base; con `borrarAntesDeInsertar`, ésos ya no están cuando la venta los toma. */
let enLaBase: any[]
let borrarAntesDeInsertar: string[]
let ordenCreada: any
let sesion: any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.upsellRule.groupBy.mockResolvedValue([]) // D27: ningún producto trae un descuento de una sugerencia
  enLaBase = [deHoy(), deHoy({ id: 'd10', name: '10 %', value: D(10), autoApplyInPos: false })]
  borrarAntesDeInsertar = []
  ordenCreada = undefined
  const now = new Date()
  sesion = {
    id: 'checkout-session',
    status: AreaTicketCheckoutStatus.OPEN,
    terminalId: 'terminal-checkout',
    terminal: { id: 'terminal-checkout', name: 'Caja' },
    staffId: null,
    orderId: null,
    order: null,
    materializeIdempotencyKey: null,
    activePaymentAttemptId: null,
    version: 1,
    lastHeartbeatAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    tickets: [valeDe90()],
    paymentAttempts: [],
  }
  prismaMock.areaTicketCheckoutSession.findFirst.mockImplementation(async () => sesion)
  prismaMock.areaTicketCheckoutSession.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.areaTicketCheckoutSession.findUniqueOrThrow.mockReset().mockImplementation(async () => ({
    ...sesion,
    status: AreaTicketCheckoutStatus.MATERIALIZED,
    orderId: ordenCreada?.id ?? sesion.orderId,
    order: ordenCreada ?? sesion.order,
  }))
  prismaMock.areaTicket.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([])
  prismaMock.terminal.findFirst.mockResolvedValue({
    id: 'terminal-checkout',
    name: 'Caja',
    fulfillmentAreaId: null,
    fulfillmentArea: null,
    canIssueAreaTickets: false,
    canCheckoutAreaTickets: true,
    canDeliverAreaTickets: false,
    defaultWorkspace: 'AREA_OPERATIONS',
    scaleProfile: null,
  })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, name: 'Tienda', salesEnabled: true, timezone: 'America/Mexico_City' })
  prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue({ allowMixedCart: true })
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
    where?.staffId ? { id: `sv-${where.staffId}`, staffId: where.staffId, venueId: VENUE, active: true } : null,
  )
  prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
    (where?.staffId?.in ?? []).map((staffId: string) => ({ id: `sv-${staffId}`, staffId })),
  )
  const catalogo = [
    { id: 'p-cafe', name: 'Café', price: D(50), sku: null, category: { name: 'Bebidas' }, categoryId: 'c-1' },
    { id: 'p-chicle', name: 'Chicle', price: D('0.02'), sku: null, category: { name: 'Bebidas' }, categoryId: 'c-1' },
    { id: 'p-pan', name: 'Pan', price: D('33.33'), sku: null, category: { name: 'Panes' }, categoryId: 'c-2' },
    { id: 'p-pan-dulce', name: 'Pan dulce', price: D(8), sku: null, category: { name: 'Panes' }, categoryId: 'c-2' },
    { id: 'p-queso', name: 'Queso', price: D(180), soldByWeight: true, sku: null, category: { name: 'Quesos' }, categoryId: 'c-3' },
  ]
  prismaMock.product.findMany.mockImplementation(async ({ where }: any) => catalogo.filter(p => where.id.in.includes(p.id)))
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.discount.findMany.mockImplementation(async ({ where }: any) => enLaBase.filter(d => (where?.id?.in ?? []).includes(d.id)))
  prismaMock.discount.update.mockReset().mockResolvedValue({})
  prismaMock.$queryRaw.mockImplementation(async (sql: any, ...valores: any[]) => {
    const texto = Array.isArray(sql) ? sql.join('?') : ''
    if (!texto.includes('FROM "Discount"')) return []
    const vivos = enLaBase.filter(d => valores[1].includes(d.id) && !borrarAntesDeInsertar.includes(d.id))
    return vivos.map(d => ({ id: d.id, name: d.name, currentUses: 0, maxTotalUses: null }))
  })
  prismaMock.order.create.mockImplementation(async ({ data }: any) => (ordenCreada = { id: 'order-v7', orderNumber: '1024', ...data }))
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.orderItem.create.mockImplementation(async ({ data }: any) => ({
    id: data.id ?? `oi-${data.areaTicketLineId ?? 'suelto'}`,
    appliedDiscountId: data.appliedDiscountId ?? null,
    discountAmount: D(data.discountAmount ?? 0),
    total: D(data.total ?? 0),
  }))
  prismaMock.orderDiscount.create.mockImplementation(async ({ data }: any) => ({ id: 'od', ...data }))
  prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
})

const llamadas = (fn: unknown) => (fn as jest.Mock).mock.calls.map(c => c[0])
const filas = () => llamadas(prismaMock.orderDiscount.create).map(c => c.data)
const delVale = () => filas().filter(f => f.discountId === 'd10' && !f.isAutomatic)
const deLosSueltos = () => filas().filter(f => !delVale().includes(f))
const sueltos = () =>
  llamadas(prismaMock.orderItem.create)
    .map(c => c.data)
    .filter(d => !d.areaTicketLineId)
const usos = () => llamadas(prismaMock.discount.update).map(c => [c.where.id, c.data])
const rastros = () =>
  llamadas(prismaMock.activityLog.create)
    .map(c => c.data)
    .filter(d => d.action === 'ORDER_AUTO_DISCOUNT_UNVERIFIED')
const consultasDeDescuentos = () =>
  prismaMock.$queryRaw.mock.calls.filter((c: any[]) => Array.isArray(c[0]) && c[0].join('?').includes('FROM "Discount"'))
const UN_USO = ['auto-1', { currentUses: { increment: 1 } }]

const cobrar = (normalItems: object[], extra: object = {}) =>
  materializeAreaTicketCheckout(VENUE, 'checkout-session', {
    idempotencyKey: 'k1',
    deviceUid: CAJA,
    staffId: 'staff-caja',
    normalItems,
    ...extra,
  } as any)
const cafe = (extra: object = {}) => ({ productId: 'p-cafe', quantity: 1, ...extra })

describe('🔴 el producto suelto junto a un vale', () => {
  it('vale de $90 y café de $50 con 20 %: total $130, una fila de $10 que dice que la puso la caja, y un uso', async () => {
    await cobrar([cafe({ autoDiscount: auto() })])

    expect([ordenCreada.subtotal, ordenCreada.discountAmount, ordenCreada.total, ordenCreada.remainingBalance].map(Number)).toEqual([
      150, 20, 130, 130,
    ])
    const [renglon] = sueltos()
    expect(renglon).toMatchObject({ orderId: 'order-v7', appliedDiscountId: 'auto-1' })
    expect([renglon.total, renglon.discountAmount].map(Number)).toEqual([50, 10])

    expect(deLosSueltos()).toHaveLength(1)
    const [fila] = deLosSueltos()
    expect(fila).toMatchObject({
      orderId: 'order-v7',
      discountId: 'auto-1',
      type: 'PERCENTAGE',
      name: 'Tardes',
      isAutomatic: true,
      isManual: false,
      isComp: false,
      appliedById: null,
      appliedToItemIds: [renglon.id],
      reparto: { alcance: 'DIRIGIDO', espejo: true, deValeV7: true, renglones: { [renglon.id]: 1000 } },
    })
    expect([fila.value, fila.amount].map(Number)).toEqual([20, 10])
    expect(fila).not.toHaveProperty('authorizedById')
    expect(fila).not.toHaveProperty('reason')
    // Lo del vale sigue siendo de quien lo emitió.
    expect(delVale()).toMatchObject([{ isManual: true, appliedById: 'sv-staff-area' }])
    expect(usos()).toEqual([UN_USO])
    expect(rastros()).toEqual([])
  })

  it('tres renglones con el mismo descuento: UNA fila que dice lo de cada uno, y un uso', async () => {
    await cobrar([
      cafe({ autoDiscount: auto() }),
      { productId: 'p-pan', quantity: 1, autoDiscount: auto() },
      cafe({ quantity: 2, autoDiscount: auto() }),
    ])

    const ids = sueltos().map(r => r.id)
    expect(new Set(ids).size).toBe(3)
    expect(deLosSueltos()).toHaveLength(1)
    const [fila] = deLosSueltos()
    expect(fila.reparto.renglones).toEqual({ [ids[0]]: 1000, [ids[1]]: 667, [ids[2]]: 2000 })
    expect([...fila.appliedToItemIds].sort()).toEqual([...ids].sort())
    expect(Number(fila.amount)).toBe(36.67)
    // Σ filas = el descuento de la venta, al centavo.
    expect(filas().reduce((s, f) => s + Number(f.amount), 0)).toBeCloseTo(Number(ordenCreada.discountAmount), 10)
    expect(usos()).toEqual([UN_USO])
  })

  it('dos versiones del mismo descuento: dos filas, cada una con su nombre y su %, un uso y UN rastro', async () => {
    await cobrar([cafe({ autoDiscount: auto() }), cafe({ autoDiscount: auto({ value: 30, name: 'Tardes de antes' }) })])

    expect(deLosSueltos().map(f => [f.discountId, f.name, Number(f.value), Number(f.amount)])).toEqual(
      expect.arrayContaining([
        ['auto-1', 'Tardes', 20, 10],
        ['auto-1', 'Tardes de antes', 30, 15],
      ]),
    )
    expect(deLosSueltos()).toHaveLength(2)
    expect(Number(ordenCreada.total)).toBe(165)
    expect(usos()).toEqual([UN_USO])
    expect(rastros()).toHaveLength(1)
    expect(rastros()[0]).toMatchObject({
      venueId: VENUE,
      staffId: 'staff-caja',
      entity: 'Order',
      entityId: 'order-v7',
      data: { orderNumber: '1024', renglones: [{ itemId: sueltos()[1].id, producto: 'Café', motivo: 'DESCUENTO_CAMBIO', pesos: 15 }] },
    })
  })

  it('el mismo descuento elegido a mano en uno y puesto solo en otro: cada quien su fila, y sólo cuenta el que se puso solo', async () => {
    await cobrar([cafe({ discountId: 'auto-1', discountReason: 'Se quejó' }), cafe({ autoDiscount: auto() })])

    const [aMano, solo] = sueltos()
    expect(deLosSueltos()).toHaveLength(2)
    expect(deLosSueltos().find(f => f.isManual)).toMatchObject({
      appliedToItemIds: [aMano.id],
      appliedById: 'sv-staff-caja',
      reason: 'Se quejó',
    })
    expect(deLosSueltos().find(f => f.isAutomatic)).toMatchObject({ appliedToItemIds: [solo.id], appliedById: null })
    expect(usos()).toEqual([UN_USO])
  })

  it('la hora la pone la venta: sin `addedAt` entra igual y no deja rastro', async () => {
    await cobrar([cafe({ autoDiscount: { firma: auto().firma } })])
    expect(Number(ordenCreada.total)).toBe(130)
    expect(rastros()).toEqual([])
  })

  it('una rebaja de 0 centavos no es descuento: ni fila, ni liga, ni uso', async () => {
    await cobrar([{ productId: 'p-chicle', quantity: 1, autoDiscount: auto() }])
    expect(deLosSueltos()).toEqual([])
    expect(sueltos()[0].appliedDiscountId ?? null).toBeNull()
    expect(Number(ordenCreada.total)).toBe(90.02)
    expect(usos()).toEqual([])
  })

  it.each([
    ['alterada', () => ({ ...auto(), firma: `${auto().firma.slice(0, -4)}AAAA` })],
    ['de otro negocio', () => auto({}, 'otro-negocio')],
    ['mal formada', () => 'x'],
  ])('una firma %s: 400 y no se escribe nada', async (_n, mala) => {
    await expect(cobrar([cafe({ autoDiscount: mala() })])).rejects.toMatchObject({ statusCode: 400, code: 'AUTO_DISCOUNT_INVALIDO' })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(filas()).toEqual([])
    expect(usos()).toEqual([])
  })
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza, junto a un vale', () => {
  const menos10 = () => auto({ value: undefined, montoCents: 1000 })
  beforeEach(() => {
    enLaBase = [deHoy({ type: 'FIXED_AMOUNT', value: D(10) }), deHoy({ id: 'd10', name: '10 %', value: D(10), autoApplyInPos: false })]
    prismaMock.modifier.findMany.mockResolvedValue([{ id: 'avena', name: 'Leche de avena', price: D(5) }])
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Aquí nadie trae el permiso de dar cortesías.
  it('tres cafés de $50, uno de $8, uno de $8 con extra de $5, medio kilo a $180 y un importe libre: UNA fila en pesos y un uso', async () => {
    const autoDiscount = menos10()
    await cobrar([
      cafe({ quantity: 3, autoDiscount }),
      { productId: 'p-pan-dulce', quantity: 1, autoDiscount },
      { productId: 'p-pan-dulce', quantity: 1, modifierIds: ['avena'], autoDiscount },
      { productId: 'p-queso', quantity: 1, weightQuantity: 0.5, autoDiscount },
      { name: 'Otro importe', unitPrice: 2000, quantity: 1, autoDiscount },
    ])
    expect(sueltos().map(r => [Number(r.total), Number(r.discountAmount), r.isCortesia ?? false])).toEqual([
      [150, 30, false],
      [8, 8, false],
      [13, 10, false],
      [90, 5, false],
      [20, 0, false],
    ])
    // 100 del vale + 281 de lo suelto; 10 del vale + 53 de la caja.
    expect([ordenCreada.subtotal, ordenCreada.discountAmount, ordenCreada.total].map(Number)).toEqual([381, 63, 318])
    const [fila, ...mas] = deLosSueltos()
    const ids = sueltos().map(r => r.id)
    expect(mas).toEqual([])
    expect(fila).toMatchObject({ discountId: 'auto-1', type: 'FIXED_AMOUNT', isAutomatic: true, isComp: false })
    expect([fila.value, fila.amount].map(Number)).toEqual([10, 53])
    expect(fila.reparto.renglones).toEqual({ [ids[0]]: 3000, [ids[1]]: 800, [ids[2]]: 1000, [ids[3]]: 500 })
    expect(usos()).toEqual([UN_USO])
    expect(rastros()).toEqual([])
  })

  it('el dueño lo cambió de 10 % a $10 en medio: dos filas, aunque se llamen igual y las dos digan 10', async () => {
    await cobrar([cafe({ quantity: 3, autoDiscount: menos10() }), cafe({ autoDiscount: auto({ value: 10 }) })])
    const [enPesos, enPorcentaje] = sueltos()
    expect(deLosSueltos()).toHaveLength(2)
    expect(deLosSueltos().map(f => [f.type, f.name, Number(f.value), Number(f.amount), f.appliedToItemIds])).toEqual(
      expect.arrayContaining([
        ['FIXED_AMOUNT', 'Tardes', 10, 30, [enPesos.id]],
        ['PERCENTAGE', 'Tardes', 10, 5, [enPorcentaje.id]],
      ]),
    )
    expect(Number(ordenCreada.total)).toBe(255) // 90 del vale + 120 + 45
    expect(usos()).toEqual([UN_USO])
    expect(rastros().map(r => r.data.renglones.map((x: any) => [x.itemId, x.motivo]))).toEqual([[[enPorcentaje.id, 'DESCUENTO_CAMBIO']]])
  })
})

describe('🔴 el dueño lo borra mientras se arma la venta', () => {
  it('entra con lo que vio el cliente, sin liga en el renglón ni en la fila, con rastro y sin uso', async () => {
    borrarAntesDeInsertar = ['auto-1']
    await cobrar([cafe({ autoDiscount: auto() })])

    expect(Number(ordenCreada.total)).toBe(130)
    expect(sueltos()[0].appliedDiscountId).toBeNull()
    expect(Number(sueltos()[0].discountAmount)).toBe(10)
    expect(deLosSueltos()).toMatchObject([{ discountId: null, name: 'Tardes', isAutomatic: true, isManual: false }])
    expect(usos()).toEqual([])
    expect(rastros()).toHaveLength(1)
    expect(rastros()[0].data.renglones).toMatchObject([{ motivo: 'DESCUENTO_BORRADO', discountId: 'auto-1' }])
  })
})

describe('🔴 el uso se cuenta una sola vez, y sólo por la venta que sí quedó', () => {
  // Truena al final, con todo ya escrito: lo más parecido a un choque al confirmar.
  const chocaAlFinal = (code: string, antes = () => {}) =>
    prismaMock.areaTicketCheckoutSession.findUniqueOrThrow.mockImplementationOnce(async () => {
      antes()
      throw Object.assign(new Error('se cruzó con otra'), { code })
    })

  it.each([
    ['choca con otra', 'P2034'],
    ['se traba con otra', '40P01'],
  ])('la transacción %s y se repite: un uso', async (_n, code) => {
    chocaAlFinal(code)
    await cobrar([cafe({ autoDiscount: auto() })])
    expect(prismaMock.order.create).toHaveBeenCalledTimes(2)
    expect(usos()).toEqual([UN_USO])
  })

  it('choca, y al repetir otra petición ya la había armado: devuelve ésa y no cuenta nada', async () => {
    chocaAlFinal('P2034', () => {
      sesion = { ...sesion, orderId: 'order-de-la-otra', order: { ...ordenCreada, id: 'order-de-la-otra' } }
      ordenCreada = undefined
    })
    const r = await cobrar([cafe({ autoDiscount: auto() })])
    expect(r.order!.id).toBe('order-de-la-otra')
    expect(usos()).toEqual([])
  })

  it('la misma llave sobre la venta ya armada: ni filas ni uso', async () => {
    sesion = {
      ...sesion,
      status: AreaTicketCheckoutStatus.MATERIALIZED,
      materializeIdempotencyKey: 'k1',
      orderId: 'order-v7',
      order: {
        id: 'order-v7',
        orderNumber: '1024',
        total: D(130),
        subtotal: D(150),
        discountAmount: D(20),
        paidAmount: D(0),
        remainingBalance: D(130),
      },
    }
    await cobrar([cafe({ autoDiscount: auto() })])
    expect(filas()).toEqual([])
    expect(usos()).toEqual([])
  })

  it('si el uso no se puede sumar, la venta queda armada igual', async () => {
    prismaMock.discount.update.mockRejectedValue(new Error('sin conexión'))
    const r = await cobrar([cafe({ autoDiscount: auto() })])
    expect(r.order!.id).toBe('order-v7')
  })
})

describe('emitir un vale ignora `autoDiscount`', () => {
  // El de hoy (V7) se prueba contra PostgreSQL en `automaticoConVales`: sus renglones ni lo traen.
  it('el de antes (V6), que manda los renglones como llegan: a precio completo, aunque la firma no sirva', async () => {
    const r = await buildOrderItemsData(
      VENUE,
      [cafe({ autoDiscount: auto({}, 'otro-negocio') }), cafe({ autoDiscount: auto() })] as any,
      'area-1',
      undefined,
      undefined,
      undefined,
      {
        sinDescuentosConTope: 'VALE',
      },
    )
    expect([r.subtotal, r.itemDiscountTotal].map(Number)).toEqual([100, 0])
    expect(r.automaticos).toEqual([])
    expect(r.itemsData.map((i: any) => i.appliedDiscountId ?? null)).toEqual([null, null])
  })
})

describe('regresión: sin `autoDiscount`, la venta de vales se arma como siempre', () => {
  it('lo elegido a mano lleva su fila a nombre de la caja; no se toma ningún descuento ni se cuenta un uso', async () => {
    await cobrar([cafe({ discountId: 'auto-1' }), cafe()])
    expect(deLosSueltos()).toHaveLength(1)
    expect(deLosSueltos()[0]).toMatchObject({ isManual: true, appliedById: 'sv-staff-caja' })
    expect(deLosSueltos()[0]).not.toHaveProperty('isAutomatic')
    expect(consultasDeDescuentos()).toEqual([])
    expect(usos()).toEqual([])
    expect(rastros()).toEqual([])
  })

  it('sólo el vale: su fila de siempre y nada más', async () => {
    await cobrar([])
    expect(filas()).toHaveLength(1)
    expect(Number(ordenCreada.total)).toBe(90)
    expect(consultasDeDescuentos()).toEqual([])
  })
})
