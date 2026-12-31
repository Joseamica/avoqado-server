/**
 * 🔴 DINERO (hz:2eb4740a:D13) · «Cobrar» de la terminal (`POST /tpv/…/orders/with-items`) con un descuento que ella puso sola: qué se guarda,
 * qué la rechaza, y que sin `autoDiscount` se escriba EXACTAMENTE lo de siempre. El cuerpo pasa por el esquema de la ruta: Zod tira en
 * silencio lo que no declara. Los cruces, contra Postgres: `automaticoEnLaTerminal.integration.test.ts`.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({ debeMarcarCocina: jest.fn().mockResolvedValue(false) }))

import { Prisma } from '@prisma/client'

import { createOrderWithItemsSchema } from '@/schemas/tpv.schema'
import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import { createOrderWithItems } from '@/services/tpv/order.tpv.service'
import { prismaMock } from '../../../__helpers__/setup'

const D = (n: number) => new Prisma.Decimal(n)
const id = (nombre: string) => `c${nombre}`.padEnd(25, '0')
const [VENUE, STAFF, CAFE, GALLETA, AUTO, OTRO, CUENTA, A_MANO] = [
  'venue',
  'staff',
  'cafe',
  'galleta',
  'auto',
  'otro',
  'cuenta',
  'mano',
].map(id)

const REGLA: ReglaDeCaja = {
  id: AUTO,
  name: 'Tardes',
  value: 20,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const auto = (cambio: Partial<ReglaDeCaja> = {}, venueId = VENUE) => ({
  firma: firmarReglaDeCaja(venueId, { ...REGLA, ...cambio }, new Date(Date.now() - 3_600_000)),
  addedAt: new Date().toISOString(),
})
const descuento = (cambio: object = {}) => ({
  ...REGLA,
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
  currentUses: 0,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
  requiresApproval: false,
  compReason: null,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  ...cambio,
})
const producto = (productId: string, price: number) => ({
  id: productId,
  name: productId,
  sku: null,
  price: D(price),
  categoryId: 'cat',
  category: { name: 'Barra' },
})

let catalogo: any[]
/** Todo lo que se escribe, en su orden. */
let escrito: Array<[string, any]>
let tx: any

beforeEach(() => {
  jest.clearAllMocks()
  catalogo = [
    descuento(),
    descuento({ id: OTRO, name: 'Diez', value: D(10) }),
    descuento({ id: CUENTA, name: 'Vecinos', value: D(10), scope: 'ORDER', autoApplyInPos: false }),
    descuento({ id: A_MANO, name: 'A mano', value: D(10), autoApplyInPos: false }),
  ]
  escrito = []
  const cuantos: Record<string, number> = {}
  const crear = (tabla: string) =>
    jest.fn(async ({ data }: any) => {
      escrito.push([tabla, data])
      return { ...data, id: `${tabla}-${(cuantos[tabla] = (cuantos[tabla] ?? 0) + 1)}`, orderNumber: 'ORD-1' }
    })
  const deLaTabla = (tabla: string) => escrito.filter(([t]) => t === tabla).map(([, data], i) => ({ ...data, id: `${tabla}-${i + 1}` }))
  tx = {
    ...prismaMock,
    $queryRaw: jest.fn(async (sql: any) => {
      if (!String(sql?.raw ?? sql?.sql ?? '').includes('FOR KEY SHARE')) return []
      escrito.push(['que no los borren', null])
      return catalogo.map(d => ({ id: d.id }))
    }),
    order: { ...prismaMock.order, create: crear('order') },
    orderItem: { ...prismaMock.orderItem, create: crear('renglón'), findMany: jest.fn(async () => deLaTabla('renglón')) },
    orderDiscount: {
      ...prismaMock.orderDiscount,
      create: crear('fila'),
      findMany: jest.fn(async () => deLaTabla('fila')),
      update: jest.fn(async () => ({})),
    },
    discount: {
      ...prismaMock.discount,
      updateMany: jest.fn(async (q: any) => {
        escrito.push(['usos', q])
        return { count: 1 }
      }),
    },
    orderAction: { create: crear('acción') },
    payment: { ...prismaMock.payment, create: crear('pago') },
    paymentAllocation: { create: crear('asignación') },
    activityLog: { create: crear('bitácora') },
  }
  prismaMock.$transaction.mockImplementation(async (cuerpo: any) => cuerpo(tx))
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.findUniqueOrThrow.mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1', table: null, items: [], payments: [] } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ id: 'sv-1', active: true, staff: { id: STAFF, active: true } } as any)
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
  prismaMock.terminal.findFirst.mockResolvedValue({ id: 'terminal-1' } as any)
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.modifier.findMany.mockResolvedValue([])
  const productos = [producto(CAFE, 50), producto(GALLETA, 1)]
  prismaMock.product.findMany.mockImplementation((async ({ where }: any) => productos.filter(p => where.id.in.includes(p.id))) as any)
  prismaMock.discount.findMany.mockImplementation((async ({ where }: any) => catalogo.filter(d => where.id.in.includes(d.id))) as any)
})

