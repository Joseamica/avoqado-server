/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · la venta de Cobrar con un descuento que la caja puso sola: el renglón, su fila, el total, el uso y el rastro
 * dicen lo que vio el cliente. Y una venta sin `autoDiscount` se guarda idéntica a la de siempre.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/shared/repartoDescuentoTx', () => ({
  ...jest.requireActual('@/services/shared/repartoDescuentoTx'),
  sincronizarRepartos: jest.fn(),
}))

import { Prisma } from '@prisma/client'

import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import { buildOrderItemsData, createOrderWithItems, type CreateOrderInput } from '@/services/mobile/order.mobile.service'
import { calculateDiscountCents } from '@/services/shared/discount.service'
import { prismaMock } from '../../../__helpers__/setup'

const D = (n: string | number) => new Prisma.Decimal(n)
const CUID_V1 = /^c[a-z0-9]{24}$/
const HACE_UNA_HORA = new Date(Date.now() - 3_600_000)

const REGLA: ReglaDeCaja = {
  id: 'auto-1',
  name: 'Tardes de café',
  value: 20,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const auto = (cambio: Partial<ReglaDeCaja> = {}, venueId = 'venue-1') => ({
  firma: firmarReglaDeCaja(venueId, { ...REGLA, ...cambio }, HACE_UNA_HORA),
  addedAt: new Date().toISOString(),
})
/** El descuento de hoy en la base, igual a la regla firmada salvo `cambio`. */
const deHoy = (cambio: object = {}) => ({
  ...REGLA,
  venueId: 'venue-1',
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
  customerGroup: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  ...cambio,
})

const producto = (cambio: object = {}) => ({
  id: 'prod-1',
  name: 'Café',
  price: D(50),
  sku: 'CAF-1',
  categoryId: 'cat-1',
  category: { name: 'Bebidas' },
  ...cambio,
})
const conProducto = (cambio: object) => prismaMock.product.findMany.mockResolvedValue([producto(cambio)])

const ordenGuardada = ({ data }: any) => ({
  id: 'order-1',
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  subtotal: data.subtotal,
  discountAmount: data.discountAmount,
  taxAmount: data.taxAmount,
  total: data.total,
  createdAt: new Date(),
  items: data.items.create.map((it: any, k: number) => ({ id: `oi-${k}`, ...it, modifiers: [] })),
  promotions: [],
})
const orden = () => (prismaMock.order.create as jest.Mock).mock.calls[0][0].data
const renglones = () => orden().items.create
const filas = () => (prismaMock.orderDiscount.create as jest.Mock).mock.calls.map(c => c[0].data)
const rastros = () =>
  (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter(d => d.action === 'ORDER_AUTO_DISCOUNT_UNVERIFIED')
const usos = () => (prismaMock.discount.update as jest.Mock).mock.calls.map(c => [c[0].where.id, c[0].data])
const consultas = () => prismaMock.$queryRaw.mock.calls.map((c: any[]) => (Array.isArray(c[0]) ? c[0].join('?') : ''))

const vender = (items: any[], extra: Partial<CreateOrderInput> = {}) =>
  createOrderWithItems('venue-1', { staffId: 'staff-1', source: 'AVOQADO_ANDROID', items, ...extra } as CreateOrderInput)

/** Los descuentos que hay en la base; con `borrarAntesDeInsertar`, ésos ya no están cuando la venta los toma. */
let enLaBase: any[]
let borrarAntesDeInsertar: string[]

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.upsellRule.groupBy.mockResolvedValue([]) // D27: ningún producto trae un descuento de una sugerencia
  enLaBase = [deHoy()]
  borrarAntesDeInsertar = []
  prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue-1', timezone: 'America/Mexico_City' })
  prismaMock.product.findMany.mockResolvedValue([producto()])
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.discount.findMany.mockImplementation(async ({ where }: any) => enLaBase.filter(d => where.id.in.includes(d.id)))
  prismaMock.discount.findFirst.mockResolvedValue(null)
  prismaMock.discount.update.mockResolvedValue({})
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.create.mockImplementation(async (args: any) => ordenGuardada(args))
  prismaMock.orderDiscount.create.mockImplementation(async ({ data }: any) => ({ id: 'od-1', ...data }))
  prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
  prismaMock.$queryRaw.mockImplementation(async (sql: any, ...valores: any[]) => {
    const texto = Array.isArray(sql) ? sql.join('?') : ''
    if (!texto.includes('FROM "Discount"')) return []
    const vivos = enLaBase.filter(d => valores[1].includes(d.id) && !borrarAntesDeInsertar.includes(d.id))
    return vivos.map(d => ({ id: d.id, name: d.name, currentUses: 0, maxTotalUses: null }))
  })
})

