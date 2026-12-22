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
  const mesa = await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 4, qrCode: randomUUID() } })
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
