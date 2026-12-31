/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · la ronda de Mesas con un descuento que la caja puso sola: qué renglones se juntan, qué se escribe y en qué
 * orden, y que una ronda sin `autoDiscount` escriba y pregunte EXACTAMENTE lo de siempre. Los cruces y el dinero completo, contra Postgres:
 * `automaticoEnMesas.integration.test.ts`.
 */
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({
  ...jest.requireActual('@/services/kds/kitchenDisplayStations'),
  debeMarcarCocina: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { addItemsToOrder as rutaDeLaTerminal } from '@/controllers/tpv/order.tpv.controller'
import { validateRequest } from '@/middlewares/validation'
import { runWithContext } from '@/observability/executionContext'
import { addOrderItemsSchema } from '@/schemas/tpv.schema'
import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import { addItemsToOrder, normalizeAddItems } from '@/services/tpv/order.tpv.service'
import { prismaMock } from '../../../__helpers__/setup'

const D = (n: number) => new Prisma.Decimal(n)
const VENUE = 'cvenue0000000000000000001'
const ORDEN = 'corden0000000000000000001'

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
  firma: firmarReglaDeCaja(venueId, { ...REGLA, ...cambio }, new Date(Date.now() - 3_600_000)),
  addedAt: new Date().toISOString(),
})
const deHoy = {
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
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
}

const cuenta = {
  id: ORDEN,
  venueId: VENUE,
  customerId: null as string | null,
  orderNumber: 'ORD-1',
  source: 'AVOQADO_ANDROID',
  version: 1,
  status: 'PENDING',
  paymentStatus: 'PENDING',
  subtotal: D(0),
  discountAmount: D(0),
  total: D(0),
  paidAmount: D(0),
  taxAmount: D(0),
  contratoDePrecio: 'IVA_INCLUIDO',
  items: [],
  table: { number: 1 },
}
const cafe = {
  id: 'cafe',
  name: 'Café',
  sku: 'CAF',
  price: D(100),
  categoryId: 'cat-1',
  soldByWeight: false,
  category: { name: 'Bebidas' },
}

let renglones: any[]
let filas: any[]
let pasos: string[]
let tx: any

beforeEach(() => {
  jest.clearAllMocks()
  renglones = []
  filas = []
  pasos = []
  tx = {
    $queryRaw: jest.fn(async (sql: any) => {
      const texto = Array.isArray(sql) ? sql.join('?') : String(sql?.sql ?? '')
      if (!texto.includes('FROM "Discount"')) return [{ id: ORDEN }]
      pasos.push(texto.includes('FOR KEY SHARE') ? 'que no los borren' : 'aparta el contador')
      return [{ id: 'auto-1', name: 'Tardes', currentUses: 0, maxTotalUses: null }]
    }),
    $executeRaw: jest.fn(async () => 1),
    venue: { findUnique: jest.fn(async () => ({ timezone: 'America/Mexico_City' })) },
    customer: { findFirst: jest.fn(async () => ({ customerGroup: { id: 'grupo-a' }, juntadaCon: null })) },
    order: {
      count: jest.fn(async () => 0),
      findUnique: jest.fn(async () => cuenta),
      findUniqueOrThrow: jest.fn(async () => ({ ...cuenta, items: renglones })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn(),
    },
    product: { findMany: jest.fn(async () => [cafe]) },
    modifier: { findMany: jest.fn(async () => []) },
    orderItem: {
      findMany: jest.fn(async ({ where }: any) => (where.externalId ? [] : renglones)),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        pasos.push('renglón')
        const nuevo = { id: `oi-${renglones.length}`, orderPromotionId: null, ...data, modifiers: [], product: { categoryId: 'cat-1' } }
        renglones.push(nuevo)
        return nuevo
      }),
    },
    orderDiscount: {
      findMany: jest.fn(async () => filas),
      create: jest.fn(async ({ data }: any) => {
        pasos.push('fila')
        const fila = { id: `od-${filas.length}`, ...data }
        filas.push(fila)
        return fila
      }),
      update: jest.fn(),
    },
    orderServiceCharge: { findMany: jest.fn(async () => []) },
    discount: { findMany: jest.fn(async () => [deHoy]), update: jest.fn() },
    activityLog: { create: jest.fn() },
  }
  prismaMock.$transaction.mockImplementation(async (cuerpo: any) => cuerpo(tx))
})