/** Lo que manda la terminal, por el esquema de su ruta. */
function vender(items: object[], subtotal: number, total: number, mas: object = {}) {
  const { body } = createOrderWithItemsSchema.parse({
    params: { venueId: VENUE },
    body: { staffId: STAFF, items: items.map(i => ({ quantity: 1, ...i })), taxAmount: 0, subtotal, total, discount: 0, ...mas },
  })
  return createOrderWithItems(VENUE, { ...body, performedBy: STAFF, deviceSerialNumber: 'SERIE-1' } as any)
}
const cafe = (autoDiscount?: unknown, mas: object = {}) => ({ productId: CAFE, autoDiscount, ...mas })
const datos = (tabla: string) => escrito.filter(([t]) => t === tabla).map(([, data]) => data)
const cabecera = () => {
  const [o] = datos('order')
  return [o.subtotal, o.discountAmount, o.total].map(Number)
}
const renglones = () => datos('renglón').map(r => [Number(r.total), Number(r.discountAmount), r.appliedDiscountId])
const filas = () => datos('fila').map(f => [f.discountId, Number(f.amount), f.isAutomatic === true])
const usos = () => datos('usos')
const UN_USO = (...ids: string[]) => [{ where: { id: { in: ids } }, data: { currentUses: { increment: 1 } } }]

