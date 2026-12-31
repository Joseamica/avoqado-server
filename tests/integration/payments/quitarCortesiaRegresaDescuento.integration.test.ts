/**
 * 🔴 DINERO (hz:2eb4740a:D16) — dar de cortesía un producto que ya estaba rebajado y luego quitar esa cortesía deja la cuenta como estaba:
 * mismas filas, mismos renglones, mismo total y mismos usos. Antes el descuento se perdía sin avisar y el producto se cobraba a precio lleno.
 * Contra PostgreSQL real, con los escritores reales y por los dos «Quitar» (la terminal y la tableta).
 */
import { randomUUID } from 'crypto'
import { Prisma, type Discount } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { firmarReglaDeCaja } from '@/security'
import { addItemsToOrder, compItems, createOrderWithItems as crearEnTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { applyDiscountToOrder, applyManualDiscount, removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import {
  applyOrderDiscount,
  mergeOrders,
  removeOrderDiscount,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'
import { filaDeAjustesDePrecio } from '@/services/shared/discount.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { recalcular } from '@tests/__helpers__/mesaSeparada'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.setTimeout(60_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]*test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test_…), nunca av-db-25.')
}

const venueId = `quitar-cortesia-${randomUUID()}`
let staffId: string, staffVenueId: string, categoriaX: string
const productos: Record<string, string> = {}

const quitar = {
  tpv: async (orderId: string, filaId: string) =>
    expect(await removeDiscountFromOrder(orderId, filaId, staffId, venueId)).toMatchObject({ success: true }),
  movil: (orderId: string, filaId: string) => removeOrderDiscount(venueId, orderId, filaId, staffId),
} as const
const CAMINOS = ['tpv', 'movil'] as const

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Q' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  categoriaX = (await prisma.menuCategory.create({ data: { venueId, name: 'X', slug: `x-${venueId}` } })).id
  const categoriaY = (await prisma.menuCategory.create({ data: { venueId, name: 'Y', slug: `y-${venueId}` } })).id
  for (const [clave, categoryId, price] of [
    ['A', categoriaX, 100],
    ['B', categoriaX, 60],
    ['C', categoriaY, 50],
    ['D', categoriaY, 100],
    ['E', categoriaY, 100],
    ['F', categoriaY, 8],
  ] as const)
    productos[clave] = (await prisma.product.create({ data: { venueId, categoryId, name: clave, sku: `Q-${clave}`, price } })).id
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Base desechable: las filas de la corrida se quedan como evidencia.

/** `baja`: lo que la terminal ya le restó por `itemDiscountId`. */
type Linea = { p: string; itemDiscountId?: string; baja?: number }
const PRECIO: Record<string, number> = { A: 100, B: 60, C: 50, D: 100, E: 100 }
async function cuenta(lineas: Array<string | Linea>): Promise<string> {
  const ls = lineas.map(l => (typeof l === 'string' ? { p: l } : l))
  const subtotal = ls.reduce((s, l) => s + PRECIO[l.p], 0)
  const baja = ls.reduce((s, l) => s + (l.baja ?? 0), 0)
  const o = await crearEnTerminal(venueId, {
    items: ls.map(l => ({
      productId: productos[l.p],
      quantity: 1,
      unitPrice: PRECIO[l.p],
      ...(l.itemDiscountId ? { itemDiscountId: l.itemDiscountId } : {}),
    })),
    staffId,
    taxAmount: 0,
    subtotal,
    total: subtotal - baja,
    tip: 0,
  } as any)
  return o.id
}
const catalogo = (data: Partial<Prisma.DiscountUncheckedCreateInput>) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `D ${randomUUID().slice(0, 6)}`,
      type: 'PERCENTAGE',
      value: 20,
      scope: 'ITEM',
      isStackable: true,
      maxTotalUses: 100,
      ...data,
    } as Prisma.DiscountUncheckedCreateInput,
  })
const aplicar = async (orderId: string, discountId: string) =>
  expect(await applyDiscountToOrder(orderId, discountId, staffVenueId, undefined, venueId, true)).toMatchObject({ success: true })
const renglonDe = (orderId: string, p: string) => prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: productos[p] } })

async function anular(orderId: string, producto: string) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const itemIds = [(await renglonDe(orderId, producto)).id]
  await voidItems(venueId, orderId, { itemIds, reason: 'Q', staffId, expectedVersion: version } as any)
}

/** La terminal reenvía su carrito con estas piezas de cada producto. */
async function piezas(orderId: string, cuantas: Record<string, number>) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const carrito = await Promise.all(
    Object.entries(cuantas).map(async ([p, quantity]) => ({
      productId: productos[p],
      quantity,
      externalId: (await renglonDe(orderId, p)).id,
    })),
  )
  await addItemsToOrder(venueId, orderId, carrito as any, version)
}

/** La ronda en que la caja puso solo ese descuento (en %, o en pesos por pieza) en ese producto. */
async function rondaConAutomatico(orderId: string, { id, name, type, value }: Discount, p = 'A', quantity = 1) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const siempre = { validFrom: null, validUntil: null, daysOfWeek: [], timeFrom: null, timeUntil: null }
  const rebaja = type === 'FIXED_AMOUNT' ? { montoCents: Math.round(Number(value) * 100) } : { value: Number(value) }
  const autoDiscount = {
    firma: firmarReglaDeCaja(venueId, { id, name, ...rebaja, ...siempre } as any, new Date(Date.now() - 3_600_000)),
    addedAt: new Date().toISOString(),
  }
  await addItemsToOrder(venueId, orderId, [{ productId: productos[p], quantity, autoDiscount }] as any, version, true)
}

/** Todo lo que cobra, imprime o reporta la cuenta. Sin ids de filas ni horas: la que vuelve es otra fila con lo mismo. */
async function foto(orderId: string) {
  const o = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { include: { discount: true } } },
  })
  const usos = await prisma.discount.findMany({ where: { venueId }, select: { id: true, currentUses: true }, orderBy: { id: 'asc' } })
  return {
    cuenta: [o.subtotal, o.discountAmount, o.taxAmount, o.total, o.remainingBalance].map(Number),
    renglones: o.items.map(i => [i.productId, Number(i.total), Number(i.discountAmount), i.appliedDiscountId, i.isCortesia]),
    filas: o.orderDiscounts
      .map(f => ({
        name: f.name,
        type: f.type,
        value: Number(f.value),
        amount: Number(f.amount),
        taxReduction: Number(f.taxReduction),
        discountId: f.discountId,
        isAutomatic: f.isAutomatic,
        isManual: f.isManual,
        usoContado: f.usoContado,
        reason: f.reason,
        appliedById: f.appliedById,
        appliedToItemIds: [...f.appliedToItemIds].sort(),
        reparto: f.reparto,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.amount - b.amount),
    usos,
  }
}
async function regalar(orderId: string, ...p: string[]) {
  const itemIds = await Promise.all(p.map(async x => (await renglonDe(orderId, x)).id))
  await compItems(venueId, orderId, { itemIds, reason: 'Tardó la cocina', staffId, performedBy: staffId })
}
/** La cortesía que da la tableta: no tiene «Quitar». */
const regalarEnTableta = async (orderId: string, p: string) =>
  compOrderItem({ venueId, orderId, itemId: (await renglonDe(orderId, p)).id, reason: 'Q', staffId })
const laCortesia = (orderId: string) => prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isComp: true } })