const cabecera = () => tx.order.updateMany.mock.calls.at(-1)[0].data
const totales = () => [cabecera().subtotal, cabecera().discountAmount, cabecera().total].map(Number)
const usosSumados = () => tx.discount.update.mock.calls.map(([c]: any) => [c.where.id, c.data])
const mandar = (items: any[], comoRonda = true) => addItemsToOrder(VENUE, ORDEN, items, 1, comoRonda)

describe('qué renglones se juntan', () => {
  const uno = auto()
  const linea = (autoDiscount?: unknown) =>
    ({ productId: 'cafe', quantity: 1, ...(autoDiscount === undefined ? {} : { autoDiscount }) }) as any

  it('dos iguales con la misma firma se juntan como hoy, y el automático viaja intacto', () => {
    const juntos = normalizeAddItems([linea(uno), linea({ ...uno, addedAt: undefined })])
    expect(juntos).toMatchObject([{ quantity: 2, autoDiscount: uno }])
  })

  it('con otra firma, sin firma o con una mal formada, cada quien en su renglón', () => {
    const otra = auto({ value: 10 })
    const separados = normalizeAddItems([linea(uno), linea(otra), linea(), linea(null), linea('x'), linea({ firma: 5 })])
    expect(separados.map(r => [r.quantity, r.autoDiscount])).toEqual([
      [1, uno],
      [1, otra],
      [2, undefined],
      [1, 'x'],
      [1, { firma: 5 }],
    ])
  })
})