describe('🔴 lo que se guarda', () => {
  it('café de $50 con 20 %: bruto en el renglón, su rebaja, su liga, su fila y su uso; el descuento se toma antes de escribirlo', async () => {
    await vender([cafe(auto())], 50, 40)
    expect(cabecera()).toEqual([50, 10, 40])
    expect(renglones()).toEqual([[50, 10, AUTO]])
    expect(datos('fila')).toMatchObject([
      {
        discountId: AUTO,
        name: 'Tardes',
        type: 'PERCENTAGE',
        isAutomatic: true,
        isManual: false,
        appliedById: null,
        appliedToItemIds: ['renglón-1'],
      },
    ])
    expect([datos('fila')[0].value, datos('fila')[0].amount].map(Number)).toEqual([20, 10])
    expect(usos()).toEqual(UN_USO(AUTO))
    expect(tx.orderDiscount.findMany).toHaveBeenCalled() // su reparto
    expect(escrito.map(([tabla]) => tabla)).toEqual(['order', 'que no los borren', 'renglón', 'fila', 'usos'])
  })

  it('más un 10 % de toda la cuenta: pega sobre los $40 que quedan', async () => {
    await vender([cafe(auto())], 50, 36, { orderDiscountId: CUENTA, discount: 4 })
    expect(cabecera()).toEqual([50, 14, 36])
    expect(filas()).toEqual([
      [AUTO, 10, true],
      [CUENTA, 4, false],
    ])
    expect(usos()).toEqual(UN_USO(AUTO, CUENTA))
  })

  it('dos renglones con la misma regla: dos filas y un solo uso', async () => {
    await vender([cafe(auto()), cafe(auto())], 100, 80)
    expect(filas()).toEqual([
      [AUTO, 10, true],
      [AUTO, 10, true],
    ])
    expect(usos()).toEqual(UN_USO(AUTO))
  })

  it('el mismo descuento también puesto a mano en la cuenta: dos filas y un solo uso', async () => {
    await vender([cafe(auto())], 50, 32, { orderDiscountId: AUTO, discount: 8 })
    expect(filas()).toEqual([
      [AUTO, 10, true],
      [AUTO, 8, false],
    ])
    expect(usos()).toEqual(UN_USO(AUTO))
  })

  it('$1.00 con 99.5 % queda en $0.00: nace pagada, con su fila, y no es una cortesía', async () => {
    catalogo = [descuento({ value: D(99.5) })]
    await vender([{ productId: GALLETA, autoDiscount: auto({ value: 99.5 }) }], 1, 0)
    expect(datos('order')[0]).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    expect(renglones()).toEqual([[1, 1, AUTO]])
    expect(datos('renglón')[0]).toMatchObject({ isCortesia: false, cortesiaReason: null })
    expect(filas()).toEqual([[AUTO, 1, true]])
    expect(datos('pago')).toMatchObject([{ amount: 0, method: 'OTHER' }])
    expect(datos('acción')).toEqual([])
  })

  it('una rebaja de $0.00 no deja liga, fila ni uso', async () => {
    catalogo = [descuento({ value: D(0.01) })]
    await vender([{ productId: GALLETA, autoDiscount: auto({ value: 0.01 }) }], 1, 1)
    expect(renglones()).toEqual([[1, 0, null]])
    expect(escrito.map(([tabla]) => tabla)).toEqual(['order', 'renglón'])
  })
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza', () => {
  const menos10 = () => auto({ value: undefined, montoCents: 1000 })
  const EXTRA = id('extra')
  const deLaTienda = (cambio: object) => prismaMock.product.findMany.mockResolvedValue([{ ...producto(CAFE, 8), ...cambio }] as any)
  beforeEach(() => {
    catalogo = [descuento({ type: 'FIXED_AMOUNT', value: D(10) })]
    prismaMock.modifier.findMany.mockResolvedValue([{ id: EXTRA, name: 'Leche de avena', price: D(5) }] as any)
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Aquí nadie trae el permiso de dar cortesías.
  it.each([
    ['tres cafés de $50', { price: D(50) }, { quantity: 3 }, [150, 30, 120]],
    ['uno de $8, que queda en $0.00', {}, {}, [8, 8, 0]],
    ['uno de $8 con un extra de $5', {}, { modifierIds: [EXTRA] }, [13, 10, 3]],
  ])('%s: el renglón, su fila en pesos y un uso', async (_n, delCatalogo, linea, [bruto, rebaja, total]) => {
    deLaTienda(delCatalogo)
    await vender([cafe(menos10(), linea)], bruto, total)
    expect(cabecera()).toEqual([bruto, rebaja, total])
    expect(renglones()).toEqual([[bruto, rebaja, AUTO]])
    expect(datos('fila')).toMatchObject([{ type: 'FIXED_AMOUNT', isAutomatic: true, isComp: false, appliedToItemIds: ['renglón-1'] }])
    expect([datos('fila')[0].value, datos('fila')[0].amount].map(Number)).toEqual([10, rebaja])
    expect(usos()).toEqual(UN_USO(AUTO))
    expect(datos('bitácora')).toEqual([])
    // En $0.00 nace pagada, como cualquier venta de $0, y no es una cortesía.
    expect(datos('order')[0]).toMatchObject(total === 0 ? { status: 'COMPLETED', paymentStatus: 'PAID' } : { paymentStatus: 'PENDING' })
    expect([datos('renglón')[0].isCortesia, datos('acción')]).toEqual([false, []])
  })

  it('junto a otro importe: el de $8 queda en $0.00, el importe libre no lleva nada y se cobra completo', async () => {
    deLaTienda({})
    await vender([cafe(menos10()), { name: 'Otro importe', unitPrice: 20, autoDiscount: menos10() }], 28, 20)
    expect(renglones()).toEqual([
      [8, 8, AUTO],
      [20, 0, null],
    ])
    expect([cabecera(), filas()]).toEqual([[28, 8, 20], [[AUTO, 8, true]]])
    expect(datos('order')[0]).toMatchObject({ paymentStatus: 'PENDING' })
  })

  it('lo que se vende por peso se sigue rechazando, aunque traiga su descuento', async () => {
    deLaTienda({ soldByWeight: true })
    await expect(vender([cafe(menos10())], 8, 0)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('por peso') })
    expect(escrito).toEqual([])
  })
})

describe('🔴 hz:2eb4740a:D14 · el descuento de un grupo de clientes', () => {
  const [CLIENTA, GRUPO] = ['clienta', 'grupo'].map(id)
  const delGrupo = (rebaja: Partial<ReglaDeCaja>) => auto({ value: undefined, customerGroupId: GRUPO, requiere: ['GRUPO'], ...rebaja })
  const suGrupo = prismaMock.customer.findFirst as jest.Mock
  const deHoy = (cambio: object = {}) => descuento({ value: D(30), customerGroupId: GRUPO, customerGroup: { active: true }, ...cambio })
  beforeEach(() => {
    catalogo = [deHoy()]
    suGrupo.mockReset().mockResolvedValue({ customerGroup: { id: GRUPO }, juntadaCon: null })
  })

  it.each<[string, Partial<ReglaDeCaja>, object, object, number]>([
    ['30 %', { porcentaje: 30 }, {}, { type: 'PERCENTAGE' }, 15],
    ['$10 por pieza', { montoCents: 1000 }, { type: 'FIXED_AMOUNT', value: D(10) }, { type: 'FIXED_AMOUNT' }, 10],
  ])('%s, y la clienta es del grupo: su fila con nombre y rebaja, sin rastro', async (_n, rebaja, cambio, fila, pesos) => {
    catalogo = [deHoy(cambio)]
    await vender([cafe(delGrupo(rebaja))], 50, 50 - pesos, { customerId: CLIENTA })
    expect(renglones()).toEqual([[50, pesos, AUTO]])
    expect(datos('fila')).toMatchObject([{ discountId: AUTO, name: 'Tardes', isAutomatic: true, ...fila }])
    expect(suGrupo).toHaveBeenCalledTimes(1)
    expect(suGrupo.mock.calls[0][0].where).toEqual({ id: CLIENTA, venueId: VENUE })
    expect(datos('bitácora')).toEqual([])
  })

  it.each([
    ['la clienta es de otro grupo', { customerId: CLIENTA }],
    ['la venta no tiene cliente', {}],
  ])('%s: entra igual lo que vio, y queda dicho', async (_n, venta) => {
    suGrupo.mockResolvedValue({ customerGroup: { id: OTRO }, juntadaCon: null })
    await vender([cafe(delGrupo({ porcentaje: 30 }))], 50, 35, venta)
    expect(cabecera()).toEqual([50, 15, 35])
    expect(datos('bitácora')).toMatchObject([{ data: { renglones: [{ motivo: 'CLIENTE_NO_ES_DEL_GRUPO', value: 30, pesos: 15 }] } }])
  })

  it('sin ningún automático no pregunta por el grupo', async () => {
    await vender([cafe()], 50, 50, { customerId: CLIENTA })
    expect(suGrupo).not.toHaveBeenCalled()
  })
})

describe('🔴 hz:2eb4740a:D14 · lo que cada producto recuerda: qué le quitaron a mano y cuándo se agregó', () => {
  const recuerdan = () => datos('renglón').map(r => [r.automaticosQuitados ?? [], r.agregadoEn ?? null])

  it('«Pagar después» desde Cobrar guarda los dos, lleve o no descuento; sin hora, la de su descuento', async () => {
    const seis58 = new Date(Date.now() - 180_000)
    const suyo = auto()
    await vender([cafe(undefined, { addedAt: seis58.toISOString(), removedAutoDiscounts: ['HF', 'HF'] }), cafe(suyo)], 100, 90)
    expect(recuerdan()).toEqual([
      [['HF'], seis58],
      [[], new Date(suyo.addedAt)],
    ])
  })

  it('basura: la venta entra completa y sin nada; una hora del futuro queda en la llegada', async () => {
    const antes = Date.now()
    await vender(
      [
        cafe(undefined, { addedAt: 'ayer', removedAutoDiscounts: Array.from({ length: 21 }, (_, i) => `d${i}`) }),
        cafe(undefined, { addedAt: new Date(antes + 3_600_000).toISOString(), removedAutoDiscounts: ['x'.repeat(41)] }),
      ],
      100,
      100,
    )
    const [[deBasura, sinHora], [largo, llegada]] = recuerdan()
    expect([deBasura, sinHora, largo]).toEqual([[], null, []])
    expect(llegada.getTime()).toBeGreaterThanOrEqual(antes)
    expect(llegada.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('los dos campos no cambian cuál venta es: la misma llave regresa la que ya estaba', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ id: 'la-que-ya-estaba' } as any)
    prismaMock.order.findUniqueOrThrow.mockImplementation((async ({ where }: any) => ({
      ...where,
      table: null,
      items: [],
      payments: [],
    })) as any)
    const conCampos = cafe(undefined, { addedAt: new Date().toISOString(), removedAutoDiscounts: ['HF'] })
    for (const item of [cafe(), conCampos]) expect((await vender([item], 50, 50, { externalId: 'llave-1' })).id).toBe('la-que-ya-estaba')
    expect(escrito).toEqual([])
  })
})

describe('🔴 lo que hoy no cuadra', () => {
  it.each([
    ['lo cambió', { value: D(10), name: 'Otro' }],
    ['lo apagó', { active: false }],
  ])('el dueño %s: entra lo firmado y queda dicho, con la terminal que lo mandó', async (_n, cambio) => {
    catalogo = [descuento(cambio)]
    await vender([cafe(auto())], 50, 40)
    expect(cabecera()).toEqual([50, 10, 40])
    expect(datos('fila')).toMatchObject([{ discountId: AUTO, name: 'Tardes' }])
    expect(datos('bitácora')).toMatchObject([
      {
        action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED',
        staffId: STAFF,
        entityId: 'order-1',
        data: {
          source: 'TPV',
          enLaCola: false,
          terminalId: 'terminal-1',
          renglones: [{ itemId: 'renglón-1', motivo: 'DESCUENTO_CAMBIO', pesos: 10 }],
        },
      },
    ])
  })

  it('una firma alterada o ajena: 400 y no se escribe nada', async () => {
    const buena = auto()
    for (const mala of [{ ...buena, firma: `${buena.firma.slice(0, -4)}AAAA` }, auto({}, 'otro-negocio'), 'x'])
      await expect(vender([cafe(auto()), cafe(mala)], 100, 80)).rejects.toMatchObject({ statusCode: 400, code: 'AUTO_DISCOUNT_INVALIDO' })
    expect(escrito).toEqual([])
  })

  it('y si esa venta ya se había creado con la misma llave, regresa ésa en vez del 400', async () => {
    prismaMock.order.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'la-que-ya-estaba' } as any)
    prismaMock.order.findUniqueOrThrow.mockImplementation((async ({ where }: any) => ({
      ...where,
      table: null,
      items: [],
      payments: [],
    })) as any)
    expect((await vender([cafe('x')], 50, 50, { externalId: 'llave-1' })).id).toBe('la-que-ya-estaba')
    expect(escrito).toEqual([])
  })
})