/** Cada caso arma una cuenta y dice qué se regala (nada = toda la cuenta). */
const CASOS: Array<{ caso: string; armar: () => Promise<string>; regala: string[] }> = [
  {
    caso: 'el 20 % que la caja pone sola en un producto',
    regala: ['A'],
    armar: async () => {
      const d = await catalogo({ autoApplyInPos: true })
      const orderId = await cuenta(['C'])
      await rondaConAutomatico(orderId, d)
      return orderId
    },
  },
  {
    caso: '20 % elegido a mano en el producto',
    regala: ['A'],
    armar: async () => cuenta(['C', { p: 'A', itemDiscountId: (await catalogo({ targetItemIds: [productos.A] })).id, baja: 20 }]),
  },
  {
    caso: '$30 fijos elegidos a mano en el producto',
    regala: ['A'],
    armar: async () =>
      cuenta([
        'C',
        { p: 'A', itemDiscountId: (await catalogo({ type: 'FIXED_AMOUNT', value: 30, targetItemIds: [productos.A] })).id, baja: 30 },
      ]),
  },
  {
    caso: 'ajuste de precio de dos productos, se regala uno',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      const renglones = [
        { itemId: (await renglonDe(orderId, 'A')).id, pesos: 25 },
        { itemId: (await renglonDe(orderId, 'B')).id, pesos: 10 },
      ]
      for (const r of renglones) await prisma.orderItem.update({ where: { id: r.itemId }, data: { discountAmount: r.pesos } })
      await prisma.orderDiscount.create({ data: filaDeAjustesDePrecio({ orderId, renglones, appliedById: staffVenueId }) })
      await recalcular(orderId)
      return orderId
    },
  },
  {
    caso: '20 % por producto desde la lista de la terminal',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'C'])
      await aplicar(orderId, (await catalogo({ targetItemIds: [productos.A] })).id)
      return orderId
    },
  },
  {
    caso: '20 % de categoría con dos productos, se regala uno',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      return orderId
    },
  },
  {
    caso: '20 % de categoría con dos productos, se regalan los dos',
    regala: ['A', 'B'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      return orderId
    },
  },
  {
    caso: '$80 fijos de categoría con dos productos, se regala uno',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      return orderId
    },
  },
  {
    caso: '$80 fijos de categoría con dos productos, se regalan los dos',
    regala: ['A', 'B'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      return orderId
    },
  },
  {
    caso: 'compra C y llévate A al 50 %, se regala A',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'C'])
      const d = await catalogo({
        value: 50,
        scope: 'QUANTITY',
        buyQuantity: 1,
        getQuantity: 1,
        getDiscountPercent: 50,
        buyItemIds: [productos.C],
        getItemIds: [productos.A],
      })
      await aplicar(orderId, d.id)
      return orderId
    },
  },
  {
    caso: '20 % del producto y además 10 % de toda la cuenta',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['C', { p: 'A', itemDiscountId: (await catalogo({ targetItemIds: [productos.A] })).id, baja: 20 }])
      expect(await applyManualDiscount(orderId, 'PERCENTAGE', 10, 'Diez', staffVenueId, undefined, 'Q', venueId, true)).toMatchObject({
        success: true,
      })
      return orderId
    },
  },
  {
    caso: 'el mismo 20 % de categoría: en B desde la lista, y A llega en otra ronda con él puesto solo',
    regala: ['A'],
    armar: async () => {
      const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX], autoApplyInPos: true })
      const orderId = await cuenta(['B', 'C'])
      await aplicar(orderId, d.id)
      await rondaConAutomatico(orderId, d)
      return orderId
    },
  },
  {
    caso: 'IVA aparte, con $30 fijos en el producto',
    regala: ['A'],
    armar: async () => {
      const d = await catalogo({ type: 'FIXED_AMOUNT', value: 30, targetItemIds: [productos.A] })
      const orderId = await cuenta(['C', { p: 'A', itemDiscountId: d.id, baja: 30 }])
      for (const [p, iva] of [
        ['A', 16],
        ['C', 8],
      ] as const)
        await prisma.orderItem.updateMany({ where: { orderId, productId: productos[p] }, data: { taxAmount: iva } })
      await prisma.order.update({ where: { id: orderId }, data: { contratoDePrecio: 'IVA_APARTE', taxAmount: 24 } })
      await recalcular(orderId)
      return orderId
    },
  },
  {
    caso: '50 % sólo a un extra del producto',
    regala: ['A'],
    armar: async () => {
      const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Leches ${randomUUID().slice(0, 6)}` } })
      const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Avena', price: 20 } })
      await prisma.productModifierGroup.create({ data: { productId: productos.A, groupId: grupo.id } })
      const orderId = await cuenta(['C'])
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [{ productId: productos.A, quantity: 1, modifierIds: [avena.id] }] as any, version, true)
      await aplicar(orderId, (await catalogo({ value: 50, scope: 'MODIFIER', targetModifierIds: [avena.id] })).id)
      return orderId
    },
  },
  {
    caso: 'toda la cuenta, con un producto rebajado',
    regala: [],
    armar: async () => cuenta(['C', { p: 'A', itemDiscountId: (await catalogo({ targetItemIds: [productos.A] })).id, baja: 20 }]),
  },
  {
    caso: '$120 fijos de toda la cuenta, que ya no caben en lo que queda',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'C'])
      await applyManualDiscount(orderId, 'FIXED_AMOUNT', 120, 'Ciento veinte', staffVenueId, undefined, 'Q', venueId, true)
      return orderId
    },
  },
  {
    caso: '$120 fijos de toda la cuenta y se regala todo',
    regala: [],
    armar: async () => {
      const orderId = await cuenta(['A', 'C'])
      await applyManualDiscount(orderId, 'FIXED_AMOUNT', 120, 'Ciento veinte', staffVenueId, undefined, 'Q', venueId, true)
      return orderId
    },
  },
  {
    // Codex plan r1 #1: al regalar A, el 50 % (tope $40) se recarga en B y los $40 fijos de B ya no caben.
    caso: '50 % de categoría con tope de $40 y además $40 fijos en el producto que no se regala',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ value: 50, maxDiscountAmount: 40, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 40, targetItemIds: [productos.B] })).id)
      return orderId
    },
  },
  {
    caso: 'control: sin ningún descuento',
    regala: ['A'],
    armar: () => cuenta(['A', 'C']),
  },
  {
    caso: 'control: 10 % de toda la cuenta',
    regala: ['A'],
    armar: async () => {
      const orderId = await cuenta(['A', 'C'])
      await applyManualDiscount(orderId, 'PERCENTAGE', 10, 'Diez', staffVenueId, undefined, 'Q', venueId, true)
      return orderId
    },
  },
]

describe('🔴 hz:2eb4740a:D16 — dar la cortesía y quitarla deja la cuenta como estaba', () => {
  describe.each(CASOS)('$caso', ({ armar, regala }) => {
    it.each(CAMINOS)('por %s', async camino => {
      const orderId = await armar()
      const antes = await foto(orderId)

      await regalar(orderId, ...regala)
      expect((await prisma.orderItem.findMany({ where: { orderId, isCortesia: true } })).length).toBe(
        regala.length || antes.renglones.length,
      )
      await quitar[camino](orderId, (await laCortesia(orderId)).id)

      expect(await foto(orderId)).toEqual(antes)
    })
  })
})

/** $80 fijos de la categoría X: A ($100) y B ($60) se lo reparten 50/30. No se vuelve a repartir solo: lo que se pierde, se pierde. */
async function fijoDeCategoria() {
  const orderId = await cuenta(['A', 'B', 'C'])
  const d = await catalogo({ type: 'FIXED_AMOUNT', value: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
  await aplicar(orderId, d.id)
  return { orderId, d }
}
/** C y A con 20 % propio: $50 + $80 = $130. */
async function conVeinte(data: Partial<Prisma.DiscountUncheckedCreateInput> = {}) {
  const d = await catalogo({ targetItemIds: [productos.A], ...data })
  return { orderId: await cuenta(['C', { p: 'A', itemDiscountId: d.id, baja: 20 }]), d }
}
const total = async (orderId: string) => Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)
const usosDe = async (id: string) => (await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses
const cortesias = (orderId: string) =>
  prisma.orderDiscount.findMany({ where: { orderId, isComp: true }, orderBy: { createdAt: 'asc' }, take: 10 })

describe.each(CAMINOS)('🔴 hz:2eb4740a:D16 — lo que pasa entre dar la cortesía y quitarla, por %s', camino => {
  it.each([
    ['la primera primero', [0, 1]],
    ['la segunda primero', [1, 0]],
  ])('dos cortesías por separado sobre el mismo $80 fijo, quitando %s', async (_, orden) => {
    const { orderId } = await fijoDeCategoria()
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    await regalar(orderId, 'B')
    const cs = await cortesias(orderId)
    expect(cs).toHaveLength(2)

    for (const i of orden) await quitar[camino](orderId, cs[i].id)

    expect(await foto(orderId)).toEqual(antes)
  })

  it('dos cortesías por separado sobre el mismo ajuste de precio: vuelve a apuntar a los dos productos', async () => {
    const orderId = await CASOS.find(c => c.caso.startsWith('ajuste de precio'))!.armar()
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    await regalar(orderId, 'B')
    for (const c of await cortesias(orderId)) await quitar[camino](orderId, c.id)
    expect(await foto(orderId)).toEqual(antes)
  })

  it('la terminal reenvía el producto regalado con dos piezas: al quitarla queda como la misma cuenta sin cortesía', async () => {
    const d = await catalogo({ targetItemIds: [productos.A] })
    const mesa = () => cuenta(['C', { p: 'A', itemDiscountId: d.id, baja: 20 }])
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await regalar(conCortesia, 'A')
    for (const id of [conCortesia, gemela]) await piezas(id, { A: 2, C: 1 })
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect(await total(conCortesia)).toBe(await total(gemela))
  })

  it('la categoría vuelve y otro producto ya traía ese mismo descuento: no se le rebaja dos veces (Codex plan r1 #2)', async () => {
    const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX], autoApplyInPos: true })
    const orderId = await cuenta(['B', 'C'])
    await aplicar(orderId, d.id)
    await regalar(orderId, 'B')
    await rondaConAutomatico(orderId, d)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await total(orderId)).toBe(178) // 80 + 48 + 50
  })

  it('dar y quitar dos veces seguidas no mueve un centavo ni un uso', async () => {
    const { orderId } = await conVeinte()
    const antes = await foto(orderId)
    for (let i = 0; i < 2; i++) {
      await regalar(orderId, 'A')
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
    }
    expect(await foto(orderId)).toEqual(antes)
  })

  it('repetir «Quitar» (respuesta perdida) no lo regresa dos veces', async () => {
    const { orderId } = await conVeinte()
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    const { id } = await laCortesia(orderId)
    await quitar[camino](orderId, id)

    if (camino === 'tpv') expect(await removeDiscountFromOrder(orderId, id, staffId, venueId)).toMatchObject({ success: false })
    else await expect(removeOrderDiscount(venueId, orderId, id, staffId)).rejects.toThrow()

    expect(await foto(orderId)).toEqual(antes)
  })

  it('quitan a propósito el descuento que seguía en el otro producto: la cortesía ya no lo revive', async () => {
    const { orderId, d } = await fijoDeCategoria()
    await regalar(orderId, 'A')
    const viva = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: d.id } })
    await quitar[camino](orderId, viva.id)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    expect(await total(orderId)).toBe(210)
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBe(0)
  })

  it.each([
    ['la primera primero', [0, 1]],
    ['la segunda primero', [1, 0]],
  ])('la promoción se repite entre dos cortesías y cada producto se rebaja una vez, quitando %s (Codex código r1 #1)', async (_, orden) => {
    const orderId = await cuenta(['A', 'C'])
    const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
    await aplicar(orderId, d.id)
    await regalar(orderId, 'A')
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await addItemsToOrder(venueId, orderId, [{ productId: productos.B, quantity: 1 }] as any, version, true)
    await aplicar(orderId, d.id)
    await regalar(orderId, 'B')
    const cs = await cortesias(orderId)
    for (const i of orden) await quitar[camino](orderId, cs[i].id)
    expect(await total(orderId)).toBe(178) // 80 + 48 + 50
  })

  it.each([
    ['la primera primero', [0, 1]],
    ['la segunda primero', [1, 0]],
  ])('dos cortesías: la primera le baja $10 a un fijo y la segunda lo tapa, quitando %s (Codex código r1 #2)', async (_, orden) => {
    const orderId = await CASOS.find(c => c.caso.startsWith('50 % de categoría con tope'))!.armar()
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    await regalar(orderId, 'B')
    const cs = await cortesias(orderId)
    for (const i of orden) await quitar[camino](orderId, cs[i].id)
    expect(await foto(orderId)).toEqual(antes)
  })

  it('un fijo de dos productos vuelve a repartirse como antes, con su IVA (Codex código r1 #3)', async () => {
    const orderId = await cuenta(['A', 'B', 'C'])
    for (const [p, iva] of [
      ['A', 16],
      ['B', 9.6],
    ] as const)
      await prisma.orderItem.updateMany({ where: { orderId, productId: productos[p] }, data: { taxAmount: iva } })
    await prisma.order.update({ where: { id: orderId }, data: { contratoDePrecio: 'IVA_APARTE', taxAmount: 25.6 } })
    await recalcular(orderId)
    await aplicar(orderId, (await catalogo({ value: 50, maxDiscountAmount: 50, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
    await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 60, targetItemIds: [productos.B, productos.C] })).id)
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await foto(orderId)).toEqual(antes)
  })

  it('lo que alguien bajó a propósito con la cortesía puesta no revive al quitarla (Codex código r2 #1)', async () => {
    const mesa = async () => {
      const id = await cuenta(['C', 'A'])
      await piezas(id, { C: 1, A: 2 })
      await aplicar(id, (await catalogo({ type: 'FIXED_AMOUNT', value: 150, targetItemIds: [productos.A] })).id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await regalar(conCortesia, 'C')
    for (const id of [conCortesia, gemela]) for (const A of [1, 2]) await piezas(id, { C: 1, A })
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect([await total(gemela), await total(conCortesia)]).toEqual([150, 150]) // los $150 se quedaron en $100 al bajar a una pieza
  })

  it('quitan a propósito la promoción que se volvió a poner: la cortesía no la regresa (Codex código r2 #3)', async () => {
    const orderId = await cuenta(['A', 'C'])
    const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
    await aplicar(orderId, d.id)
    await regalar(orderId, 'A')
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await addItemsToOrder(venueId, orderId, [{ productId: productos.B, quantity: 1 }] as any, version, true)
    await aplicar(orderId, d.id)
    await quitar[camino](orderId, (await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: d.id } })).id)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await total(orderId)).toBe(210)
  })

  it('un fijo que se había movido a un producto que también se regala conserva su parte del otro (Codex código r2 #4)', async () => {
    const mesa = async () => {
      const id = await cuenta(['A', 'B', 'C'])
      await aplicar(id, (await catalogo({ value: 100, maxDiscountAmount: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      await aplicar(id, (await catalogo({ type: 'FIXED_AMOUNT', value: 22, targetItemIds: [productos.B, productos.C] })).id)
      return id
    }
    const [dos, una] = [await mesa(), await mesa()]
    const antes = await foto(dos)
    await regalar(dos, 'A')
    for (const id of [dos, una]) await regalar(id, 'C')
    const [a, c] = await cortesias(dos)
    await quitar[camino](dos, a.id)
    expect(await total(dos)).toBe(await total(una))
    await quitar[camino](dos, c.id)
    expect(await foto(dos)).toEqual(antes)
  })

  it('anulan el producto al que se había movido un fijo: el otro conserva su parte (Codex dirección r1 #4)', async () => {
    const mesa = async () => {
      const id = await cuenta(['A', 'B', 'C'])
      await aplicar(id, (await catalogo({ value: 100, maxDiscountAmount: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      await aplicar(id, (await catalogo({ type: 'FIXED_AMOUNT', value: 22, targetItemIds: [productos.B, productos.C] })).id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await regalar(conCortesia, 'A')
    for (const id of [conCortesia, gemela]) await anular(id, 'C')
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect(await total(conCortesia)).toBe(await total(gemela))
  })

  it('dos fijos que perdieron lugar por quitar piezas no vuelven a subir (Codex dirección r1, variante del #1)', async () => {
    const mesa = async () => {
      const id = await cuenta(['A', 'C'])
      await piezas(id, { A: 2, C: 1 })
      for (const value of [60, 80]) await aplicar(id, (await catalogo({ type: 'FIXED_AMOUNT', value, targetItemIds: [productos.A] })).id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await regalar(conCortesia, 'C')
    for (const id of [conCortesia, gemela]) for (const A of [1, 2]) await piezas(id, { A, C: 1 })
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect(await total(conCortesia)).toBe(await total(gemela))
  })

  it('la tableta regala otro producto con la cortesía de la terminal puesta: su parte del descuento no pasa a los demás (Codex código r3 #1)', async () => {
    const [{ orderId }, { orderId: gemela }] = [await fijoDeCategoria(), await fijoDeCategoria()]
    await regalar(orderId, 'C')
    for (const id of [orderId, gemela]) await regalarEnTableta(id, 'B')
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect([await total(gemela), await total(orderId)]).toEqual([100, 100]) // A en $50 y C en $50; los $30 de B se fueron con él
  })

  // Lo que se pone CON la cortesía puesta guarda lo que rebajó en ese momento, como con cualquier otro descuento (hz:2a215c44:D1: «quitar el
  // 70 % no lo agranda»): quitar la cortesía ni lo agranda ni lo achica (Codex código r3 #2 a #5).
  describe.each([
    ['sin otro descuento', 0],
    ['con $5 menos en C desde antes', 5],
  ])('un fijo del catálogo puesto con la cortesía ya dada, %s', (_, cinco) => {
    const deX = { type: 'FIXED_AMOUNT', scope: 'CATEGORY' } as const
    /** A, B y C con A de cortesía. */
    const conCortesia = async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      if (cinco) await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: cinco, targetItemIds: [productos.C] })).id)
      await regalar(orderId, 'A')
      return orderId
    }
    it('de categoría: se queda en los $60 que le cupieron', async () => {
      const orderId = await conCortesia()
      await aplicar(orderId, (await catalogo({ ...deX, value: 80, targetCategoryIds: [categoriaX] })).id)
      expect(await total(orderId)).toBe(50 - cinco)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(150 - cinco)
    })
    it('de toda la cuenta: se queda en lo que le cupo', async () => {
      const orderId = await conCortesia()
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', scope: 'ORDER', value: 150 })).id)
      expect(await total(orderId)).toBe(0)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(100)
    })
    it('con máximo en el catálogo: nunca lo pasa', async () => {
      const orderId = await conCortesia()
      await aplicar(orderId, (await catalogo({ ...deX, value: 80, maxDiscountAmount: 40, targetCategoryIds: [categoriaX] })).id)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(170 - cinco)
    })
    it('quitan una de dos cortesías: el descuento del otro producto no baja, y al quitar la segunda tampoco', async () => {
      const orderId = await conCortesia()
      await regalar(orderId, 'C')
      await aplicar(orderId, (await catalogo({ ...deX, value: 80, targetCategoryIds: [categoriaX] })).id)
      expect(await total(orderId)).toBe(0)
      const [a, c] = await cortesias(orderId)
      await quitar[camino](orderId, c.id)
      expect(await total(orderId)).toBe(50 - cinco) // sólo vuelve C; B sigue en $0
      await quitar[camino](orderId, a.id)
      expect(await total(orderId)).toBe(150 - cinco)
    })
  })

  describe('lo que se ve en la cuenta manda sobre lo que guarda la cortesía (Codex código r4)', () => {
    /** A con $80 menos y de cortesía, C de cortesía, 50 % a la categoría de A y B, y $29 menos en `en`. */
    const conDos = async (en: string[]) => {
      const orderId = await cuenta(['A', 'B', 'C'])
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 80, targetItemIds: [productos.A] })).id)
      await regalar(orderId, 'A')
      await regalar(orderId, 'C')
      await aplicar(orderId, (await catalogo({ value: 50, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 29, targetItemIds: en.map(p => productos[p]) })).id)
      expect(await total(orderId)).toBe(1) // B: 60 − 30 − 29
      const [a, c] = await cortesias(orderId)
      return { orderId, a, c }
    }
    it.each([[['B']], [['A', 'B']]])('quitar otra cortesía no se lleva el fijo puesto en %j (#1)', async en => {
      const { orderId, a, c } = await conDos(en)
      await quitar[camino](orderId, c.id)
      expect(await total(orderId)).toBe(51)
      await quitar[camino](orderId, a.id)
      expect(await total(orderId)).toBe(50) // el 50 % de $160 cubre A y B
    })
    it('regalan también el producto del fijo y quitan ésa: el fijo vuelve', async () => {
      const { orderId } = await conDos(['B'])
      const antes = (await cortesias(orderId)).map(f => f.id)
      await regalar(orderId, 'B')
      await quitar[camino](orderId, (await cortesias(orderId)).find(f => !antes.includes(f.id))!.id)
      expect(await total(orderId)).toBe(1)
    })
    it.each([
      ['primero', true],
      ['al final (r5 #3)', false],
    ])('la cortesía con máximo que llegó de la cola se queda en lo que dio, quitando los $20 %s (#2)', async (_, primeroLosVeinte) => {
      const orderId = await cuenta(['A', 'B'])
      const vistos = [(await renglonDe(orderId, 'A')).id, (await renglonDe(orderId, 'B')).id]
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 20, targetItemIds: [productos.B] })).id)
      const veinte = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
      await regalar(orderId, 'A')
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [{ productId: productos.C, quantity: 1 }] as any, version, true)
      const { id } = await catalogo({ type: 'COMP', value: 100, scope: 'ORDER', maxDiscountAmount: 60 })
      await applyOrderDiscount(venueId, orderId, id, staffId, true, undefined, {}, { enLaCola: true, baseDeLaCola: vistos })
      expect(await total(orderId)).toBe(50) // B en $0 ($20 + $40); C lo agregó otra caja
      const [cortesia] = (await cortesias(orderId)).filter(f => f.discountId === null)
      for (const f of primeroLosVeinte ? [veinte, cortesia] : [cortesia, veinte]) await quitar[camino](orderId, f.id)
      expect(await total(orderId)).toBe(170)
    })
    it('un fijo que ninguna cortesía tapa se queda con su reparto: no le quita su lugar al siguiente (r5 #1)', async () => {
      const orderId = await cuenta(['A', 'B', 'C', 'D'])
      const de = (...p: string[]) => ({ targetItemIds: p.map(x => productos[x]) })
      await aplicar(orderId, (await catalogo({ value: 80, maxDiscountAmount: 100, ...de('A', 'D') })).id)
      const ochenta = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 80, ...de('A', 'B') })).id)
      await regalar(orderId, 'C')
      await anular(orderId, 'D') // el 80 % se va entero a A y el fijo se mueve: $20 en A y $60 en B
      await quitar[camino](orderId, ochenta.id)
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 80, ...de('A') })).id)
      expect(await total(orderId)).toBe(0)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(50) // sólo vuelve C
    })
    it('un % con tope que se había ido entero al producto que luego regala la tableta vuelve completo (cuenta al azar 6001089)', async () => {
      const orderId = await cuenta(['A', 'B'])
      await aplicar(orderId, (await catalogo({ value: 50, maxDiscountAmount: 33, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })).id)
      await regalar(orderId, 'B') // los $33 se van enteros a A
      const a = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: productos.A }, select: { id: true } })
      await compOrderItem({ venueId, orderId, itemId: a.id, reason: 'Q', staffId })
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(30) // B: 60 − 50 %
    })
    it.each([
      ['A, que no es suya', 0],
      ['uno de sus D', 1],
    ])('un fijo puesto con tres cortesías no pierde nada al quitar la de %s (cuenta al azar 733016)', async (_, cual) => {
      const orderId = await cuenta(['A', 'C', 'D', 'D'])
      const de = (...p: string[]) => ({ targetItemIds: p.map(x => productos[x]) })
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 100, ...de('A') })).id)
      const ds = await prisma.orderItem.findMany({ where: { orderId, productId: productos.D }, select: { id: true }, take: 2 })
      const regalarUno = (id: string) => compItems(venueId, orderId, { itemIds: [id], reason: 'Q', staffId, performedBy: staffId })
      await regalar(orderId, 'A')
      for (const d of ds) await regalarUno(d.id)
      await aplicar(orderId, (await catalogo({ value: 50, ...de('A', 'C') })).id) // $25 en C; sin cortesías, A está lleno y serían $50
      await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 20, ...de('C', 'D') })).id)
      expect(await total(orderId)).toBe(5) // C: 50 − 25 − 20
      await quitar[camino](orderId, (await cortesias(orderId))[cual].id)
      expect(await total(orderId)).toBeLessThanOrEqual(105)
    })
    // La cortesía se dio en una cuenta sin descuentos: el que ponen después también se recuerda si algo lo tapa entero.
    it.each([
      [
        'anulan B',
        async (orderId: string, itemId: string, expectedVersion: number) =>
          voidItems(venueId, orderId, { itemIds: [itemId], reason: 'Q', staffId, expectedVersion }),
      ],
      ['la tableta regala B', async (orderId: string, itemId: string) => compOrderItem({ venueId, orderId, itemId, reason: 'Q', staffId })],
    ])('%s y se lleva el % puesto después de la cortesía: al quitarla, A vuelve con él (cuenta al azar 7007202)', async (_, hacer) => {
      const orderId = await cuenta(['A', 'B'])
      await regalar(orderId, 'A')
      await aplicar(orderId, (await catalogo({ value: 20, targetItemIds: [productos.A, productos.B] })).id)
      expect(await total(orderId)).toBe(48)
      const { version, items } = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { version: true, items: { where: { productId: productos.B }, select: { id: true }, take: 1 } },
      })
      await hacer(orderId, items[0].id, version)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(80)
    })
    // Anular con la cortesía puesta: el fijo que compartían se queda en lo que se ve, como si lo hubieran puesto después de la cortesía.
    // La copia y lo que se ve suman lo mismo en ese fijo, pero en otros productos: al quitar la cortesía no manda la copia (Codex código r6).
    const fijoEn = (value: number, ...p: string[]) => catalogo({ type: 'FIXED_AMOUNT', value, targetItemIds: p.map(x => productos[x]) })
    const conTope = (value: number, maxDiscountAmount: number, ...p: string[]) =>
      catalogo({ value, maxDiscountAmount, targetItemIds: p.map(x => productos[x]) })
    const quitarDescuento = async (orderId: string, discountId: string) =>
      quitar.tpv(orderId, (await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId } })).id)
    it('quitar la cortesía de C, que no tenía descuento, no le cambia el precio a los demás (r6 #1)', async () => {
      const orderId = await cuenta(['A', 'B', 'C', 'D'])
      await aplicar(orderId, (await fijoEn(80, 'A')).id)
      await regalar(orderId, 'A')
      const [deA] = await cortesias(orderId)
      await regalar(orderId, 'C')
      const deC = (await cortesias(orderId)).find(c => c.id !== deA.id)!
      const mitad = await conTope(50, 90, 'A', 'B')
      await aplicar(orderId, mitad.id)
      await aplicar(orderId, (await fijoEn(100, 'B', 'D')).id)
      await quitarDescuento(orderId, mitad.id)
      await aplicar(orderId, (await fijoEn(50, 'D')).id)
      const antes = await total(orderId)
      await quitar[camino](orderId, deC.id)
      expect(await total(orderId)).toBe(antes + 50)
    })
    it('el producto regalado ya traía un % que pusieron otra vez: las dos cuentas se comparan sin contarlo doble (r7)', async () => {
      const suyo = await conTope(60, 80, 'A', 'E')
      const orderId = await cuenta([{ p: 'A', itemDiscountId: suyo.id, baja: 60 }, 'D', 'E'])
      await regalar(orderId, 'A')
      const porCiento = async (value: number, ...p: string[]) => catalogo({ value, targetItemIds: p.map(x => productos[x]) })
      const treinta = await porCiento(30, 'A', 'E')
      for (const d of [suyo, await porCiento(40, 'A', 'D'), treinta, await fijoEn(20, 'D', 'E')]) await aplicar(orderId, d.id)
      await quitarDescuento(orderId, treinta.id)
      for (const d of [await fijoEn(10, 'D'), await porCiento(20, 'A', 'E')]) await aplicar(orderId, d.id)
      expect(await total(orderId)).toBe(50)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(30)
    })
    it.each([
      ['anulan B', (orderId: string) => anular(orderId, 'B')],
      ['la tableta regala B', (orderId: string) => regalarEnTableta(orderId, 'B')],
    ])('%s con la cortesía de D puesta: quitarla cobra D y nada más (r6 #2)', async (_, hacer) => {
      const orderId = await cuenta(['A', 'B', 'C', 'D'])
      const ochenta = await conTope(80, 100, 'A', 'D')
      await aplicar(orderId, ochenta.id)
      await aplicar(orderId, (await fijoEn(80, 'A', 'B', 'C')).id)
      await regalar(orderId, 'D')
      await hacer(orderId)
      await quitarDescuento(orderId, ochenta.id)
      await aplicar(orderId, (await fijoEn(80, 'A')).id)
      const antes = await total(orderId)
      const suya = (await cortesias(orderId)).find(c => (c.reparto as any).espejo)!
      await quitar[camino](orderId, suya.id)
      expect(await total(orderId)).toBe(antes + 100)
    })
    it('anulan B con la cortesía puesta: quitarla no le sube el precio a C (cuenta al azar 7005126)', async () => {
      const orderId = await cuenta(['A', 'B', 'C'])
      const de = (...p: string[]) => ({ targetItemIds: p.map(x => productos[x]) })
      await aplicar(orderId, (await catalogo({ value: 50, maxDiscountAmount: 30, ...de('A', 'B') })).id)
      const fijo = await catalogo({ type: 'FIXED_AMOUNT', value: 75, ...de('B', 'C') })
      await aplicar(orderId, fijo.id)
      const { id: c } = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: productos.C } })
      const deC = async () => {
        const { reparto } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: fijo.id } })
        return (reparto as any).renglones[c] / 100
      }
      const alPonerlo = await deC()
      await regalar(orderId, 'A') // el % se va entero a B, y el fijo pasa a C lo que ya no cabe ahí
      const { version, items } = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { version: true, items: { where: { productId: productos.B }, select: { id: true }, take: 1 } },
      })
      await voidItems(venueId, orderId, { itemIds: [items[0].id], reason: 'Q', staffId, expectedVersion: version })
      const seVe = await deC()
      expect(seVe).toBeGreaterThan(alPonerlo)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await deC()).toBe(seVe)
      expect(await total(orderId)).toBe(Math.round((100 - 30 + 50 - seVe) * 100) / 100)
    })
    it.each([
      ['C, y el % se sigue viendo', 'C'],
      ['A, y el % queda escondido', 'A'],
    ])('regalan %s: el automático que quitaron de B no revive (#3)', async (_, regalado) => {
      const d = await catalogo({ value: 20, scope: 'CATEGORY', targetCategoryIds: [categoriaX], autoApplyInPos: true })
      const orderId = await cuenta(['A', 'C'])
      await aplicar(orderId, d.id)
      await regalar(orderId, regalado)
      await rondaConAutomatico(orderId, d, 'B')
      const { id } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isAutomatic: true } })
      await quitar[camino](orderId, id)
      await quitar[camino](orderId, (await laCortesia(orderId)).id)
      expect(await total(orderId)).toBe(190) // A 80 + B 60 + C 50
    })
  })

  it('la clienta se va y regresa: su descuento exclusivo se fue con ella (Codex código r2 #5)', async () => {
    const [ana, eva] = await Promise.all(
      ['Ana', 'Eva'].map(firstName => prisma.customer.create({ data: { venueId, firstName }, select: { id: true } })),
    )
    const d = await catalogo({ targetItemIds: [productos.A] })
    const mesa = async () => {
      const id = await cuenta(['C', 'A'])
      await aplicar(id, d.id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await prisma.couponCode.create({ data: { discountId: d.id, code: `ANA-${randomUUID()}` } })
    await prisma.customerDiscount.create({ data: { customerId: ana.id, discountId: d.id } })
    for (const id of [conCortesia, gemela]) await updateOrderDetails(venueId, id, { customerId: ana.id })
    await regalar(conCortesia, 'A')
    for (const c of [eva, ana]) for (const id of [conCortesia, gemela]) await updateOrderDetails(venueId, id, { customerId: c.id })
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect([await total(gemela), await total(conCortesia)]).toEqual([150, 150])
  })

  it('el dueño borra la promoción exclusiva después de que su clienta se fue: tampoco le queda a la nueva (Codex código r1 #4)', async () => {
    const [ana, eva] = await Promise.all(
      ['Ana', 'Eva'].map(firstName => prisma.customer.create({ data: { venueId, firstName }, select: { id: true } })),
    )
    const d = await catalogo({ targetItemIds: [productos.A] })
    const orderId = await cuenta(['C', 'A'])
    await aplicar(orderId, d.id)
    await prisma.couponCode.create({ data: { discountId: d.id, code: `ANA-${randomUUID()}` } })
    await prisma.customerDiscount.create({ data: { customerId: ana.id, discountId: d.id } })
    await updateOrderDetails(venueId, orderId, { customerId: ana.id })
    await regalar(orderId, 'A')
    await updateOrderDetails(venueId, orderId, { customerId: eva.id })
    await prisma.discount.delete({ where: { id: d.id } })
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await total(orderId)).toBe(150)
  })

  it('anulan un producto regalado: su parte del descuento compartido se va con él y no pasa al otro', async () => {
    const mesa = async () => {
      const id = await cuenta(['A', 'B', 'C'])
      await aplicar(id, (await catalogo({ type: 'FIXED_AMOUNT', value: 69, targetItemIds: [productos.A, productos.B] })).id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await regalar(conCortesia, 'A', 'C')
    for (const id of [conCortesia, gemela]) await anular(id, 'A')
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)
    expect([await total(gemela), await total(conCortesia)]).toEqual([84.13, 84.13]) // B: 60 − 25.87 · C: 50
  })

  it('anulan un producto y dan otra cortesía: el primero regalado recupera su parte del descuento que compartían', async () => {
    const orderId = await cuenta(['A', 'B', 'C', 'C'])
    await aplicar(orderId, (await catalogo({ type: 'FIXED_AMOUNT', value: 20, targetItemIds: [productos.A, productos.C] })).id)
    await regalar(orderId, 'A')
    await anular(orderId, 'C')
    await regalar(orderId, 'B') // no lleva ese descuento
    const [a, b] = await cortesias(orderId)
    await quitar[camino](orderId, a.id)
    expect(await total(orderId)).toBe(135) // A: 100 − 10 · C: 50 − 5
    await quitar[camino](orderId, b.id)
    expect(await total(orderId)).toBe(195)
  })

  it('con un paquete en la cuenta, un fijo de toda la cuenta que dejó de caber vuelve entero', async () => {
    const orderId = await cuenta(['A', 'B', 'C'])
    const paquete = await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: 50 } })
    await prisma.orderItem.updateMany({ where: { orderId, productId: productos.C }, data: { creditPackId: paquete.id } })
    await applyManualDiscount(orderId, 'FIXED_AMOUNT', 90, 'Q', staffVenueId, undefined, 'Q', venueId, true)
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    expect(await total(orderId)).toBe(50) // sólo el paquete: de los $90 ya nada más caben $60
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await foto(orderId)).toEqual(antes)
  })

  it('anulan uno de los dos regalados: vuelve sólo la parte del que queda', async () => {
    const { orderId } = await fijoDeCategoria()
    await regalar(orderId, 'A', 'B')
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await voidItems(venueId, orderId, { itemIds: [(await renglonDe(orderId, 'B')).id], reason: 'Error', staffId, expectedVersion: version })
    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
    expect(Number(fila.amount)).toBe(50)
    expect((fila.reparto as any).renglones).toEqual({ [(await renglonDe(orderId, 'A')).id]: 5000 })
    expect(await total(orderId)).toBe(100)
  })

  it('el tope se llenó mientras tanto: vuelve igual y queda un uso arriba, con su aviso', async () => {
    const { orderId, d } = await conVeinte()
    await prisma.orderDiscount.updateMany({ where: { orderId, discountId: d.id }, data: { usoContado: true } })
    await prisma.discount.update({ where: { id: d.id }, data: { currentUses: 1, maxTotalUses: 1 } })
    await regalar(orderId, 'A')
    expect(await usosDe(d.id)).toBe(0)
    await prisma.discount.update({ where: { id: d.id }, data: { currentUses: 1 } }) // otra mesa tomó el último

    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    expect(await total(orderId)).toBe(130)
    expect(await usosDe(d.id)).toBe(2)
    expect(await prisma.activityLog.count({ where: { venueId, action: 'DESCUENTO_SOBRE_TOPE', entityId: orderId } })).toBe(1)
  })

  it('la promoción terminó y la apagaron: vuelve igual', async () => {
    const { orderId, d } = await conVeinte()
    const antes = await foto(orderId)
    await regalar(orderId, 'A')
    await prisma.discount.update({ where: { id: d.id }, data: { active: false, validUntil: new Date(Date.now() - 86_400_000) } })
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await foto(orderId)).toEqual(antes)
  })

  it('borraron el descuento del catálogo: vuelve con su nombre y su importe, sin liga', async () => {
    const { orderId, d } = await conVeinte()
    await regalar(orderId, 'A')
    await prisma.discount.delete({ where: { id: d.id } })
    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
    expect([fila.name, Number(fila.amount), fila.discountId, fila.usoContado]).toEqual([d.name, 20, null, false])
    expect(await total(orderId)).toBe(130)
  })

  it('vuelven a poner el mismo descuento por otro producto después de la cortesía: no rebaja dos veces', async () => {
    const orderId = await cuenta(['A', 'C'])
    const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
    await aplicar(orderId, d.id)
    await regalar(orderId, 'A')
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await addItemsToOrder(venueId, orderId, [{ productId: productos.B, quantity: 1 }] as any, version, true)
    await aplicar(orderId, d.id)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    expect(await total(orderId)).toBe(178) // 80 + 48 + 50
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBe(1)
  })

  it('la misma promoción fija puesta otra vez entre dos cortesías: da igual cuál quiten primero (Codex código r2 #2)', async () => {
    const totales: number[] = []
    for (const quitan of ['A y luego B', 'B y luego A', 'A, sin haber regalado B']) {
      const orderId = await cuenta(['A', 'C'])
      const d = await catalogo({ type: 'FIXED_AMOUNT', value: 80, scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
      await aplicar(orderId, d.id)
      await regalar(orderId, 'A')
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [{ productId: productos.B, quantity: 1 }] as any, version, true)
      await aplicar(orderId, d.id)
      if (quitan !== 'A, sin haber regalado B') await regalar(orderId, 'B')
      const cortesias = await prisma.orderDiscount.findMany({ where: { orderId, type: 'COMP' }, orderBy: { createdAt: 'asc' } })
      for (const { id } of quitan === 'B y luego A' ? cortesias.reverse() : cortesias) await quitar[camino](orderId, id)
      totales.push(await total(orderId))
    }
    expect(totales).toEqual([150, 150, 150]) // va una sola vez y manda la que se puso al final, con los $60 que le cupieron en B
  })

  it.each([
    ['desde la lista (sólo era de la anterior: no vuelve)', 'lista', 150],
    ['a mano en el producto (se queda aunque cambie la clienta: vuelve)', 'a mano', 130],
  ])('cambian de clienta con la cortesía puesta, y queda como la misma cuenta sin cortesía: %s', async (_, como, esperado) => {
    const [ana, eva] = await Promise.all(
      ['Ana', 'Eva'].map(firstName => prisma.customer.create({ data: { venueId, firstName }, select: { id: true } })),
    )
    const d = await catalogo({ targetItemIds: [productos.A] })
    const mesa = async () => {
      if (como === 'a mano') return cuenta(['C', { p: 'A', itemDiscountId: d.id, baja: 20 }])
      const id = await cuenta(['C', 'A'])
      await aplicar(id, d.id)
      return id
    }
    const [conCortesia, gemela] = [await mesa(), await mesa()]
    await prisma.couponCode.create({ data: { discountId: d.id, code: `ANA-${randomUUID()}` } })
    await prisma.customerDiscount.create({ data: { customerId: ana.id, discountId: d.id } })
    for (const id of [conCortesia, gemela]) await updateOrderDetails(venueId, id, { customerId: ana.id })

    await regalar(conCortesia, 'A')
    for (const id of [conCortesia, gemela]) await updateOrderDetails(venueId, id, { customerId: eva.id })
    await quitar[camino](conCortesia, (await laCortesia(conCortesia)).id)

    expect([await total(gemela), await total(conCortesia)]).toEqual([esperado, esperado])
  })

  it('un premio de sellos ya volvió a la clienta al dar la cortesía: no vuelve a la cuenta', async () => {
    const { id: customerId } = await prisma.customer.create({ data: { venueId, firstName: 'Sara' }, select: { id: true } })
    const card = await prisma.stampCard.create({
      data: { customerId, venueId, cycle: 1, stampsRequired: 1, stampsEarned: 1, completedAt: new Date() },
    })
    const premio = await prisma.stampReward.create({
      data: {
        stampCardId: card.id,
        customerId,
        venueId,
        rewardType: 'FREE_PRODUCT',
        rewardProductId: productos.A,
        rewardLabel: 'A gratis',
      },
    })
    const orderId = await cuenta(['A', 'C'])
    await updateOrderDetails(venueId, orderId, { customerId })
    await redeemStampReward(venueId, orderId, premio.id, { origen: { tipo: 'PANEL' }, staffId })
    await regalar(orderId, 'A')
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premio.id } })).status).toBe('PENDING')
    await quitar[camino](orderId, (await laCortesia(orderId)).id)

    expect(await total(orderId)).toBe(150)
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premio.id } })).status).toBe('PENDING')
  })

  it('le juntan otra cuenta mientras está la cortesía: al quitarla regresa lo suyo', async () => {
    const { orderId } = await conVeinte()
    const otra = await cuenta(['B'])
    await regalar(orderId, 'A')
    await mergeOrders(venueId, orderId, otra, staffId)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await total(orderId)).toBe(190)
  })

  it('el mismo descuento lo traía el producto y se le puso a otro después de la cortesía: cada uno se rebaja una vez', async () => {
    const d = await catalogo({ scope: 'CATEGORY', targetCategoryIds: [categoriaX] })
    const orderId = await cuenta(['B', 'C', { p: 'A', itemDiscountId: d.id, baja: 20 }])
    await regalar(orderId, 'A')
    await aplicar(orderId, d.id)
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    expect(await total(orderId)).toBe(178) // 80 + 48 + 50
  })

  it('con un abono: el saldo es el total de antes menos lo ya pagado', async () => {
    const { orderId } = await conVeinte()
    await regalar(orderId, 'A')
    await prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: 10,
        method: 'CASH',
        status: 'COMPLETED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 10,
      },
    })
    await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PARTIAL', paidAmount: 10, remainingBalance: 40 } })
    await quitar[camino](orderId, (await laCortesia(orderId)).id)
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect([Number(o.total), Number(o.remainingBalance)]).toEqual([130, 120])
  })

  it('un renglón del reparto mal guardado no traba la cuenta: se quita a precio lleno, como antes', async () => {
    const { orderId } = await conVeinte()
    await regalar(orderId, 'A')
    const c = await laCortesia(orderId)
    const reparto = { ...(c.reparto as object), mesa: [{ id: 3 }, null] }
    await prisma.orderDiscount.update({ where: { id: c.id }, data: { reparto: reparto as Prisma.InputJsonValue } })
    await quitar[camino](orderId, c.id)
    expect(await total(orderId)).toBe(150)
  })
})

/**
 * El que la caja pone sola en pesos rebaja por pieza: con 3 de C ($50) y «$10 menos», la fila guarda `value` 10 y `amount` 30. Al quitar la
 * cortesía vuelve lo que vio el cliente, no lo que el catálogo dice hoy: aquí el dueño siempre lo cambió, lo apagó o lo borró antes.
 */
describe.each(CAMINOS)('🔴 hz:2eb4740a:D14 — «$10 menos» por pieza, puesto solo, y una cortesía encima, por %s', camino => {
  async function mesa(
    otros: string[],
    { p = 'C', quantity = 3, enProductos = [p] }: { p?: string; quantity?: number; enProductos?: string[] } = {},
  ) {
    const targetItemIds = enProductos.map(x => productos[x])
    const d = await catalogo({ type: 'FIXED_AMOUNT', value: 10, targetItemIds, autoApplyInPos: true })
    const orderId = await cuenta(otros)
    await rondaConAutomatico(orderId, d, p, quantity)
    return { orderId, d }
  }
  const elDueno = (d: Discount, data: Prisma.DiscountUpdateInput) => prisma.discount.update({ where: { id: d.id }, data })
  const quitarla = async (orderId: string) => quitar[camino](orderId, (await laCortesia(orderId)).id)
  /** Lo que cobra el producto y cada descuento de la cuenta, con los productos a los que les quita algo. */
  async function comoQuedo(orderId: string, p = 'C') {
    const { items, orderDiscounts } = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: true, orderDiscounts: { orderBy: { createdAt: 'asc' } } },
    })
    const clave = (itemId: string) => {
      const { productId } = items.find(i => i.id === itemId)!
      return Object.keys(productos).find(k => productos[k] === productId)!
    }
    const partes = (reparto: any) => Object.entries<number>(reparto.renglones).filter(([, centavos]) => centavos > 0)
    const suyo = items.find(i => i.productId === productos[p])!
    return {
      renglon: [Number(suyo.total), Number(suyo.discountAmount), suyo.appliedDiscountId, suyo.isCortesia],
      filas: orderDiscounts.map(f => ({
        value: Number(f.value),
        amount: Number(f.amount),
        discountId: f.discountId,
        isAutomatic: f.isAutomatic,
        usoContado: f.usoContado,
        centavos: Object.fromEntries(partes(f.reparto).map(([id, centavos]) => [clave(id), centavos])),
      })),
    }
  }
  const TRES_DE_C = { value: 10, amount: 30, isAutomatic: true, usoContado: true, centavos: { C: 3000 } }

  it.each([
    ['le subió a $15', { value: 15 }],
    ['lo apagó', { active: false, autoApplyInPos: false, validUntil: new Date(Date.now() - 86_400_000) }],
  ])('el dueño ya %s: con la cortesía no cuestan nada y al quitarla vuelven sus $30', async (_, cambio) => {
    const { orderId, d } = await mesa(['A'])
    const antes = await foto(orderId)
    await elDueno(d, cambio)
    await regalar(orderId, 'C')
    expect([await total(orderId), await usosDe(d.id)]).toEqual([100, 0])

    await quitarla(orderId)

    expect(await comoQuedo(orderId)).toEqual({ renglon: [150, 30, d.id, false], filas: [{ ...TRES_DE_C, discountId: d.id }] })
    expect([await total(orderId), await usosDe(d.id)]).toEqual([220, 1]) // A 100 + C 120
    expect(await foto(orderId)).toEqual(antes)
  })

  it.each<[string, (orderId: string) => Promise<unknown>, number]>([
    ['anulan otro producto', orderId => anular(orderId, 'B'), 220],
    [
      'mueven la cuenta a otra mesa',
      async orderId => {
        const { id } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
        await moveOrderToTable(venueId, orderId, id)
      },
      280,
    ],
    [
      'intentan separarla, y no se deja,',
      async orderId => {
        const b = (await renglonDe(orderId, 'B')).id
        await expect(splitOrderItems(venueId, orderId, [b], staffId, { newLocalOrderId: randomUUID() })).rejects.toMatchObject({
          statusCode: 400,
          message: expect.stringContaining('Quita los descuentos'),
        })
      },
      280,
    ],
  ])('%s con la cortesía puesta: al quitarla vuelven los $30, y ya se separan con ellos', async (_, pasa, debe) => {
    const { orderId, d } = await mesa(['A', 'B'])
    await elDueno(d, { value: 15, active: false })
    await regalar(orderId, 'C')
    await pasa(orderId)
    expect(await total(orderId)).toBe(debe - 120)

    await quitarla(orderId)

    expect(await comoQuedo(orderId)).toEqual({ renglon: [150, 30, d.id, false], filas: [{ ...TRES_DE_C, discountId: d.id }] })
    expect([await total(orderId), await usosDe(d.id)]).toEqual([debe, 1])

    const c = (await renglonDe(orderId, 'C')).id
    const { created } = await splitOrderItems(venueId, orderId, [c], staffId, { newLocalOrderId: randomUUID() })
    expect([await total(orderId), await total(created.id)]).toEqual([debe - 120, 120])
  })

  it.each([
    ['$15', { value: 15 }, 15, 205],
    ['20 %', { type: 'PERCENTAGE', value: 20 }, 20, 200],
  ] as const)('el dueño lo cambió a %s y lo ponen a mano en la cuenta: nadie lo lleva dos veces', async (_, cambio, a, debe) => {
    const { orderId, d } = await mesa(['A'], { enProductos: ['A', 'C'] })
    await elDueno(d, cambio)
    await regalar(orderId, 'C')
    await aplicar(orderId, d.id)
    expect(await total(orderId)).toBe(100 - a)

    await quitarla(orderId)

    expect([await total(orderId), await usosDe(d.id)]).toEqual([debe, 2]) // A con el de la mano, C con sus $30 de la caja
    expect((await comoQuedo(orderId)).filas).toEqual([
      { ...TRES_DE_C, discountId: d.id },
      { value: a, amount: a, discountId: d.id, isAutomatic: false, usoContado: false, centavos: { A: a * 100 } }, // esa puerta suma su uso sin marcar la fila
    ])
  })

  it('el dueño lo borró del catálogo con la cortesía puesta: vuelven los $30, sin liga ni uso', async () => {
    const { orderId, d } = await mesa(['A'])
    await regalar(orderId, 'C')
    await prisma.discount.delete({ where: { id: d.id } })

    await quitarla(orderId)

    expect(await comoQuedo(orderId)).toEqual({
      renglon: [150, 30, null, false],
      filas: [{ ...TRES_DE_C, discountId: null, usoContado: false }],
    })
    expect(await total(orderId)).toBe(220)
  })

  it('un producto de $8 que ya había quedado en $0.00: la cortesía y su «Quitar» no lo mueven de ahí', async () => {
    const { orderId, d } = await mesa(['A'], { p: 'F', quantity: 1 })
    const antes = await foto(orderId)
    await elDueno(d, { value: 5 })
    await regalar(orderId, 'F')
    expect(await total(orderId)).toBe(100)

    await quitarla(orderId)

    expect(await comoQuedo(orderId, 'F')).toEqual({
      renglon: [8, 8, d.id, false],
      filas: [{ value: 10, amount: 8, discountId: d.id, isAutomatic: true, usoContado: true, centavos: { F: 800 } }],
    })
    expect(await total(orderId)).toBe(100)
    expect(await foto(orderId)).toEqual(antes)
  })
})

/**
 * La familia completa (Codex código r1): cuentas al azar con varios descuentos y de una a tres cortesías. Al quitar cada una, la cuenta queda
 * como una gemela que nunca la tuvo; al quitar la última, como estaba. Con semilla fija; `D16_CUENTAS=300 D16_SEMILLA=7` corre más.
 */
describe('🔴 hz:2eb4740a:D16 — cuentas al azar: quitar una cortesía deja la cuenta como si nunca se hubiera dado', () => {
  const semilla = Number(process.env.D16_SEMILLA ?? 1)
  const cuantas = Number(process.env.D16_CUENTAS ?? 12)
  const azar = (inicio: number) => {
    let a = inicio
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  /**
   * La cuenta por posición de producto: dos cuentas iguales dan lo mismo. Sin lo que sólo recuerda la cortesía y, mientras quede otra, sin un %
   * en $0: en una cuenta llena puede seguir en la lista (`recorteDeFila`, W7 A1) y no cobra nada.
   */
  async function comoSeVe(orderId: string, quedaOtra: boolean) {
    const o = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: true },
    })
    const lugar = new Map(o.items.map((x, i) => [x.id, i]))
    return {
      cuenta: [o.subtotal, o.discountAmount, o.taxAmount, o.total, o.remainingBalance].map(Number),
      renglones: o.items.map(i => [Number(i.total), Number(i.discountAmount), i.appliedDiscountId, i.isCortesia]),
      filas: o.orderDiscounts
        .filter(f => !quedaOtra || Number(f.amount) > 0)
        .map(f => {
          const suyos = Object.entries((f.reparto as any)?.renglones ?? {}).filter(([, c]) => (c as number) > 0)
          return JSON.stringify([
            f.name,
            Number(f.amount),
            Number(f.taxReduction),
            f.discountId,
            suyos.map(([id, c]) => [lugar.get(id), c]).sort((a, b) => (a[0] as number) - (b[0] as number)),
          ])
        })
        .sort(),
    }
  }

  const semillas = Array.from({ length: cuantas }, (_, i) => semilla * 1000 + i)
  type Mesa = { orderId: string; items: string[] }

  /** Una cuenta al azar que se puede armar las veces que haga falta, y a qué productos se les da cada cortesía. */
  async function cuentaAlAzar(r: () => number) {
    const entre = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
    const uno = <T>(xs: readonly T[]) => xs[entre(0, xs.length - 1)]
    const algunos = <T>(xs: readonly T[]) => {
      const elegidos = xs.filter(() => r() < 0.6)
      return elegidos.length > 0 ? elegidos : [uno(xs)]
    }
    const [A, B, C, D] = ['A', 'B', 'C', 'D'].map(p => productos[p])
    const lineas: Linea[] = ['A', 'B', 'C', 'D', ...Array.from({ length: entre(0, 2) }, () => uno(['A', 'B', 'C', 'D']))].map(p => ({ p }))
    const suelto = await catalogo({ targetItemIds: [A, B, C, D], value: 10 })
    for (const l of lineas) if (r() < 0.2) Object.assign(l, { itemDiscountId: suelto.id, baja: PRECIO[l.p] / 10 })
    const unDescuento = () => {
      const fijo = r() < 0.5
      return catalogo({
        type: fijo ? 'FIXED_AMOUNT' : 'PERCENTAGE',
        value: fijo ? entre(5, 140) : uno([10, 15, 33, 50, 80]),
        ...(r() < (fijo ? 0.3 : 0.6) ? { maxDiscountAmount: entre(10, 60) } : {}),
        ...(r() < 0.5 ? { scope: 'CATEGORY', targetCategoryIds: [categoriaX] } : { targetItemIds: algunos([A, B, C, D]) }),
      })
    }
    const deLista: Discount[] = []
    for (let i = entre(1, 4); i > 0; i--) deLista.push(await unDescuento())
    const alPrincipio = entre(0, deLista.length) // los demás sólo pueden entrar con la mesa ya andando (7007202)
    const aparte = r() < 0.5
    const tasas = lineas.map(() => uno([0, 0.08, 0.16]))
    const paquete = r() < 0.25 ? await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: 50 } }) : null
    const deCuenta = r() < 0.4 ? { tipo: uno(['PERCENTAGE', 'FIXED_AMOUNT'] as const), valor: entre(5, paquete ? 90 : 30) } : null
    const armar = async (): Promise<Mesa> => {
      const orderId = await cuenta(paquete ? [...lineas, 'C'] : lineas) // el paquete, al final: no se regala
      const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, take: 10 })
      if (paquete) await prisma.orderItem.update({ where: { id: items[lineas.length].id }, data: { creditPackId: paquete.id } })
      if (aparte) {
        const iva = items.map((x, i) => Math.round(Number(x.total) * (tasas[i] ?? 0) * 100) / 100)
        for (const [i, x] of items.entries()) await prisma.orderItem.update({ where: { id: x.id }, data: { taxAmount: iva[i] } })
        const taxAmount = Math.round(iva.reduce((s, x) => s + x, 0) * 100) / 100
        await prisma.order.update({ where: { id: orderId }, data: { contratoDePrecio: 'IVA_APARTE', taxAmount } })
        await recalcular(orderId)
      }
      for (const d of deLista.slice(0, alPrincipio)) await applyDiscountToOrder(orderId, d.id, staffVenueId, undefined, venueId, true) // el que ya no cabe, no entra
      if (deCuenta) await applyManualDiscount(orderId, deCuenta.tipo, deCuenta.valor, 'Cuenta', staffVenueId, undefined, 'Q', venueId, true)
      await recalcular(orderId)
      return { orderId, items: items.map(x => x.id) }
    }
    const grupos: number[][] = Array.from({ length: entre(1, 3) }, () => [])
    lineas.forEach((_, i) => r() < 0.75 && uno(grupos).push(i))
    const dadas = grupos.filter(g => g.length > 0)
    return { armar, dadas, descuentos: [...deLista, suelto].map(d => d.id), productosDeLaCuenta: lineas.length, unDescuento, entre, uno }
  }
  const dar = (c: Mesa, g: number[]) =>
    compItems(venueId, c.orderId, { itemIds: g.map(i => c.items[i]), reason: 'Q', staffId, performedBy: staffId })
  /** Un fijo que cupo igual en productos con otro IVA cuesta lo mismo y mueve unos centavos de IVA aparte (hz:2a215c44:D1; 7004138, 7003060). */
  const sinIva = async (orderId: string) => {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    return Number(o.total.minus(o.contratoDePrecio === 'IVA_APARTE' ? o.taxAmount : 0))
  }
  /** «Quitar» una cortesía nunca sube la cuenta más de lo que valen sus productos: a los demás no les quita su descuento (Codex código r4 #1). */
  const quitarSinEncarecer = async (camino: (typeof CAMINOS)[number], orderId: string, id: string) => {
    const antes = await sinIva(orderId)
    const { appliedToItemIds, reparto } = await prisma.orderDiscount.findUniqueOrThrow({ where: { id } })
    const suyos = [...new Set([...appliedToItemIds, ...Object.keys((reparto as any).renglones)])]
    const items = await prisma.orderItem.findMany({ where: { id: { in: suyos } }, take: 20 })
    await quitar[camino](orderId, id)
    const valen = items.reduce((t, x) => t + Number(x.total), 0) // sin IVA: un descuento con tope que vuelve a repartirse sí mueve el impuesto
    expect(Math.round(((await sinIva(orderId)) - antes - valen) * 100)).toBeLessThanOrEqual(0)
  }

  it.each(semillas)('cuenta %i', async n => {
    const { armar, dadas, uno } = await cuentaAlAzar(azar(n))
    const mesa = await armar()
    const quedan = new Map<string, number[]>()
    for (const g of dadas) {
      await dar(mesa, g)
      const ultima = (await cortesias(mesa.orderId)).find(c => !quedan.has(c.id))!
      quedan.set(ultima.id, g)
    }
    while (quedan.size > 0) {
      const id = uno([...quedan.keys()])
      await quitarSinEncarecer(uno(CAMINOS), mesa.orderId, id)
      quedan.delete(id)
      const gemela = await armar()
      for (const g of quedan.values()) await dar(gemela, g)
      expect(await comoSeVe(mesa.orderId, quedan.size > 0)).toEqual(await comoSeVe(gemela.orderId, quedan.size > 0))
    }
    expect(await prisma.orderDiscount.count({ where: { orderId: mesa.orderId, reparto: { path: ['mesa'], not: Prisma.AnyNull } } })).toBe(0)
  })

  /**
   * Y con la cortesía puesta la mesa sigue viva: agregan, cambian piezas, anulan, ponen y quitan descuentos (Codex código r2). Lo mismo se le
   * hace a una gemela sin cortesías y al final cobran igual. Si a una se le puede hacer y a la otra no (el descuento por quitar está escondido
   * bajo la cortesía), ya no son la misma historia y no se comparan.
   */
  const van = { corridas: 0, comparadas: 0, aFavor: [] as string[] }
  afterAll(() => {
    if (process.env.D16_CUENTAS && van.aFavor.length > 0) process.stdout.write(`a favor del cliente: ${van.aFavor.join(' · ')}\n`)
    expect(van.comparadas).toBeGreaterThanOrEqual(van.corridas / 3)
    expect(van.aFavor.length).toBeLessThanOrEqual(1 + van.comparadas / 50)
  })
  /**
   * Lo que los fijos que se ven le quitan a cada producto, por su lugar en la cuenta: `[catálogo o «cuenta», [centavos por lugar]]`. Sin los que
   * puso la caja: cada uno vive en su producto y no se mueve.
   */
  const losFijos = async (orderId: string) => {
    const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, select: { id: true }, take: 30 })
    const fijos = { orderId, isComp: false, isAutomatic: false, type: 'FIXED_AMOUNT' as const }
    const filas = await prisma.orderDiscount.findMany({ where: fijos, orderBy: { createdAt: 'asc' }, take: 20 })
    return new Map(
      filas.map(f => [f.discountId ?? 'cuenta', items.map(x => ((f.reparto as any)?.renglones?.[x.id] ?? 0) as number)] as const),
    )
  }
  it.each(semillas)('cuenta %i, y la mesa cambia en medio', async n => {
    van.corridas++
    const r = azar(n)
    const { armar, dadas, descuentos, productosDeLaCuenta, entre, uno } = await cuentaAlAzar(r)
    const [mesa, gemela] = [await armar(), await armar()]
    const agregar = async (c: Mesa, productId: string, quantity: number) => {
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })
      await addItemsToOrder(venueId, c.orderId, [{ productId, quantity }] as any, version, true)
      return true
    }
    const algoPasa = () => {
      const [que, i, producto, discountId, cantidad] = [
        r(),
        entre(0, productosDeLaCuenta - 1),
        uno(['A', 'B', 'C', 'D']),
        uno(descuentos),
        entre(1, 3),
      ]
      return async (c: Mesa): Promise<unknown> => {
        const item = await prisma.orderItem.findUnique({ where: { id: c.items[i] } })
        if (que < 0.18) return agregar(c, productos[producto], 1)
        if (que < 0.3) {
          const d = await prisma.discount.findUniqueOrThrow({ where: { id: discountId } })
          await rondaConAutomatico(c.orderId, d, producto, d.type === 'PERCENTAGE' ? 1 : cantidad)
          return !!(await prisma.orderDiscount.count({ where: { orderId: c.orderId, isAutomatic: true } }))
        }
        // Otra ronda del mismo producto. Cambiar las piezas de un renglón ya guardado no: sólo lo hace «Órdenes» de la TPV (legacy).
        if (que < 0.45) return !!item && agregar(c, item.productId!, cantidad)
        if (que < 0.6) {
          const { version } = await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })
          return !!item && !!(await voidItems(venueId, c.orderId, { itemIds: [item.id], reason: 'Q', staffId, expectedVersion: version }))
        }
        if (que < 0.7) return !!item && !!(await compOrderItem({ venueId, orderId: c.orderId, itemId: item.id, reason: 'Q', staffId }))
        if (que < 0.85) {
          const puesto = await applyDiscountToOrder(c.orderId, discountId, staffVenueId, undefined, venueId, true)
          const { type } = await prisma.discount.findUniqueOrThrow({ where: { id: discountId } })
          // Un fijo guarda lo que le cupo y dónde (hz:2a215c44:D1): si le cupo distinto, es otra historia (7004138: el IVA aparte cambia).
          return puesto.success && (type === 'PERCENTAGE' || JSON.stringify((await losFijos(c.orderId)).get(discountId)))
        }
        const puesto = que < 0.92 ? { discountId, reparto: { path: ['espejo'], equals: false } } : { isAutomatic: true }
        const fila = await prisma.orderDiscount.findFirst({ where: { orderId: c.orderId, ...puesto }, orderBy: { createdAt: 'asc' } })
        if (fila) await quitar.tpv(c.orderId, fila.id)
        return !!fila
      }
    }
    // Con la cortesía puesta un fijo ya rebaja más a un producto que sin ella: eso se respeta al quitarla (7005126, 9005162, Codex código r6 #2). O
    // vuelve con lo que hoy le cabe: mientras estuvo tapado no se achicó por un % que ya bajó (9305296).
    let seVeMas = false
    const mirarLosFijos = async () => {
      const [suyos, otros] = [await losFijos(mesa.orderId), await losFijos(gemela.orderId)]
      seVeMas ||= [...suyos].some(([d, partes]) => partes.some((c, lugar) => c > (otros.get(d)?.[lugar] ?? 0)))
    }
    const unCambio = async () => {
      const hacer = algoPasa()
      const [enLaMesa, enLaGemela] = [await hacer(mesa).catch(() => false), await hacer(gemela).catch(() => false)]
      await mirarLosFijos()
      return enLaMesa === enLaGemela
    }
    const enMedio = async () => {
      for (let i = entre(0, 3); i > 0; i--) if (!(await unCambio())) return false
      return true
    }
    const quedan: string[] = []
    for (const g of dadas) {
      const porRegalar = { id: { in: g.map(i => mesa.items[i]) }, isCortesia: false } // lo anulado o que ya regaló la tableta, no
      const siguen = await prisma.orderItem.findMany({ where: porRegalar, select: { id: true }, take: 10 })
      const vivos = g.filter(i => siguen.some(x => x.id === mesa.items[i]))
      if (vivos.length === 0) continue
      await dar(mesa, vivos)
      quedan.push(...(await cortesias(mesa.orderId)).map(c => c.id).filter(id => !quedan.includes(id)))
      if (!(await enMedio())) return
    }
    while (quedan.length > 0) {
      const [id] = quedan.splice(entre(0, quedan.length - 1), 1)
      const sigue = await prisma.orderDiscount.findUnique({ where: { id } }) // sin ella si anularon todo lo que regalaba
      if (sigue) await quitarSinEncarecer(uno(CAMINOS), mesa.orderId, id)
      if (quedan.length > 0 && !(await enMedio())) return
    }
    van.comparadas++
    await mirarLosFijos()
    const [cobra, sinCortesias] = [await total(mesa.orderId), await total(gemela.orderId)]
    if (!seVeMas || cobra >= sinCortesias) return expect(cobra).toBe(sinCortesias) // nunca más caro
    van.aFavor.push(`${n}: $${cobra} y no $${sinCortesias}`)
  })

  /** Anula el producto de ese lugar, si sigue en la cuenta y no es cortesía. */
  const anularUno = async (m: Mesa, i: number) => {
    const { version, items } = await prisma.order.findUniqueOrThrow({
      where: { id: m.orderId },
      select: {
        version: true,
        items: { where: { id: m.items[i] ?? '', isCortesia: false, creditPackId: null }, select: { id: true }, take: 1 },
      },
    })
    if (items.length > 0) await voidItems(venueId, m.orderId, { itemIds: [items[0].id], reason: 'Q', staffId, expectedVersion: version })
  }

  // Los descuentos que ponen ENTRE las cortesías: quitar una no encarece lo demás, y al final da igual cuál quitaron primero.
  it.each(semillas)('cuenta %i, con descuentos puestos entre cortesías', async n => {
    const { armar, dadas, unDescuento, entre, uno } = await cuentaAlAzar(azar(n))
    const mesas = [await armar(), await armar()]
    for (const g of dadas) {
      const puestos = [await unDescuento(), await unDescuento(), await unDescuento()]
      const [anulan, quitan] = [entre(0, 9), entre(0, 9)] // en la mitad de las cuentas, además anulan un producto o quitan un descuento
      for (const m of mesas) {
        if ((await prisma.orderItem.count({ where: { id: { in: g.map(i => m.items[i]) }, isCortesia: false } })) === 0) continue // ya los anularon
        await dar(m, g)
        await anularUno(m, anulan)
        // Poner dos, quitar uno y poner otro mueve un fijo a otro producto que en la copia (Codex código r6 #1).
        const poner = (d: Discount) => applyDiscountToOrder(m.orderId, d.id, staffVenueId, undefined, venueId, true).catch(() => null) // el que no cabe, no entra
        for (const d of puestos.slice(0, 2)) await poner(d)
        const deLista = await prisma.orderDiscount.findMany({
          where: { orderId: m.orderId, isComp: false },
          orderBy: { createdAt: 'asc' },
          take: 20,
        })
        if (deLista[quitan]) await quitar.movil(m.orderId, deLista[quitan].id)
        await poner(puestos[2])
      }
    }
    for (const [i, m] of mesas.entries()) {
      const ids = (await cortesias(m.orderId)).map(c => c.id)
      for (const id of i === 0 ? ids : ids.reverse()) await quitarSinEncarecer(uno(CAMINOS), m.orderId, id)
    }
    expect(await sinIva(mesas[1].orderId)).toBe(await sinIva(mesas[0].orderId))
  })

  /**
   * Lo que llega a que lo que se ve gane (Codex código r6 y r7; al azar casi nunca sale): un % con tope que comparte el producto regalado, un fijo que
   * por él cabe en otro producto, quitan el % y ponen otro fijo ahí. Antes o después de la cortesía, con una o dos, y anulando o regalando otro.
   */
  it.each(semillas)('cuenta %i, con un fijo que cambia de producto', async n => {
    const r = azar(n)
    const entre = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
    const [regalado, otro, tercero, cuarto] = [...'ABCDE'].sort(() => r() - 0.5)
    const propio =
      r() < 0.3
        ? await catalogo({
            value: 60,
            maxDiscountAmount: 80,
            targetItemIds: [regalado, otro].map(x => productos[x]),
          })
        : null
    const orderId = await cuenta(
      [...'ABCDE'].map(p => (propio && p === regalado ? { p, itemDiscountId: propio.id, baja: PRECIO[p] * 0.6 } : p)),
    )
    const poner = async (data: Partial<Prisma.DiscountUncheckedCreateInput>, ...p: string[]) => {
      const d = await catalogo({
        ...data,
        targetItemIds: p.map(x => productos[x]),
      })
      await applyDiscountToOrder(orderId, d.id, staffVenueId, undefined, venueId, true).catch(() => null) // el que no cabe, no entra
      return d.id
    }
    const fijo = (...p: string[]) => poner({ type: 'FIXED_AMOUNT', value: entre(20, 110) }, ...p)
    const seguir = async (p: string, hacer: (id: string, p: string) => Promise<unknown>) =>
      (await prisma.orderItem.findFirst({
        where: { orderId, productId: productos[p], isCortesia: false },
      })) && (await hacer(orderId, p))
    const antes = r() < 0.5
    if (r() < 0.5) await fijo(regalado)
    if (!antes) await regalar(orderId, regalado)
    if (r() < 0.5) await regalar(orderId, cuarto)
    if (propio && !antes && r() < 0.7) await aplicar(orderId, propio.id).catch(() => null) // el mismo, puesto otra vez
    const conTope = await poner(
      {
        value: [40, 50, 60, 80][entre(0, 3)],
        maxDiscountAmount: entre(40, 130),
      },
      regalado,
      otro,
    )
    await fijo(...(r() < 0.5 ? [otro, tercero] : [regalado, otro, tercero]))
    if (antes) await regalar(orderId, regalado)
    if (r() < 0.4) await seguir(tercero, r() < 0.5 ? anular : regalarEnTableta)
    const suya = await prisma.orderDiscount.findFirst({
      where: { orderId, discountId: conTope },
    })
    if (suya && r() < 0.9) await quitar.tpv(orderId, suya.id)
    for (let i = entre(1, 2); i > 0; i--) await fijo(...(r() < 0.7 ? [otro] : [otro, tercero]))
    for (const c of (await cortesias(orderId)).filter(x => (x.reparto as any)?.espejo).sort(() => r() - 0.5))
      await quitarSinEncarecer(CAMINOS[entre(0, 1)], orderId, c.id)
  })
})