describe('🔴 lo que se guarda', () => {
  it('$50 con un extra de $10, cantidad 3, 20 %: el renglón 180 con 36 de descuento, su fila espejo y la cuenta en 144', async () => {
    prismaMock.modifier.findMany.mockResolvedValue([{ id: 'mod-1', name: 'Leche de avena', price: D(10), sku: null }])
    const venta = await vender([{ productId: 'prod-1', quantity: 3, modifierIds: ['mod-1'], externalId: 'e1', autoDiscount: auto() }])

    const [renglon] = renglones()
    expect([Number(renglon.unitPrice), Number(renglon.total), Number(renglon.discountAmount)]).toEqual([50, 180, 36])
    expect(renglon).toMatchObject({ appliedDiscountId: 'auto-1', id: expect.stringMatching(CUID_V1) })
    expect([Number(orden().subtotal), Number(orden().discountAmount), Number(orden().total)]).toEqual([180, 36, 144])
    expect([venta.total, venta.items[0].discountAmount, venta.items[0].appliedDiscountId]).toEqual([144, 36, 'auto-1'])

    expect(filas()).toHaveLength(1)
    expect(filas()[0]).toMatchObject({
      orderId: 'order-1',
      discountId: 'auto-1',
      name: 'Tardes de café',
      type: 'PERCENTAGE',
      value: 20,
      isAutomatic: true,
      isManual: false,
      appliedById: null,
      appliedToItemIds: [renglon.id],
      reparto: { alcance: 'DIRIGIDO', espejo: true, renglones: { [renglon.id]: 3600 } },
    })
    expect(Number(filas()[0].amount)).toBe(36)
    expect(usos()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    expect(rastros()).toEqual([])
  })

  it('dos renglones con dos versiones del mismo descuento: dos filas, cada una con su %, y UN uso', async () => {
    await vender([
      { productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: auto() },
      { productId: 'prod-1', quantity: 2, externalId: 'e2', autoDiscount: auto({ value: 30, name: 'Tardes' }) },
    ])
    expect(renglones().map((r: any) => Number(r.discountAmount))).toEqual([10, 30])
    expect(filas().map(f => [f.name, f.value, Number(f.amount), f.appliedToItemIds])).toEqual([
      ['Tardes de café', 20, 10, [renglones()[0].id]],
      ['Tardes', 30, 30, [renglones()[1].id]],
    ])
    expect(Number(orden().total)).toBe(110)
    expect(usos()).toHaveLength(1)
    expect(rastros()).toHaveLength(1)
    expect(rastros()[0].data.renglones).toMatchObject([
      { itemId: renglones()[1].id, producto: 'Café', motivo: 'DESCUENTO_CAMBIO', value: 30, pesos: 30 },
    ])
  })

  it('una rebaja de 0 centavos (0.01 % sobre $10) no es descuento: ni fila, ni liga, ni uso', async () => {
    conProducto({ price: D(10) })
    enLaBase = [deHoy({ value: D('0.01') })]
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: auto({ value: 0.01 }) }])
    expect(Number(orden().total)).toBe(10)
    expect(renglones()[0]).toMatchObject({ appliedDiscountId: null })
    expect(Number(renglones()[0].discountAmount)).toBe(0)
    expect([filas(), usos(), rastros()]).toEqual([[], [], []])
  })

  it('por peso, 0.435 kg a $420 con 15 %: los centavos de `calculateDiscountCents` sobre el importe del renglón', async () => {
    conProducto({ price: D(420), soldByWeight: true })
    enLaBase = [deHoy({ value: D(15) })]
    await vender([{ productId: 'prod-1', quantity: 1, weightQuantity: 0.435, externalId: 'e1', autoDiscount: auto({ value: 15 }) }])
    const cents = calculateDiscountCents({ type: 'PERCENTAGE', value: 15, name: 'x' }, 18270)
    expect(cents).toBe(2741)
    expect(Number(renglones()[0].total)).toBe(182.7)
    expect(Number(renglones()[0].discountAmount)).toBe(27.41)
    expect(Number(orden().total)).toBeCloseTo(155.29, 10)
  })

  it('un descuento de cuenta de 10 % encima pega sobre lo ya rebajado', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(deHoy({ id: 'cuenta-10', name: 'Diez', value: D(10), scope: 'ORDER' }))
    await vender([{ productId: 'prod-1', quantity: 2, externalId: 'e1', autoDiscount: auto() }], {
      orderDiscountId: 'cuenta-10',
      descuentoConPermisoPropio: true,
    })
    expect([Number(orden().discountAmount), Number(orden().total)]).toEqual([28, 72]) // 20 + 10 % de 80
    expect(filas().map(f => [f.discountId, Number(f.amount)])).toEqual([
      ['auto-1', 20],
      ['cuenta-10', 8],
    ])
  })

  it('junto a un renglón con descuento a mano: cada uno conserva su fila, y sólo el de mano lleva quién lo aplicó', async () => {
    enLaBase = [deHoy(), deHoy({ id: 'mano-1', name: 'A mano', value: D(10), autoApplyInPos: false })]
    await vender([
      { productId: 'prod-1', quantity: 1, externalId: 'e1', discountId: 'mano-1' },
      { productId: 'prod-1', quantity: 1, externalId: 'e2', autoDiscount: auto() },
    ])
    expect(filas()).toHaveLength(2)
    expect(filas()[0]).toMatchObject({ discountId: 'mano-1', isManual: true, appliedById: 'sv-1' })
    expect(filas()[0]).not.toHaveProperty('isAutomatic')
    expect(filas()[1]).toMatchObject({ discountId: 'auto-1', isManual: false, isAutomatic: true, appliedById: null })
    expect(usos().map(u => u[0])).toEqual(['auto-1', 'mano-1'])
  })

  it('🔴 el mismo descuento a mano en un renglón y automático en otro: una fila por renglón, un solo uso', async () => {
    await vender([
      { productId: 'prod-1', quantity: 1, externalId: 'e1', discountId: 'auto-1' },
      { productId: 'prod-1', quantity: 1, externalId: 'e2', autoDiscount: auto() },
    ])
    expect(filas().map(f => [f.appliedToItemIds, f.isManual])).toEqual([
      [['oi-0'], true],
      [[renglones()[1].id], false],
    ])
    expect(usos()).toHaveLength(1)
  })

  it.each([
    ['a mano', { discountId: 'auto-1' }],
    ['automático', { autoDiscount: auto() }],
  ])(
    'de la cola, un importe libre con la etiqueta de un descuento que ya va %s en un renglón: su fila no la lleva, y es un solo uso',
    async (_n, rebaja) => {
      prismaMock.discount.findFirst.mockResolvedValue(deHoy())
      await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', ...rebaja }], {
        isOfflineReplay: true,
        discount: 500,
        descuentoDeCatalogoId: 'auto-1',
        descuentoConPermisoPropio: true,
      })
      expect(Number(orden().total)).toBe(35)
      expect(filas().map(f => [f.discountId ?? null, f.name, Number(f.amount)])).toEqual([
        ['auto-1', 'Tardes de café', 10],
        [null, 'Descuento de la cuenta', 5],
      ])
      const aplicado = (prismaMock.activityLog.create as jest.Mock).mock.calls
        .map(c => c[0].data)
        .find(d => d.action === 'DISCOUNT_APPLIED')
      expect(aplicado.data.discountId).toBeNull()
      expect(usos()).toHaveLength(1)
      expect(consultas().some((q: string) => q.includes('FROM "OrderDiscount"'))).toBe(false) // nadie le pone la etiqueta después
    },
  )

  it('el dueño lo borra entre que se decide y se guarda: la venta entra con el nombre de la firma, sin liga y sin uso', async () => {
    borrarAntesDeInsertar = ['auto-1']
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: auto() }])
    expect(renglones()[0].appliedDiscountId).toBeNull()
    expect(filas()).toMatchObject([{ discountId: null, name: 'Tardes de café', value: 20 }])
    expect(Number(orden().total)).toBe(40)
    expect(usos()).toEqual([])
  })
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza', () => {
  const menos10 = () => auto({ value: undefined, montoCents: 1000 })
  beforeEach(() => {
    enLaBase = [deHoy({ type: 'FIXED_AMOUNT', value: D(10) })]
    prismaMock.modifier.findMany.mockResolvedValue([{ id: 'mod-1', name: 'Leche de avena', price: D(5), sku: null }])
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Aquí nadie trae el permiso de dar cortesías.
  it.each([
    ['tres cafés de $50', { price: D(50) }, { quantity: 3 }, [150, 30, 120]],
    ['uno de $8, que queda en $0.00', { price: D(8) }, {}, [8, 8, 0]],
    ['uno de $8 con un extra de $5', { price: D(8) }, { modifierIds: ['mod-1'] }, [13, 10, 3]],
    ['medio kilo a $180 el kilo', { price: D(180), soldByWeight: true }, { weightQuantity: 0.5 }, [90, 5, 85]],
  ])('%s: el renglón, su fila en pesos y un uso', async (_n, delCatalogo, linea, [bruto, rebaja, total]) => {
    conProducto(delCatalogo)
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', ...linea, autoDiscount: menos10() }])

    const [renglon] = renglones()
    expect([renglon.total, renglon.discountAmount].map(Number)).toEqual([bruto, rebaja])
    expect([renglon.appliedDiscountId, renglon.isCortesia ?? false]).toEqual(['auto-1', false])
    expect([orden().subtotal, orden().discountAmount, orden().total].map(Number)).toEqual([bruto, rebaja, total])
    expect(filas()).toMatchObject([
      { discountId: 'auto-1', type: 'FIXED_AMOUNT', value: 10, isAutomatic: true, isComp: false, appliedToItemIds: [renglon.id] },
    ])
    expect(Number(filas()[0].amount)).toBe(rebaja)
    expect(usos()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    expect(rastros()).toEqual([])
  })

  // 1.005 × 1000 = 1004.9999999999999: sin redondear a gramos, el cliente pagaría un centavo de más.
  it('1.005 kg a $180 el kilo con «$5 menos»: rebaja $5.03, no $5.02', async () => {
    enLaBase = [deHoy({ type: 'FIXED_AMOUNT', value: D(5) })]
    conProducto({ price: D(180), soldByWeight: true })
    const autoDiscount = auto({ value: undefined, montoCents: 500 })
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', weightQuantity: 1.005, autoDiscount }])
    expect([orden().subtotal, orden().discountAmount, orden().total].map(Number)).toEqual([180.9, 5.03, 175.87])
    expect([renglones()[0].discountAmount, filas()[0].amount].map(Number)).toEqual([5.03, 5.03])
  })

  it('junto a otro importe: el de $8 queda en $0.00, el importe libre no lleva nada y se cobra completo', async () => {
    conProducto({ price: D(8) })
    await vender([
      { productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: menos10() },
      { name: 'Otro importe', unitPrice: 2000, quantity: 1, externalId: 'e2', autoDiscount: menos10() },
    ])
    expect(renglones().map((r: any) => [Number(r.total), Number(r.discountAmount)])).toEqual([
      [8, 8],
      [20, 0],
    ])
    expect(Number(orden().total)).toBe(20)
    expect(filas()).toHaveLength(1)
  })
})

describe('🔴 hz:2eb4740a:D14 · el descuento de un grupo de clientes', () => {
  const delGrupo = (rebaja: Partial<ReglaDeCaja>) => auto({ value: undefined, customerGroupId: 'grupo-a', requiere: ['GRUPO'], ...rebaja })
  const suGrupo = prismaMock.customer.findFirst as jest.Mock
  const renglon = (rebaja: Partial<ReglaDeCaja>) => ({ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: delGrupo(rebaja) })
  const enLaBaseDelGrupo = (cambio: object = {}) => [
    deHoy({ value: D(30), customerGroupId: 'grupo-a', customerGroup: { active: true }, ...cambio }),
  ]
  beforeEach(() => {
    enLaBase = enLaBaseDelGrupo()
    prismaMock.customer.findUnique.mockResolvedValue({ id: 'cliente-1', venueId: 'venue-1', firstName: 'Ana', active: true })
    suGrupo.mockReset().mockResolvedValue({ customerGroup: { id: 'grupo-a' }, juntadaCon: null })
  })

  describe.each([
    ['en línea', {}],
    ['de la cola sin red', { isOfflineReplay: true }],
  ])('%s', (_c, camino) => {
    it.each<[string, Partial<ReglaDeCaja>, object, object, number]>([
      ['30 %', { porcentaje: 30 }, {}, { type: 'PERCENTAGE', value: 30 }, 15],
      ['$10 por pieza', { montoCents: 1000 }, { type: 'FIXED_AMOUNT', value: D(10) }, { type: 'FIXED_AMOUNT', value: 10 }, 10],
    ])('%s, y la clienta es del grupo: su fila con nombre y rebaja, sin rastro', async (_n, rebaja, cambio, fila, pesos) => {
      enLaBase = enLaBaseDelGrupo(cambio)
      await vender([renglon(rebaja)], { customerId: ' cliente-1 ', ...camino })
      expect([Number(renglones()[0].discountAmount), renglones()[0].appliedDiscountId, Number(orden().total)]).toEqual([
        pesos,
        'auto-1',
        50 - pesos,
      ])
      expect(filas()).toMatchObject([{ discountId: 'auto-1', name: 'Tardes de café', isAutomatic: true, ...fila }])
      expect(suGrupo).toHaveBeenCalledTimes(1)
      expect(suGrupo.mock.calls[0][0].where).toEqual({ id: 'cliente-1', venueId: 'venue-1' })
      expect(rastros()).toEqual([])
    })

    it.each([
      ['la clienta es de otro grupo', { customerId: 'cliente-1' }],
      ['la venta no tiene cliente', {}],
    ])('%s: entra igual lo que vio, y queda dicho', async (_n, venta) => {
      suGrupo.mockResolvedValue({ customerGroup: { id: 'grupo-b' }, juntadaCon: null })
      await vender([renglon({ porcentaje: 30 })], { ...venta, ...camino })
      expect(Number(orden().total)).toBe(35)
      expect(rastros().map(r => r.data.renglones)).toMatchObject([[{ motivo: 'CLIENTE_NO_ES_DEL_GRUPO', value: 30, pesos: 15 }]])
    })
  })

  it('sin ningún automático no pregunta por el grupo', async () => {
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1' }], { customerId: 'cliente-1' })
    expect(suGrupo).not.toHaveBeenCalled()
  })
})

describe('🔴 hz:2eb4740a:D14 · lo que cada producto recuerda: qué le quitaron a mano y cuándo se agregó', () => {
  const recuerdan = () => renglones().map((r: any) => [r.automaticosQuitados ?? [], r.agregadoEn ?? null])
  const cafe = (externalId: string, extra: object = {}) => ({ productId: 'prod-1', quantity: 1, externalId, ...extra })
  const seis58 = new Date(Date.now() - 180_000)

  it('«Pagar después» desde Cobrar guarda los dos, lleve o no descuento; sin hora, la de su descuento', async () => {
    const suyo = auto()
    await vender([
      cafe('e1', { addedAt: seis58.toISOString(), removedAutoDiscounts: ['HF', 'HF'] }),
      cafe('e2', { autoDiscount: suyo }),
      { name: 'Otro importe', unitPrice: 2000, quantity: 1, externalId: 'e3', addedAt: seis58.toISOString() },
    ])
    expect(recuerdan()).toEqual([
      [['HF'], seis58],
      [[], new Date(suyo.addedAt)],
      [[], seis58],
    ])
  })

  it('de la cola, la hora no pasa de cuando llegó; basura o nada: la venta entra sin ellos', async () => {
    const antes = Date.now()
    await vender(
      [
        cafe('e1', { addedAt: new Date(antes + 3_600_000).toISOString(), removedAutoDiscounts: ['HF'] }),
        cafe('e2', { addedAt: 5, removedAutoDiscounts: 'HF' }),
        cafe('e3'),
      ],
      { isOfflineReplay: true, createdAtLocal: antes - 60_000 },
    )
    const [[quitado, llegada], ...sinNada] = recuerdan()
    expect(quitado).toEqual(['HF'])
    expect(llegada.getTime()).toBeGreaterThanOrEqual(antes)
    expect(llegada.getTime()).toBeLessThanOrEqual(Date.now())
    expect(sinNada).toEqual([
      [[], null],
      [[], null],
    ])
  })

  it('sin ellos, el renglón se escribe como siempre', async () => {
    await vender([cafe('e1')])
    expect(renglones()[0]).not.toHaveProperty('automaticosQuitados')
    expect(renglones()[0]).not.toHaveProperty('agregadoEn')
  })
})

describe('🔴 la firma que no es nuestra', () => {
  const ajena = () => ({ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: auto({}, 'venue-2') })

  it.each([
    ['de otro negocio', () => ajena()],
    ['mal formada', () => ({ ...ajena(), autoDiscount: 'x' })],
  ])('en línea, %s ⇒ 400 y no se escribe nada', async (_n, renglon) => {
    await expect(vender([renglon()], { externalId: 'venta-1' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'AUTO_DISCOUNT_INVALIDO',
      message: 'Un descuento de esta venta no se pudo comprobar. Quítalo y vuelve a cobrar.',
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('de la cola: la venta entra completa, sin descuento y con rastro', async () => {
    await vender([ajena(), { productId: 'prod-1', quantity: 1, externalId: 'e2', autoDiscount: auto() }], {
      isOfflineReplay: true,
      performedBy: 'quien-subio',
    })
    expect(renglones().map((r: any) => [Number(r.discountAmount), r.appliedDiscountId])).toEqual([
      [0, null],
      [10, 'auto-1'],
    ])
    expect(Number(orden().total)).toBe(90)
    expect(filas()).toHaveLength(1)
    expect(rastros()).toHaveLength(1)
    expect(rastros()[0]).toMatchObject({ entityId: 'order-1', venueId: 'venue-1', staffId: 'staff-1' })
    expect(rastros()[0].data).toMatchObject({
      enLaCola: true,
      subidaPor: 'quien-subio',
      renglones: [{ itemId: renglones()[0].id, motivo: 'FIRMA', pesos: 0 }],
    })
  })
})

it.each([
  ['sin hora', undefined],
  ['con una hora que no es texto', 123],
])('%s, cuenta la de la venta: la que el aparato guardó al vender sin red', async (_n, addedAt: any) => {
  const vendida = Date.now() - 30 * 60_000
  const sinHora = { firma: auto().firma, addedAt }
  enLaBase = [] // borrado: deja rastro, y el rastro dice la hora
  await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: sinHora }], {
    isOfflineReplay: true,
    createdAtLocal: vendida,
  })
  expect(rastros()[0].data.renglones[0]).toMatchObject({ addedAt: new Date(vendida).toISOString() })
})

describe('🔴 lo demás no cambia', () => {
  const construir = (items: any[], autoridad: object = {}) =>
    buildOrderItemsData('venue-1', items, undefined, { horaDeLaVenta: new Date(), rechazarSiNoSeReconoce: true }, prismaMock as any, {
      canCompItems: true,
      performedBy: 'staff-1',
      aprobacionDelDescuento: {},
      ...autoridad,
    })
  /** Sin el id que nace en cada llamada. */
  const sinIds = (r: any) =>
    JSON.parse(
      JSON.stringify({ ...r, ajustesDePrecio: r.ajustesDePrecio.map((a: any) => a.pesos) }, (k, v) =>
        k === 'id' && CUID_V1.test(v) ? undefined : v,
      ),
    )

  it.each([
    ['un descuento a mano', { productId: 'prod-1', discountId: 'mano-1' }],
    ['una cortesía', { productId: 'prod-1', isCortesia: true, cortesiaReason: 'x' }],
    ['un «Ajuste de precio»', { productId: 'prod-1', adjustedUnitPrice: 4000 }],
    ['«Otro importe»', { name: 'Otro importe', unitPrice: 5000 }],
  ])('con %s manda lo otro: igual que sin `autoDiscount`, aunque la firma no sea nuestra', async (_n, renglon) => {
    enLaBase = [deHoy(), deHoy({ id: 'mano-1', name: 'A mano', value: D(10), autoApplyInPos: false })]
    // Con su hora propia: sin ella el renglón toma la de `autoDiscount` (hz:2eb4740a:D14), y aquí se compara todo lo demás.
    const item = { quantity: 1, externalId: 'e1', addedAt: new Date().toISOString(), ...renglon }
    const sin = await construir([item])
    expect(sinIds(await construir([{ ...item, autoDiscount: auto() }]))).toEqual(sinIds(sin))
    expect(sinIds(await construir([{ ...item, autoDiscount: 'x' }]))).toEqual(sinIds(sin))
    expect(sin.automaticos).toEqual([])
  })

  it('una venta sin `autoDiscount` (o en `null`) no lee la zona ni toma descuentos, y sus renglones no llevan id propio', async () => {
    await vender([{ productId: 'prod-1', quantity: 1, externalId: 'e1', autoDiscount: null }])
    expect(renglones()[0]).not.toHaveProperty('id')
    expect(renglones()[0]).toMatchObject({ appliedDiscountId: null })
    expect(consultas().some((q: string) => q.includes('KEY SHARE'))).toBe(false)
    expect(prismaMock.venue.findUnique.mock.calls.filter((c: any[]) => c[0].select?.timezone)).toEqual([])
    expect(prismaMock.discount.findMany).not.toHaveBeenCalled()
    expect([filas(), usos(), rastros()]).toEqual([[], [], []])
  })

  it('el renglón que vio el cliente se compara con el automático ya puesto', async () => {
    const con = (displayedLineTotal: number) =>
      buildOrderItemsData(
        'venue-1',
        [{ productId: 'prod-1', quantity: 1, externalId: 'e1', displayedLineTotal, autoDiscount: auto() }],
        undefined,
        { horaDeLaVenta: new Date(), rechazarSiNoSeReconoce: true, revisaPorRenglon: true },
        prismaMock as any,
      )
    expect((await con(4000)).renglonesDistintos).toEqual([])
    expect((await con(5000)).renglonesDistintos).toEqual([{ externalId: 'e1', vistoCents: 5000, valoradoCents: 4000 }])
  })
})