describe('lo que no cambia', () => {
  it('cortesía, descuento elegido a mano e importe libre: su `autoDiscount` se ignora, aunque la firma sea mala', async () => {
    const items = [
      cafe('x', { isCortesia: true, cortesiaReason: 'Invitación' }),
      cafe('x', { itemDiscountId: A_MANO }),
      { name: 'Otro importe', unitPrice: 50, autoDiscount: auto() },
    ]
    await vender(items, 150, 95)
    expect(renglones()).toEqual([
      [50, 50, null],
      [50, 5, A_MANO],
      [50, 0, null],
    ])
    expect(filas()).toEqual([
      [undefined, 50, false],
      [A_MANO, 5, false],
    ])
    expect(usos()).toEqual(UN_USO(A_MANO))
  })

  it('sin `autoDiscount` se escribe lo de siempre, y no pregunta de más', async () => {
    const deSiempre = [cafe(undefined, { itemDiscountId: A_MANO }), cafe(undefined, { notes: 'sin azúcar' })]
    await vender(deSiempre, 100, 85.5, { orderDiscountId: CUENTA, discount: 9.5 })
    expect(JSON.parse(JSON.stringify(escrito))).toEqual(FOTO)
    expect(prismaMock.discount.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })
})

/** Lo que escribía esa venta ANTES de que `with-items` conociera el campo (tomado de `8740aa8826`). */
const FOTO = [
  [
    'order',
    {
      venueId: 'cvenue0000000000000000000',
      tableId: null,
      customerId: null,
      covers: 1,
      externalId: null,
      servedById: 'cstaff0000000000000000000',
      createdById: 'cstaff0000000000000000000',
      terminalId: 'terminal-1',
      payLater: null,
      shiftId: null,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      kitchenStatus: 'PENDING',
      type: 'TAKEOUT',
      source: 'TPV',
      subtotal: '100',
      discountAmount: '14.5',
      taxAmount: 0,
      contratoDePrecio: 'IVA_INCLUIDO',
      tipAmount: 0,
      total: '85.5',
      paidAmount: 0,
      remainingBalance: '85.5',
      completedAt: null,
      specialRequests: null,
      version: 1,
    },
  ],
  [
    'renglón',
    {
      orderId: 'order-1',
      productId: 'ccafe00000000000000000000',
      productName: 'ccafe00000000000000000000',
      productSku: null,
      categoryName: 'Barra',
      quantity: 1,
      unitPrice: '50',
      discountAmount: '5',
      taxAmount: 0,
      total: '50',
      isCortesia: false,
      cortesiaReason: null,
      appliedDiscountId: 'cmano00000000000000000000',
      notes: null,
      modifiers: { create: [] },
    },
  ],
  [
    'renglón',
    {
      orderId: 'order-1',
      productId: 'ccafe00000000000000000000',
      productName: 'ccafe00000000000000000000',
      productSku: null,
      categoryName: 'Barra',
      quantity: 1,
      unitPrice: '50',
      discountAmount: '0',
      taxAmount: 0,
      total: '50',
      isCortesia: false,
      cortesiaReason: null,
      appliedDiscountId: null,
      notes: 'sin azúcar',
      modifiers: { create: [] },
    },
  ],
  [
    'fila',
    {
      orderId: 'order-1',
      discountId: 'cmano00000000000000000000',
      type: 'PERCENTAGE',
      name: 'A mano',
      value: '10',
      amount: '5',
      taxReduction: 0,
      isComp: false,
      isManual: true,
      compReason: null,
      appliedById: 'sv-1',
      appliedToItemIds: ['renglón-1'],
      reparto: {
        v: 1,
        alcance: 'DIRIGIDO',
        conPromociones: null,
        espejo: true,
        renglones: { 'renglón-1': 500 },
        descuentoId: 'cmano00000000000000000000',
      },
    },
  ],
  [
    'fila',
    {
      orderId: 'order-1',
      discountId: 'ccuenta000000000000000000',
      type: 'PERCENTAGE',
      name: 'Vecinos',
      value: '10',
      amount: '9.5',
      taxReduction: 0,
      isComp: false,
      isManual: true,
      compReason: null,
      appliedById: 'sv-1',
      appliedToItemIds: ['renglón-1', 'renglón-2'],
      reparto: {
        v: 1,
        alcance: 'CUENTA',
        conPromociones: false,
        base: ['renglón-1', 'renglón-2'],
        espejo: false,
        renglones: {},
        sobreLoRebajado: true,
      },
    },
  ],
  ['usos', { where: { id: { in: ['cmano00000000000000000000', 'ccuenta000000000000000000'] } }, data: { currentUses: { increment: 1 } } }],
]