describe('qué se escribe', () => {
  it('dos cafés de $100 con la misma firma: un renglón de 200 con 40, y el descuento se toma antes de escribir nada', async () => {
    await mandar([
      { productId: 'cafe', quantity: 1, autoDiscount: auto() },
      { productId: 'cafe', quantity: 1, autoDiscount: auto() },
    ])
    expect(renglones).toHaveLength(1)
    expect([Number(renglones[0].total), Number(renglones[0].discountAmount), renglones[0].appliedDiscountId]).toEqual([200, 40, 'auto-1'])
    expect(filas).toMatchObject([{ discountId: 'auto-1', isAutomatic: true, usoContado: true, appliedToItemIds: ['oi-0'] }])
    expect(usosSumados()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    // El candado que frena a otra mesa con el mismo descuento va al final, no mientras se escribe.
    expect(pasos.slice(0, 4)).toEqual(['que no los borren', 'renglón', 'fila', 'aparta el contador'])
    expect(totales()).toEqual([200, 40, 160])
    expect(tx.activityLog.create).not.toHaveBeenCalled()
  })

  it('una firma ajena en línea corta la ronda antes de escribir', async () => {
    await expect(mandar([{ productId: 'cafe', quantity: 1, autoDiscount: auto({}, 'otro') }])).rejects.toMatchObject({
      statusCode: 400,
      code: 'AUTO_DISCOUNT_INVALIDO',
    })
    expect(pasos).toEqual([])
    expect(tx.order.updateMany).not.toHaveBeenCalled()
  })
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza', () => {
  const menos10 = () => auto({ value: undefined, montoCents: 1000 })
  const loGuardado = () => renglones.map(r => [Number(r.total), Number(r.discountAmount), r.isCortesia ?? false])
  beforeEach(() => {
    tx.discount.findMany.mockResolvedValue([{ ...deHoy, type: 'FIXED_AMOUNT', value: D(10) }])
    tx.modifier.findMany.mockResolvedValue([{ id: 'avena', name: 'Leche de avena', price: D(5) }])
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Aquí nadie trae el permiso de dar cortesías.
  it.each([
    ['tres cafés de $50', { price: D(50) }, { quantity: 3 }, [150, 30, 120]],
    ['uno de $8, que queda en $0.00', { price: D(8) }, {}, [8, 8, 0]],
    ['uno de $8 con un extra de $5', { price: D(8) }, { modifierIds: ['avena'] }, [13, 10, 3]],
    ['medio kilo a $180 el kilo', { price: D(180), soldByWeight: true }, { weightQuantity: 0.5 }, [90, 5, 85]],
  ])('%s: el renglón, su fila en pesos y un uso', async (_n, delCatalogo, linea, [bruto, rebaja, total]) => {
    tx.product.findMany.mockResolvedValue([{ ...cafe, ...delCatalogo }])
    await mandar([{ productId: 'cafe', quantity: 1, ...linea, autoDiscount: menos10() }])
    expect(loGuardado()).toEqual([[bruto, rebaja, false]])
    expect(filas).toMatchObject([{ type: 'FIXED_AMOUNT', value: 10, isAutomatic: true, isComp: false, appliedToItemIds: ['oi-0'] }])
    expect(Number(filas[0].amount)).toBe(rebaja)
    expect(usosSumados()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    expect(totales()).toEqual([bruto, rebaja, total])
  })

  // 1.005 × 1000 = 1004.9999999999999: sin redondear a gramos, el cliente pagaría un centavo de más.
  it('1.005 kg a $180 el kilo con «$5 menos»: rebaja $5.03, no $5.02', async () => {
    tx.discount.findMany.mockResolvedValue([{ ...deHoy, type: 'FIXED_AMOUNT', value: D(5) }])
    tx.product.findMany.mockResolvedValue([{ ...cafe, price: D(180), soldByWeight: true }])
    await mandar([{ productId: 'cafe', quantity: 1, weightQuantity: 1.005, autoDiscount: auto({ value: undefined, montoCents: 500 }) }])
    expect([totales(), Number(filas[0].amount)]).toEqual([[180.9, 5.03, 175.87], 5.03])
  })

  it('junto a otro importe: el de $8 queda en $0.00, el importe libre no lleva nada y se debe completo', async () => {
    tx.product.findMany.mockResolvedValue([{ ...cafe, price: D(8) }])
    await mandar([
      { productId: 'cafe', quantity: 1, autoDiscount: menos10() },
      { customName: 'Descorche', customUnitPriceCents: 2000, quantity: 1, autoDiscount: menos10() },
    ])
    expect(loGuardado()).toEqual([
      [8, 8, false],
      [20, 0, false],
    ])
    expect([totales(), filas.length]).toEqual([[28, 8, 20], 1])
  })
})

describe('🔴 hz:2eb4740a:D14 · el descuento de un grupo de clientes', () => {
  const delGrupo = (rebaja: Partial<ReglaDeCaja>) => auto({ value: undefined, customerGroupId: 'grupo-a', requiere: ['GRUPO'], ...rebaja })
  const enLaBase = (cambio: object = {}) =>
    tx.discount.findMany.mockResolvedValue([
      { ...deHoy, value: D(30), customerGroupId: 'grupo-a', customerGroup: { active: true }, ...cambio },
    ])
  const deQuien = (customerId: string | null) => tx.order.findUnique.mockResolvedValue({ ...cuenta, customerId })
  beforeEach(() => {
    enLaBase()
    deQuien('cliente-1')
  })

  it.each<[string, Partial<ReglaDeCaja>, object, object, number]>([
    ['30 %', { porcentaje: 30 }, {}, { type: 'PERCENTAGE', value: 30 }, 30],
    ['$10 por pieza', { montoCents: 1000 }, { type: 'FIXED_AMOUNT', value: D(10) }, { type: 'FIXED_AMOUNT', value: 10 }, 10],
  ])('%s, y la mesa es de una clienta del grupo: su fila con nombre y rebaja, sin rastro', async (_n, rebaja, cambio, fila, pesos) => {
    enLaBase(cambio)
    await mandar([{ productId: 'cafe', quantity: 1, autoDiscount: delGrupo(rebaja) }])
    expect(filas).toMatchObject([{ discountId: 'auto-1', name: 'Tardes', isAutomatic: true, ...fila }])
    expect(totales()).toEqual([100, pesos, 100 - pesos])
    expect(tx.customer.findFirst).toHaveBeenCalledTimes(1)
    expect(tx.customer.findFirst.mock.calls[0][0].where).toEqual({ id: 'cliente-1', venueId: VENUE })
    expect(tx.activityLog.create).not.toHaveBeenCalled()
  })

  it.each([
    ['la clienta de la mesa es de otro grupo', 'cliente-1'],
    ['la mesa no tiene cliente', null],
  ])('%s: entra igual lo que vio, y queda dicho', async (_n, customerId) => {
    deQuien(customerId)
    tx.customer.findFirst.mockResolvedValue({ customerGroup: { id: 'grupo-b' }, juntadaCon: null })
    await mandar([{ productId: 'cafe', quantity: 1, autoDiscount: delGrupo({ porcentaje: 30 }) }])
    expect(totales()).toEqual([100, 30, 70])
    expect(tx.activityLog.create.mock.calls.map(([c]: any) => c.data)).toMatchObject([
      { action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED', data: { renglones: [{ motivo: 'CLIENTE_NO_ES_DEL_GRUPO', value: 30, pesos: 30 }] } },
    ])
  })
})

describe('🔴 hz:2eb4740a:D14 · lo que cada producto recuerda: qué le quitaron a mano y cuándo se agregó', () => {
  const hace = (minutos: number) => new Date(Date.now() - minutos * 60_000)
  const [seis58, seis59] = [hace(3), hace(2)]
  const cafeDe = (extra: object = {}) => ({ productId: 'cafe', quantity: 1, ...extra }) as any
  const recuerdan = () => renglones.map(r => [r.automaticosQuitados ?? [], r.agregadoEn ?? null])

  it.each([
    ['con llave', { externalId: 'sync:r1:0' }],
    ['sin ella', {}],
  ])('%s: guarda los dos, lleve o no descuento', async (_n, llave) => {
    await mandar([cafeDe({ ...llave, addedAt: seis58.toISOString(), removedAutoDiscounts: ['HF'] })])
    await mandar([cafeDe({ ...llave, notes: 'con', addedAt: seis59.toISOString(), autoDiscount: auto() })])
    expect(recuerdan()).toEqual([
      [['HF'], seis58],
      [[], seis59],
    ])
  })

  it('si no manda la hora, la de su descuento; basura o nada: `null`, y la ronda entra', async () => {
    const deSuDescuento = auto()
    await mandar([
      cafeDe({ externalId: 'a', autoDiscount: deSuDescuento }),
      cafeDe({ externalId: 'b', addedAt: 'ayer', removedAutoDiscounts: 5 }),
      cafeDe({ externalId: 'c' }),
    ])
    expect(recuerdan()).toEqual([
      [[], new Date(deSuDescuento.addedAt)],
      [[], null],
      [[], null],
    ])
  })

  it('una del futuro queda en la llegada; en la cola, la llegada es la de la petición', async () => {
    const [llegada, antes] = [hace(10), Date.now()]
    const futura = { addedAt: new Date(antes + 3_600_000).toISOString() }
    await mandar([cafeDe(futura)])
    await addItemsToOrder(VENUE, ORDEN, [cafeDe({ ...futura, externalId: 'sync:r1:0' })], 1, true, undefined, undefined, {
      precioMostrado: { horaDeLaVenta: hace(60), llegada, staffId: null },
    } as any)
    expect(renglones[0].agregadoEn.getTime()).toBeGreaterThanOrEqual(antes)
    expect(renglones[0].agregadoEn.getTime()).toBeLessThanOrEqual(Date.now())
    expect(renglones[1].agregadoEn).toEqual(llegada)
  })

  it('el importe libre también guarda su hora', async () => {
    tx.product.findMany.mockResolvedValue([])
    await mandar([{ customName: 'Descorche', customUnitPriceCents: 2000, quantity: 1, addedAt: seis58.toISOString() } as any])
    expect(recuerdan()).toEqual([[[], seis58]])
  })

  it('dos iguales sin llave se juntan y conservan la más vieja, en cualquier orden', () => {
    const [a, b, sinHora] = [cafeDe({ addedAt: seis59.toISOString() }), cafeDe({ addedAt: seis58.toISOString() }), cafeDe()]
    for (const juntos of [
      [a, b, sinHora],
      [sinHora, b, a],
    ])
      expect(normalizeAddItems(juntos)).toMatchObject([{ quantity: 3, recuerda: { agregadoEn: seis58 } }])
  })

  it('con otro quitado, cada quien en su renglón; el mismo en otro orden sí se junta, y la basura cuenta como ninguno', () => {
    const quitado = (removedAutoDiscounts: unknown) => cafeDe({ removedAutoDiscounts })
    const r = normalizeAddItems([quitado(['HF', 'B']), quitado(['B', 'HF']), quitado(['HF']), quitado(5), quitado([]), cafeDe()])
    expect(r.map(x => [x.quantity, x.recuerda.automaticosQuitados])).toEqual([
      [2, ['B', 'HF']],
      [1, ['HF']],
      [3, undefined],
    ])
  })

  // La misma llave es el mismo renglón: aparte, en el carrito de la terminal el segundo reemplazaría la cantidad del primero.
  it('con la MISMA llave se suman como siempre, recuerden lo que recuerden', () => {
    const conLlave = (removedAutoDiscounts?: string[]) => cafeDe({ externalId: 'e1', removedAutoDiscounts })
    expect(normalizeAddItems([conLlave(['HF']), conLlave()]).map(x => x.quantity)).toEqual([2])
  })

  it('la misma ronda otra vez no le cambia nada al que ya estaba', async () => {
    const yaEstaba = { id: 'oi-9', externalId: 'sync:r1:0', product: cafe, modifiers: [] }
    tx.orderItem.findMany.mockImplementation(async ({ where }: any) => (where.externalId ? [yaEstaba] : renglones))
    tx.orderItem.findFirst.mockResolvedValue(yaEstaba)
    tx.orderItem.update = jest.fn()
    await mandar([cafeDe({ externalId: 'sync:r1:0', addedAt: seis58.toISOString(), removedAutoDiscounts: ['HF'] })])
    expect([tx.orderItem.create, tx.orderItem.update].map(f => f.mock.calls.length)).toEqual([0, 0])
  })
})

describe('lo que no cambia', () => {
  it('una ronda sin `autoDiscount` no pregunta por descuentos y escribe el renglón de siempre', async () => {
    tx.order.findUnique.mockResolvedValue({ ...cuenta, customerId: 'cliente-1' })
    await mandar([{ productId: 'cafe', quantity: 1, externalId: 'sync:r1:0' }])
    expect(tx.discount.findMany).not.toHaveBeenCalled()
    expect(tx.venue.findUnique).not.toHaveBeenCalled()
    expect(tx.customer.findFirst).not.toHaveBeenCalled()
    expect(pasos).toEqual(['renglón'])
    expect(renglones[0]).toMatchObject({ discountAmount: 0 })
    expect(renglones[0]).not.toHaveProperty('appliedDiscountId')
    expect(renglones[0]).not.toHaveProperty('automaticosQuitados')
    expect(renglones[0]).not.toHaveProperty('agregadoEn')
    expect(totales()).toEqual([100, 0, 100])
  })
})

// hz:2eb4740a:D13 · por su ruta con Zod, que tira en silencio lo que no declara: llamando al servicio, un esquema sin el campo pasaba.
describe('🔴 la ronda con internet de la terminal (`PATCH /tpv/…/items`)', () => {
  const app = express()
  app.use(express.json())
  app.patch(
    '/venues/:venueId/orders/:orderId/items',
    (req, _res, next) =>
      runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'PATCH', terminalSerial: req.get('x-serie') }, () => next()),
    validateRequest(addOrderItemsSchema),
    rutaDeLaTerminal,
  )
  const errores: ErrorRequestHandler = (e, _req, res, _next) => {
    res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
  }
  app.use(errores)
  const enviar = (items: object[], serie = 'SERIE-1') =>
    request(app).patch(`/venues/${VENUE}/orders/${ORDEN}/items`).set('x-serie', serie).send({ items, version: 1 })
  const nuevo = (n: number, autoDiscount?: unknown) => ({ productId: 'cafe', quantity: 1, externalId: `sync:r1:${n}`, autoDiscount })
  const dinero = () => renglones.map(r => [r.quantity, Number(r.total), Number(r.discountAmount)])

  it('un renglón nuevo, con su llave, entra rebajado con su fila y su uso', async () => {
    expect((await enviar([nuevo(0, auto())])).status).toBe(200)
    expect(dinero()).toEqual([[1, 100, 20]])
    expect(filas).toMatchObject([{ discountId: 'auto-1', isAutomatic: true, usoContado: true, appliedToItemIds: ['oi-0'] }])
    expect(usosSumados()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    expect(totales()).toEqual([100, 20, 80])
    expect(tx.activityLog.create).not.toHaveBeenCalled()
  })

  it('dos iguales con distinta regla no se juntan: cada uno con la suya', async () => {
    tx.discount.findMany.mockResolvedValue([deHoy, { ...deHoy, id: 'auto-2', value: D(10) }])
    expect((await enviar([nuevo(0, auto()), nuevo(1, auto({ id: 'auto-2', value: 10 }))])).status).toBe(200)
    expect(dinero()).toEqual([
      [1, 100, 20],
      [1, 100, 10],
    ])
  })

  it('sin llave, precio completo como siempre: ni se mira la firma, y dos iguales se siguen juntando', async () => {
    const sinLlave = (autoDiscount: unknown) => ({ ...nuevo(0, autoDiscount), externalId: undefined })
    expect((await enviar([sinLlave(auto()), sinLlave('x'), sinLlave(undefined)])).status).toBe(200)
    expect(dinero()).toEqual([[3, 300, 0]])
    expect(pasos).toEqual(['renglón'])
    expect(tx.discount.findMany).not.toHaveBeenCalled()
  })

  it('hz:2eb4740a:D14 · guarda lo que le quitaron y su hora: el esquema los deja pasar', async () => {
    const addedAt = new Date(Date.now() - 180_000)
    const r = await enviar([{ ...nuevo(0), addedAt: addedAt.toISOString(), removedAutoDiscounts: ['HF'] }])
    expect(r.status).toBe(200)
    expect(renglones).toMatchObject([{ automaticosQuitados: ['HF'], agregadoEn: addedAt }])
  })

  // Sin llave, sobre el que ya está en la cuenta cada uno reemplaza la cantidad del otro: separados se cobraría de menos.
  it('hz:2eb4740a:D14 · sin llave, lo que quitaron no los separa', async () => {
    const sinLlave = (removedAutoDiscounts: unknown) => ({ productId: 'cafe', quantity: 1, removedAutoDiscounts })
    expect((await enviar([sinLlave(['HF']), sinLlave(undefined)])).status).toBe(200)
    expect(dinero()).toEqual([[2, 200, 0]])
  })

  it.each([
    ['ajena', () => auto({}, 'otro')],
    ['mal formada', () => 'x'],
  ])('una firma %s: 400 y no entra nada de la ronda', async (_n, mala) => {
    const r = await enviar([nuevo(0), nuevo(1, mala())])
    expect([r.status, r.body.code]).toEqual([400, 'AUTO_DISCOUNT_INVALIDO'])
    expect(pasos).toEqual([])
    expect(tx.order.updateMany).not.toHaveBeenCalled()
  })

  it('si el dueño ya lo cambió, el rastro dice qué terminal lo mandó; sin serie en la petición, no lo inventa', async () => {
    tx.discount.findMany.mockResolvedValue([{ ...deHoy, value: D(10) }])
    prismaMock.terminal.findFirst.mockResolvedValue({ id: 'terminal-1' })
    await enviar([nuevo(0, auto())])
    await enviar([nuevo(1, auto())], '')
    expect(prismaMock.terminal.findFirst.mock.calls).toEqual([
      [{ where: { serialNumber: 'SERIE-1', venueId: VENUE }, select: { id: true } }],
    ])
    const [conSerie, sinSerie] = tx.activityLog.create.mock.calls.map(([c]: any) => c.data.data)
    expect(conSerie).toMatchObject({ terminalId: 'terminal-1', enLaCola: false, renglones: [{ motivo: 'DESCUENTO_CAMBIO' }] })
    expect(sinSerie).toMatchObject({ enLaCola: false, renglones: [{ motivo: 'DESCUENTO_CAMBIO' }] })
    expect(sinSerie).not.toHaveProperty('terminalId')
  })
})
