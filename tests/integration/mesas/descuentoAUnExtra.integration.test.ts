/**
 * 🔴 DINERO — un descuento dirigido a un extra («50 % en leches») rebaja el extra en TODAS las piezas que lo cobraron
 * (hz:a9657299:D2). Postgres REAL: la ronda entra por el controlador de Mesas y el descuento por la puerta de la terminal.
 *
 * El caso: 2 cafés de $15 con leche de $15 en un renglón ($60). Bajaba $7.50 (una leche); debe bajar $15.
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder as rutaConRed } from '@/controllers/mobile/order.mobile.controller'
import { applyPredefinedDiscount, getAvailableDiscounts, removeDiscount } from '@/services/tpv/discount.tpv.service'
import { addItemsToOrder, compItems, voidItems } from '@/services/tpv/order.tpv.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { applyAutomaticDiscounts } from '@/services/dashboard/discountEngine.service'
import { descuentoDeCuentaPorRenglon } from '@/services/fiscal/descuentoPorRenglon'
import { comoJson, nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
import { filasDeLaOrden, renglonesParaReparto, sincronizarRepartos } from '@/services/shared/repartoDescuentoTx'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `dex-${randomUUID().slice(0, 8)}`
let venueId: string
let staffId: string
let staffVenueId: string
let categoryId: string

type Menu = { cafe: string; grupo: string; avena: string; coco: string }
/** Un café de $15 y dos leches del mismo grupo: avena $15 y coco $10. */
async function menu(producto: { soldByWeight?: boolean } = {}): Promise<Menu> {
  const cafe = await prisma.product.create({ data: { venueId, categoryId, name: 'Café', sku: randomUUID(), price: 15, ...producto } })
  const grupo = await prisma.modifierGroup.create({
    data: { venueId, name: `Leches ${randomUUID().slice(0, 6)}`, allowMultiple: true },
  })
  const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Leche de avena', price: 15 } })
  const coco = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Leche de coco', price: 10 } })
  return { cafe: cafe.id, grupo: grupo.id, avena: avena.id, coco: coco.id }
}
async function cuentaAbierta(): Promise<string> {
  const mesa = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
  return (await assignTable(venueId, mesa.id, staffId, 2)).order.id
}
const versionDe = async (orderId: string) => (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).version
/** «Enviar» de Mesas, por el controlador. */
async function enviar(orderId: string, items: unknown[]) {
  let error: unknown
  const res = { status: () => res, json: () => res } as unknown as Response
  await rutaConRed(
    {
      params: { venueId, orderId },
      body: { items, version: await versionDe(orderId) },
      authContext: { userId: staffId, venueId },
    } as unknown as Request,
    res,
    e => (error = e),
  )
  if (error) throw error
}
async function cuentaCon(items: unknown[]) {
  const orderId = await cuentaAbierta()
  await enviar(orderId, items)
  return orderId
}
/** Un renglón escrito tal cual (delivery, reserva): cada uno guarda sus extras a su manera. */
async function cuentaConRenglon(renglon: Omit<Prisma.OrderItemUncheckedCreateInput, 'orderId' | 'taxAmount'>) {
  const orderId = await cuentaAbierta()
  await prisma.orderItem.create({ data: { ...renglon, orderId, taxAmount: 0 } })
  const total = renglon.total
  await prisma.order.update({ where: { id: orderId }, data: { subtotal: total, total, remainingBalance: total } })
  return orderId
}
const enLeches = (m: Menu, mas: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
  prisma.discount
    .create({
      data: { venueId, name: 'En leches', type: 'PERCENTAGE', value: 50, scope: 'MODIFIER', targetModifierIds: [m.avena], ...mas },
    })
    .then(d => d.id)
const aplicar = (orderId: string, discountId: string) => applyPredefinedDiscount(venueId, orderId, discountId, staffVenueId, {})

/** Lo que quedó guardado: la cuenta, la fila y la parte de cada renglón (centavos). */
async function guardado(orderId: string) {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { orderDiscounts: true } })
  const [fila] = o.orderDiscounts
  const reparto = fila?.reparto as { renglones: Record<string, number> } | null
  return {
    total: Number(o.total),
    descuento: Number(o.discountAmount),
    fila: fila ? Number(fila.amount) : null,
    partes: Object.values(reparto?.renglones ?? {}).sort((a, b) => a - b),
  }
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Caja', lastName: 'Uno', active: true } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })).id
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${fixture}` } })).id
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('un descuento dirigido a un extra, por pieza', () => {
  it.each([
    [1, 7.5, 22.5],
    [2, 15, 45],
    [3, 22.5, 67.5],
  ])('%i café(s) con leche: 50 %% en leches baja $%d y la cuenta queda en $%d', async (quantity, baja, queda) => {
    const m = await menu()
    const orderId = await cuentaCon([{ productId: m.cafe, quantity, modifierIds: [m.avena] }])
    const id = await enLeches(m)

    const enLaLista = (await getAvailableDiscounts(venueId, orderId)).find(d => d.id === id)
    expect(enLaLista?.estimatedSavings).toBe(baja)
    expect(await aplicar(orderId, id)).toMatchObject({ success: true, amount: baja, newOrderTotal: queda })
    expect(await guardado(orderId)).toEqual({ total: queda, descuento: baja, fila: baja, partes: [baja * 100] })
  })

  it('el mismo extra elegido dos veces en 2 piezas: cuentan las cuatro leches', async () => {
    const m = await menu()
    await prisma.modifierGroup.update({ where: { id: m.grupo }, data: { allowRepeat: true } })
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 2, modifierIds: [m.avena, m.avena] }]) // (15 + 30) × 2 = 90
    expect(await aplicar(orderId, await enLeches(m))).toMatchObject({ success: true, amount: 30, newOrderTotal: 60 })
  })

  it('dos extras del mismo grupo: por extra sólo el suyo, por grupo los dos', async () => {
    const m = await menu()
    const items = [{ productId: m.cafe, quantity: 2, modifierIds: [m.avena, m.coco] }] // (15 + 15 + 10) × 2 = 80
    expect(await aplicar(await cuentaCon(items), await enLeches(m))).toMatchObject({ amount: 15, newOrderTotal: 65 })
    const porGrupo = await enLeches(m, { scope: 'MODIFIER_GROUP', targetModifierIds: [], targetModifierGroupIds: [m.grupo] })
    expect(await aplicar(await cuentaCon(items), porGrupo)).toMatchObject({ amount: 25, newOrderTotal: 55 })
  })

  it('dos renglones: la parte de cada uno va con sus piezas', async () => {
    const m = await menu()
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 3, modifierIds: [m.avena] },
      { productId: m.cafe, quantity: 1, modifierIds: [m.avena], notes: 'para llevar' },
    ])
    expect(await aplicar(orderId, await enLeches(m))).toMatchObject({ amount: 30, newOrderTotal: 90 })
    expect((await guardado(orderId)).partes).toEqual([750, 2250])
  })

  it.each([
    ['fijo de $20, cabe en los $30 de leche', { type: 'FIXED_AMOUNT', value: 20 }, 20],
    ['fijo de $100: nunca más que los $30 que se cobraron por la leche', { type: 'FIXED_AMOUNT', value: 100 }, 30],
    ['50 % con tope de $10', { maxDiscountAmount: 10 }, 10],
    ['cortesía: regala las dos leches', { type: 'COMP', value: 100 }, 30],
  ] as const)('2 cafés con leche, %s', async (_caso, regla, baja) => {
    const m = await menu()
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 2, modifierIds: [m.avena] }])
    expect(await aplicar(orderId, await enLeches(m, regla))).toMatchObject({ success: true, amount: baja, newOrderTotal: 60 - baja })
    expect((await guardado(orderId)).partes).toEqual([baja * 100])
  })

  it('por peso con un extra: la pesada es una pieza y el extra se cobra una vez', async () => {
    const m = await menu({ soldByWeight: true })
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 1, weightQuantity: 0.5, modifierIds: [m.avena] }]) // 7.50 + 15
    expect(await aplicar(orderId, await enLeches(m))).toMatchObject({ amount: 7.5, newOrderTotal: 15 })
  })
})

// Codex r1: la rebaja de un extra sale sólo de su renglón y sólo de lo que le queda; lo que no cabe no se va al café ni a otro producto.
describe('con otro descuento o una cortesía en la cuenta', () => {
  const fijoAlCafe = (cafe: string, value: number) =>
    prisma.discount
      .create({ data: { venueId, name: 'Al café', type: 'FIXED_AMOUNT', value, scope: 'ITEM', targetItemIds: [cafe] } })
      .then(d => d.id)
  const pan = () =>
    prisma.product
      .create({ data: { venueId, categoryId, name: 'Pan', sku: randomUUID(), price: 40 } })
      .then(p => ({ productId: p.id, quantity: 1 }))
  const renglonDe = async (orderId: string, productId: string) =>
    (await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId }, orderBy: { createdAt: 'asc' } })).id
  /** La fila del descuento, lo que de verdad reparte y la cuenta. Fila ≠ reparto = dinero sin respaldo en ningún producto. */
  async function filaDe(orderId: string, discountId: string) {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { orderDiscounts: true } })
    const f = o.orderDiscounts.find(d => d.discountId === discountId)!
    const partes = Object.values((f.reparto as { renglones: Record<string, number> }).renglones)
    return { total: Number(o.total), fila: Number(f.amount), reparte: partes.reduce((a, b) => a + b, 0) / 100 }
  }

  it.each([
    ['50 %', {}],
    ['cortesía', { type: 'COMP', value: 100 }],
  ] as const)('%s: al café sólo le quedan $10, así que baja $10 y no toca el pan', async (_caso, regla) => {
    const m = await menu()
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 2, modifierIds: [m.avena] }, await pan()]) // 60 + 40
    await aplicar(orderId, await fijoAlCafe(m.cafe, 50))
    const id = await enLeches(m, regla)
    expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.id === id)?.estimatedSavings).toBe(10)
    expect(await aplicar(orderId, id)).toMatchObject({ success: true, amount: 10, newOrderTotal: 40 })
    expect(await filaDe(orderId, id)).toEqual({ total: 40, fila: 10, reparte: 10 })
  })

  it('un renglón topado no le pasa su rebaja al otro: $10 en uno y $15 en el otro', async () => {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    await aplicar(orderId, await fijoAlCafe(m.cafe, 50))
    const id = await enLeches(m, { targetModifierIds: [m.avena, n.avena] })
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 25, newOrderTotal: 45 })
    expect(await filaDe(orderId, id)).toEqual({ total: 45, fila: 25, reparte: 25 })
  })

  it('una ronda regalada no cuenta: $45 fijos en leches bajan sólo los $30 de la otra ronda', async () => {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    await compItems(venueId, orderId, { itemIds: [await renglonDe(orderId, m.cafe)], reason: 'Invitación', staffId })
    const id = await enLeches(m, { type: 'FIXED_AMOUNT', value: 45, targetModifierIds: [m.avena, n.avena] })
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 30, newOrderTotal: 30 })
    expect(await filaDe(orderId, id)).toEqual({ total: 30, fila: 30, reparte: 30 })
  })

  // hz:dffff673:D1: la cortesía del POS deja el renglón en $0 y ahora cuenta su extra por pieza; el descuento sigue sin darle parte.
  it.each([
    ['fijo de $45', { type: 'FIXED_AMOUNT', value: 45 }, 30],
    ['50 %', {}, 15],
    ['cortesía', { type: 'COMP', value: 100 }, 30],
  ] as const)('una ronda regalada desde el POS tampoco cuenta, %s: baja sólo la otra ronda', async (_caso, regla, baja) => {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    await compOrderItem({ venueId, orderId, itemId: await renglonDe(orderId, m.cafe), reason: 'Invitación', staffId })
    const id = await enLeches(m, { ...regla, targetModifierIds: [m.avena, n.avena] })
    expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.id === id)?.estimatedSavings).toBe(baja)
    expect(await aplicar(orderId, id)).toMatchObject({ amount: baja, newOrderTotal: 60 - baja })
    expect(await filaDe(orderId, id)).toEqual({ total: 60 - baja, fila: baja, reparte: baja })
  })

  it('si otro descuento crece después y le quita lugar, guarda lo que le cabe', async () => {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    const alCafe = { scope: 'ITEM', value: 80, maxDiscountAmount: 50, targetModifierIds: [], targetItemIds: [m.cafe, n.cafe] } as const
    await aplicar(orderId, await enLeches(m, { ...alCafe, targetItemIds: [...alCafe.targetItemIds], targetModifierIds: [] })) // $25 y $25
    const id = await enLeches(m)
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 15 })
    const itemId = await renglonDe(orderId, n.cafe)
    await voidItems(venueId, orderId, { itemIds: [itemId], reason: 'Error', staffId, expectedVersion: await versionDe(orderId) })
    expect(await filaDe(orderId, id)).toEqual({ total: 0, fila: 12, reparte: 12 }) // el 80 % se lleva $48 de $60
  })

  it.each([
    ['se regala', (orderId: string, itemId: string) => compItems(venueId, orderId, { itemIds: [itemId], reason: 'Invitación', staffId })],
    [
      'se anula',
      async (orderId: string, itemId: string) =>
        voidItems(venueId, orderId, { itemIds: [itemId], reason: 'Error', staffId, expectedVersion: await versionDe(orderId) }),
    ],
  ] as const)('después %s un café: el otro conserva sus $15, no recibe los del primero', async (_caso, quitar) => {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    const id = await enLeches(m, { targetModifierIds: [m.avena, n.avena] })
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 30, newOrderTotal: 90 })
    await quitar(orderId, await renglonDe(orderId, m.cafe))
    expect(await filaDe(orderId, id)).toEqual({ total: 45, fila: 15, reparte: 15 })
  })
})

describe('donde el extra se guarda por RENGLÓN no se multiplica', () => {
  it('delivery: el proveedor ya mandó el extra de todo el renglón, aunque su total parezca por pieza', async () => {
    const m = await menu()
    const orderId = await cuentaConRenglon({
      productId: m.cafe,
      quantity: 2,
      unitPrice: 15,
      total: 60,
      originSystem: 'DELIVERY_PLATFORM',
      modifiers: { create: [{ modifierId: m.avena, name: 'Leche de avena', quantity: 1, price: 15 }] },
    } as Omit<Prisma.OrderItemUncheckedCreateInput, 'orderId' | 'taxAmount'>)
    expect(await aplicar(orderId, await enLeches(m))).toMatchObject({ amount: 7.5, newOrderTotal: 52.5 })
  })

  it('reserva de 2 lugares: el extra guardado ya son los dos', async () => {
    const m = await menu()
    const orderId = await cuentaConRenglon({
      productId: m.cafe,
      quantity: 2,
      unitPrice: 15,
      total: 60, // 15 × 2 + 30
      modifiers: { create: [{ modifierId: m.avena, name: 'Leche de avena', quantity: 1, price: 30 }] },
    })
    expect(await aplicar(orderId, await enLeches(m))).toMatchObject({ amount: 15, newOrderTotal: 45 })
  })
})

describe('la cantidad cambia', () => {
  /** El carrito completo de la terminal: la única puerta que cambia la cantidad de un renglón ya guardado. */
  async function cambiarCantidad(orderId: string, m: Menu, quantity: number) {
    await addItemsToOrder(venueId, orderId, [{ productId: m.cafe, quantity, modifierIds: [m.avena] }] as any, await versionDe(orderId))
  }

  it('antes del descuento, o quitándolo y poniéndolo otra vez: se calcula con las piezas de ese momento', async () => {
    const m = await menu()
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 1, modifierIds: [m.avena] }])
    await cambiarCantidad(orderId, m, 3)
    const id = await enLeches(m)
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 22.5, newOrderTotal: 67.5 })

    const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
    await removeDiscount(venueId, orderId, fila.id)
    await cambiarCantidad(orderId, m, 2)
    expect(await aplicar(orderId, id)).toMatchObject({ amount: 15, newOrderTotal: 45 })
  })

  // Un % de extras no lleva ámbito y el recálculo no lo re-deriva (plan de IVA B2, Codex r2 N1): conserva el importe con que se aplicó.
  it.each([
    [3, 15, 75],
    [1, 15, 15],
  ])('con el descuento ya puesto sobre 2 piezas, a %i: conserva sus $%d y la cuenta queda en $%d', async (quantity, baja, queda) => {
    const m = await menu()
    const orderId = await cuentaCon([{ productId: m.cafe, quantity: 2, modifierIds: [m.avena] }])
    await aplicar(orderId, await enLeches(m))
    await cambiarCantidad(orderId, m, quantity)
    expect(await guardado(orderId)).toEqual({ total: queda, descuento: baja, fila: baja, partes: [baja * 100] })
  })
})

/**
 * Codex r2, diseño A: el tope es de cada EXTRA. Lo que uno o varios descuentos a extras rebajan nunca pasa de lo que costaron, lo que no
 * cabe se pierde, y la cuenta cobra lo mismo en cualquier orden.
 */
describe('hz:a9657299:D2 — el tope es de cada extra', () => {
  type Renglon = { total: number; cafe?: Menu; productId?: string; quantity?: number; extra?: number; iva?: number; combo?: boolean }
  const producto = (mas: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
    prisma.product.create({ data: { venueId, categoryId, name: 'Pan', sku: randomUUID(), price: 40, ...mas } }).then(p => p.id)
  /** La cuenta tal cual, un renglón por elemento, y los ids de sus renglones en ese orden. `cafe`: con su leche (por omisión 2 × $15). */
  async function cuenta(renglones: Renglon[], contratoDePrecio: 'IVA_INCLUIDO' | 'IVA_APARTE' = 'IVA_INCLUIDO') {
    const orderId = await cuentaAbierta()
    const ids: string[] = []
    for (const r of renglones) {
      const quantity = r.quantity ?? (r.cafe ? 2 : 1)
      const extra = r.extra ?? 15
      let orderPromotionId: string | undefined
      if (r.combo) {
        const promo = await prisma.promotion.create({ data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })
        const cents = Math.round(r.total * 100)
        orderPromotionId = (
          await prisma.orderPromotion.create({
            data: {
              orderId,
              promotionId: promo.id,
              instanceId: randomUUID(),
              snapshotJson: {},
              grossCents: cents,
              discountCents: 0,
              netCents: cents,
            },
          })
        ).id
      }
      const item = await prisma.orderItem.create({
        data: {
          orderId,
          productId: r.cafe?.cafe ?? r.productId ?? (await producto()),
          productName: r.combo ? 'Combo' : r.cafe ? 'Café' : 'Pan',
          quantity,
          unitPrice: Math.round((r.total / quantity - (r.cafe ? extra : 0)) * 100) / 100,
          total: r.total,
          taxAmount: r.iva ?? 0,
          orderPromotionId,
          ...(r.cafe ? { modifiers: { create: [{ modifierId: r.cafe.avena, name: 'Leche de avena', quantity: 1, price: extra }] } } : {}),
        },
      })
      ids.push(item.id)
    }
    const subtotal = renglones.reduce((s, r) => s + r.total, 0)
    const taxAmount = renglones.reduce((s, r) => s + (r.iva ?? 0), 0)
    const total = subtotal + (contratoDePrecio === 'IVA_APARTE' ? taxAmount : 0)
    await prisma.order.update({ where: { id: orderId }, data: { contratoDePrecio, subtotal, taxAmount, total, remainingBalance: total } })
    return { orderId, ids }
  }
  const descuento = (mas: Partial<Prisma.DiscountUncheckedCreateInput>) =>
    prisma.discount
      .create({
        data: { venueId, name: randomUUID().slice(0, 6), type: 'PERCENTAGE', value: 50, scope: 'ORDER', isStackable: true, ...mas },
      })
      .then(d => d.id)
  const alGrupo = (grupos: string[], mas: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
    descuento({ scope: 'MODIFIER_GROUP', targetModifierGroupIds: grupos, ...mas })

  /** Cada fila guarda exactamente lo que reparte, ningún renglón recibe más de lo que vale y la cuenta es su suma. Regresa lo que paga. */
  async function paga(orderId: string): Promise<number> {
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, orderDiscounts: true } })
    const porRenglon = new Map<string, number>()
    for (const f of o.orderDiscounts) {
      const partes = Object.entries((f.reparto as { renglones: Record<string, number> }).renglones)
      expect([f.name, partes.reduce((s, [, c]) => s + c, 0)]).toEqual([f.name, Math.round(Number(f.amount) * 100)])
      for (const [id, c] of partes) porRenglon.set(id, (porRenglon.get(id) ?? 0) + c)
    }
    for (const i of o.items) expect(porRenglon.get(i.id) ?? 0).toBeLessThanOrEqual(Math.round(Number(i.total) * 100))
    expect(Number(o.discountAmount)).toBeCloseTo(
      o.orderDiscounts.reduce((s, f) => s + Number(f.amount), 0),
      2,
    )
    return Number(o.total)
  }
  /** Volver a sincronizar no mueve nada (dos veces). */
  async function sincronizarNoMueve(orderId: string) {
    const foto = () =>
      prisma.orderDiscount.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: { amount: true, reparto: true, taxReduction: true },
      })
    const antes = await foto()
    for (let i = 0; i < 2; i++) await prisma.$transaction(tx => sincronizarRepartos(tx, orderId))
    expect(await foto()).toEqual(antes)
  }
  const importe = async (orderId: string, discountId: string) =>
    Number((await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId } })).amount)
  async function anular(orderId: string, itemId: string) {
    await voidItems(venueId, orderId, { itemIds: [itemId], reason: 'Error', staffId, expectedVersion: await versionDe(orderId) })
  }
  async function quitarTodo(orderId: string) {
    for (const f of await prisma.orderDiscount.findMany({ where: { orderId, discountId: { not: null } }, orderBy: { createdAt: 'asc' } })) {
      await removeDiscount(venueId, orderId, f.id)
      await paga(orderId)
    }
  }
  /** Lo que la factura le resta a cada renglón y por qué se detendría. */
  async function factura(orderId: string) {
    const o = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { include: { product: { select: { ivaTratamiento: true } } } }, orderDiscounts: true },
    })
    return descuentoDeCuentaPorRenglon({
      cabeceraCents: Math.round(Number(o.discountAmount) * 100),
      renglones: o.items.map(i => ({
        llave: i.id,
        propioEnCabeceraCents: 0,
        vivo: { grupoIva: i.product!.ivaTratamiento, disponibleCents: Math.round(Number(i.total) * 100) },
      })),
      filas: o.orderDiscounts.map(f => ({ amount: f.amount, reparto: f.reparto })),
    })
  }

  beforeAll(() => prisma.venueIvaPorProducto.create({ data: { venueId } })) // deja crear un producto con IVA 0 %
  afterEach(() => prisma.discount.updateMany({ where: { venueId, isAutomatic: true }, data: { isAutomatic: false } }))

  it.each(['productos → leches', 'leches → productos'])('#1 con un premio de sellos, %s: paga $6', async orden => {
    const m = await menu()
    const pan = await producto({ price: 60 })
    const { orderId, ids } = await cuenta([
      { total: 60, cafe: m },
      { total: 60, productId: pan },
    ])
    await prisma.orderDiscount.create({
      data: {
        orderId,
        type: 'COMP',
        name: 'Premio de sellos',
        value: 100,
        amount: 15,
        isComp: true,
        reparto: comoJson(nuevoRepartoDirigido(15, { [ids[0]]: 15 }, { espejo: false, regalo: true })),
      },
    })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 15, total: 105, remainingBalance: 105 } })
    const productos = await descuento({ scope: 'ITEM', value: 80, targetItemIds: [m.cafe, pan] })
    const leches = await enLeches(m)
    for (const d of orden === 'productos → leches' ? [productos, leches] : [leches, productos])
      expect(await aplicar(orderId, d)).toMatchObject({ success: true })
    expect(await paga(orderId)).toBe(6)
    expect(await importe(orderId, leches)).toBe(15)
    await sincronizarNoMueve(orderId)
    await quitarTodo(orderId)
    expect(await paga(orderId)).toBe(105)
  })

  it('#2 el % se redondea una vez, sobre la suma, y cada extra va con lo que costó (con IVA aparte)', async () => {
    const [m, n] = [await menu(), await menu()]
    const { orderId, ids } = await cuenta(
      [
        { total: 30, cafe: m, quantity: 1, extra: 10.05 },
        { total: 30, cafe: n, quantity: 1, extra: 15.36, iva: 4.8 },
      ],
      'IVA_APARTE',
    )
    const id = await alGrupo([m.grupo, n.grupo], { value: 10, applyBeforeTax: true })
    expect(await aplicar(orderId, id)).toMatchObject({ success: true, amount: 2.54, newOrderTotal: 62.01 })
    const f = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId } })
    expect((f.reparto as { renglones: unknown }).renglones).toEqual({ [ids[0]]: 100, [ids[1]]: 154 })
    expect(Number(f.taxReduction)).toBe(0.25)
    await sincronizarNoMueve(orderId)
    await quitarTodo(orderId)
    expect(await paga(orderId)).toBe(64.8)
  })

  it('#2 1 % a dos extras de $0.40: baja un centavo, no cero', async () => {
    const [m, n] = [await menu(), await menu()]
    const { orderId } = await cuenta([
      { total: 20, cafe: m, quantity: 1, extra: 0.4 },
      { total: 20, cafe: n, quantity: 1, extra: 0.4 },
    ])
    const id = await alGrupo([m.grupo, n.grupo], { value: 1 })
    expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.id === id)?.estimatedSavings).toBe(0.01)
    expect(await aplicar(orderId, id)).toMatchObject({ success: true, amount: 0.01, newOrderTotal: 39.99 })
    expect(await paga(orderId)).toBe(39.99)
  })

  it.each(['cuenta → leches', 'leches → cuenta'])(
    '#3 $50 automático de la cuenta (no toca el combo), %s: paga $40 y se factura',
    async orden => {
      const m = await menu()
      // El combo a 0 % y el café a 16 %: si una fila guardara más de lo que reparte, la factura se detendría.
      const enCombo = await producto({ ivaTratamiento: 'IVA_0' })
      const { orderId, ids } = await cuenta([
        { total: 60, cafe: m },
        { total: 40, productId: enCombo, combo: true },
      ])
      const deCuenta = await descuento({ type: 'FIXED_AMOUNT', value: 50, isAutomatic: true })
      const leches = await enLeches(m, { isStackable: true })
      for (const d of orden === 'cuenta → leches' ? [deCuenta, leches] : [leches, deCuenta])
        expect(await aplicar(orderId, d)).toMatchObject({ success: true })
      expect(await paga(orderId)).toBe(40)
      expect(await factura(orderId)).toEqual({ porLlave: { [ids[0]]: 6000 }, motivos: [] })
      await sincronizarNoMueve(orderId)
      await quitarTodo(orderId)
      expect(await paga(orderId)).toBe(100)
    },
  )

  it.each(['cuenta → leches', 'leches → cuenta'])('#3 con IVA aparte, %s: el IVA baja lo mismo', async orden => {
    const m = await menu()
    const { orderId } = await cuenta(
      [
        { total: 60, cafe: m, iva: 9.6 },
        { total: 40, combo: true },
      ],
      'IVA_APARTE',
    )
    const deCuenta = await descuento({ type: 'FIXED_AMOUNT', value: 50, isAutomatic: true, applyBeforeTax: true })
    const leches = await enLeches(m, { applyBeforeTax: true, isStackable: true })
    for (const d of orden === 'cuenta → leches' ? [deCuenta, leches] : [leches, deCuenta])
      expect(await aplicar(orderId, d)).toMatchObject({ success: true })
    const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect([Number(o.taxAmount), await paga(orderId)]).toEqual([0, 40])
    await sincronizarNoMueve(orderId)
    await quitarTodo(orderId)
    expect(await paga(orderId)).toBe(109.6)
  })

  it.each(['leches → 2×1', '2×1 → leches'])('#3 «compra un pan y llévate un café», %s: paga $40', async orden => {
    const m = await menu()
    const pan = await producto({ price: 20 })
    const { orderId } = await cuenta([
      { total: 60, cafe: m },
      { total: 40, productId: pan, quantity: 2 },
    ])
    await aplicar(orderId, await descuento({ type: 'FIXED_AMOUNT', value: 20, scope: 'ITEM', targetItemIds: [m.cafe] }))
    const promo = { buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100, buyItemIds: [pan], getItemIds: [m.cafe] }
    const dosPorUno = await descuento({ value: 100, scope: 'QUANTITY', ...promo })
    const leches = await enLeches(m)
    for (const d of orden === 'leches → 2×1' ? [leches, dosPorUno] : [dosPorUno, leches])
      expect(await aplicar(orderId, d)).toMatchObject({ success: true })
    expect(await paga(orderId)).toBe(40)
    await sincronizarNoMueve(orderId)
  })

  it.each([
    ['$45 fijos', { type: 'FIXED_AMOUNT', value: 45 }, 30],
    ['50 % con tope de $25', { value: 50, maxDiscountAmount: 25 }, 45],
  ] as const)('#4 dos automáticos en el mismo lote: $60 a A y %s al grupo de leches', async (_caso, regla, queda) => {
    const [a, b] = [await menu(), await menu()]
    const { orderId } = await cuenta([
      { total: 60, cafe: a },
      { total: 60, cafe: b },
    ])
    await descuento({ type: 'FIXED_AMOUNT', value: 60, scope: 'ITEM', targetItemIds: [a.cafe], isAutomatic: true, priority: 10 })
    await alGrupo([a.grupo, b.grupo], { ...regla, isAutomatic: true, priority: 5 })
    const { applied, total } = await applyAutomaticDiscounts(orderId, staffVenueId, venueId)
    expect([applied.length, total]).toEqual([2, 120 - queda])
    expect(await paga(orderId)).toBe(queda)
    await sincronizarNoMueve(orderId)
  })

  it.each([
    ['cortesía', { type: 'COMP', value: 100 }, 30, 42],
    ['50 %', {}, 45, 27],
  ] as const)('#5 %s en leches; al anular otro producto, a B no le pasan lo que A ya no recibe', async (_caso, regla, queda, enLaFila) => {
    const [a, b] = [await menu(), await menu()]
    const c = await producto({ price: 60 })
    const { orderId, ids } = await cuenta([
      { total: 60, cafe: a },
      { total: 60, cafe: b },
      { total: 60, productId: c },
    ])
    await aplicar(orderId, await descuento({ value: 80, scope: 'ITEM', targetItemIds: [a.cafe, c], maxDiscountAmount: 50 }))
    const id = await alGrupo([a.grupo, b.grupo], regla)
    expect(await aplicar(orderId, id)).toMatchObject({ success: true })
    await anular(orderId, ids[2])
    expect(await paga(orderId)).toBe(queda)
    expect(await importe(orderId, id)).toBe(enLaFila)
    await sincronizarNoMueve(orderId)
  })

  it('#6 la leche ya regalada no se rebaja otra vez: el segundo descuento no se aplica y lo dice', async () => {
    const m = await menu()
    const { orderId } = await cuenta([{ total: 60, cafe: m }, { total: 40 }])
    await aplicar(orderId, await enLeches(m, { type: 'COMP', value: 100 }))
    const id = await alGrupo([m.grupo], { name: '$30 en leches', type: 'FIXED_AMOUNT', value: 30 })
    expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.id === id)?.estimatedSavings ?? 0).toBe(0)
    expect(await aplicar(orderId, id)).toMatchObject({
      success: false,
      error: 'El descuento "$30 en leches" no rebaja nada en esta cuenta, así que no se aplicó',
    })
    expect(await paga(orderId)).toBe(70)
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBe(1)
  })

  it('dos descuentos a la misma leche: el segundo sólo baja lo que a la leche le queda', async () => {
    const m = await menu()
    const { orderId } = await cuenta([{ total: 60, cafe: m }])
    await aplicar(orderId, await enLeches(m))
    expect(await aplicar(orderId, await alGrupo([m.grupo], { type: 'FIXED_AMOUNT', value: 30 }))).toMatchObject({ amount: 15 })
    expect(await paga(orderId)).toBe(30) // los dos cafés, sin leche
    await quitarTodo(orderId)
    expect(await paga(orderId)).toBe(60)
  })

  it.each(['cuenta → leches', 'leches → cuenta'])('#7 80 %% de toda la cuenta, %s: paga $9 y, al quitarlo, $45', async orden => {
    const m = await menu()
    const { orderId } = await cuenta([{ total: 60, cafe: m }])
    const deCuenta = await descuento({ value: 80 })
    const leches = await enLeches(m)
    for (const d of orden === 'cuenta → leches' ? [deCuenta, leches] : [leches, deCuenta])
      expect(await aplicar(orderId, d)).toMatchObject({ success: true })
    expect([await paga(orderId), await importe(orderId, leches)]).toEqual([9, 15])
    await sincronizarNoMueve(orderId)
    await removeDiscount(venueId, orderId, (await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: deCuenta } })).id)
    expect(await paga(orderId)).toBe(45)
  })

  it('una cortesía del café después de la leche: guarda lo que reparte', async () => {
    const m = await menu()
    const { orderId } = await cuenta([{ total: 60, cafe: m }, { total: 40 }])
    await aplicar(orderId, await enLeches(m))
    const id = await descuento({ type: 'COMP', value: 100, scope: 'ITEM', targetItemIds: [m.cafe] })
    expect(await aplicar(orderId, id)).toMatchObject({ success: true, amount: 45, newOrderTotal: 40 })
    expect(await paga(orderId)).toBe(40)
  })

  it.each(['cuenta → leches', 'leches → cuenta'])(
    'un % y un fijo de la cuenta que ya casi la cubren, %s: paga $0 y cada fila cuadra',
    async orden => {
      const m = await menu()
      const { orderId } = await cuenta([{ total: 60, cafe: m }])
      const [pct, fijo, leches] = [await descuento({}), await descuento({ type: 'FIXED_AMOUNT', value: 25 }), await enLeches(m)]
      for (const d of orden === 'cuenta → leches' ? [pct, fijo, leches] : [leches, pct, fijo])
        expect(await aplicar(orderId, d)).toMatchObject({ success: true })
      expect(await paga(orderId)).toBe(0)
      await sincronizarNoMueve(orderId)
    },
  )

  it.each(['cuenta → leches', 'leches → cuenta'])('un % y un fijo automático de la cuenta con un combo, %s: paga $40', async orden => {
    const m = await menu()
    const { orderId } = await cuenta([
      { total: 60, cafe: m },
      { total: 40, combo: true },
    ])
    const pct = await descuento({})
    const fijo = await descuento({ type: 'FIXED_AMOUNT', value: 25, isAutomatic: true })
    const leches = await enLeches(m, { isStackable: true })
    for (const d of orden === 'cuenta → leches' ? [pct, fijo, leches] : [leches, pct, fijo])
      expect(await aplicar(orderId, d)).toMatchObject({ success: true })
    expect(await paga(orderId)).toBe(40)
    await sincronizarNoMueve(orderId)
  })
})

describe('una fila a extras SIN el tope por extra (de antes) se comporta como antes', () => {
  /** Dos cafés con leche de $60 y la fila de antes: 50 % en leches, $15 en cada uno, sin costo por extra ni «guarda lo que le cabe». */
  async function deAntes() {
    const [m, n] = [await menu(), await menu()]
    const orderId = await cuentaCon([
      { productId: m.cafe, quantity: 2, modifierIds: [m.avena] },
      { productId: n.cafe, quantity: 2, modifierIds: [n.avena] },
    ])
    const ids = (await prisma.orderItem.findMany({ where: { orderId } })).map(i => i.id).sort()
    const reparto = comoJson(nuevoRepartoDirigido(30, { [ids[0]]: 30, [ids[1]]: 30 }, { espejo: false }))
    const discountId = await enLeches(m, { targetModifierIds: [m.avena, n.avena] })
    const f = await prisma.orderDiscount.create({
      data: { orderId, discountId, type: 'PERCENTAGE', name: 'De antes', value: 50, amount: 30, reparto },
    })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 30, total: 90, remainingBalance: 90 } })
    const ver = async () => {
      const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { orderDiscounts: true } })
      const suya = o.orderDiscounts.find(d => d.id === f.id)
      return { total: Number(o.total), fila: Number(suya?.amount), reparto: suya?.reparto }
    }
    return { orderId, ids, reparto, ver }
  }

  it('recalcular no la mueve ni le agrega el campo', async () => {
    const { orderId, reparto, ver } = await deAntes()
    await prisma.$transaction(async tx =>
      sincronizarRepartos(tx, orderId, { renglones: await renglonesParaReparto(tx, orderId), filas: await filasDeLaOrden(tx, orderId) }),
    )
    expect(await ver()).toEqual({ total: 90, fila: 30, reparto })
    await aplicar(
      orderId,
      await prisma.discount.create({ data: { venueId, name: '10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER' } }).then(d => d.id),
    )
    expect(await ver()).toEqual({ total: 81, fila: 30, reparto })
  })

  it.each(['se regala', 'se anula'])('%s un café: pierde la parte de ese renglón y conserva la del otro', async como => {
    const { orderId, ids, ver } = await deAntes()
    if (como === 'se regala') await compItems(venueId, orderId, { itemIds: [ids[0]], reason: 'Invitación', staffId })
    else await voidItems(venueId, orderId, { itemIds: [ids[0]], reason: 'Error', staffId, expectedVersion: await versionDe(orderId) })
    const { total, fila, reparto } = await ver()
    expect([total, fila]).toEqual([45, 15])
    expect(reparto).toMatchObject({ renglones: { [ids[1]]: 1500 } })
    expect(reparto).not.toHaveProperty('extras')
  })
})
