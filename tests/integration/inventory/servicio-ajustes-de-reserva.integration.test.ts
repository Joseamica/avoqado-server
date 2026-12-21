import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { CreateProductWithInventorySchema } from '@/schemas/dashboard/inventory.schema'
import { UpdateProductSchema } from '@/schemas/dashboard/menu.schema'
import { createProductWithInventory } from '@/services/dashboard/productWizard.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'

// 🔴 hz:cf6cbc51:D6 — «Crear servicio» / «Editar servicio» del dashboard: la dueña prendía «Requiere crédito», apagaba
// «Acepta paquetes» o elegía el pago anticipado, la pantalla decía «Cambios guardados» y la base se quedaba con los de
// siempre (true / false / 'inherit'). Una clase «sólo con paquete» quedaba reservable pagando suelto.
// Cada petición pasa primero por el esquema, como lo hace `validateRequest`: ahí era donde se tiraban los campos.
const fixture = `serv-reserva-${randomUUID()}`
const ids = { org: '', venue: '', category: '', staff: '' }

function assertTestDatabase(): void {
  const declared = new URL(process.env.TEST_DATABASE_URL ?? '')
  const effective = new URL(process.env.DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(declared.hostname)
  expect(declared.pathname.toLowerCase()).toContain('test')
  expect(effective.toString()).toBe(declared.toString())
}

const actor = () => ({ type: 'HUMAN' as const, staffId: ids.staff, impersonating: false })

async function altaPorElPanel(product: Record<string, unknown>) {
  const validado = CreateProductWithInventorySchema.parse({
    params: { venueId: ids.venue },
    body: {
      product: { name: `Pilates ${randomUUID()}`, price: 250, categoryId: ids.category, type: 'CLASS', maxParticipants: 10, ...product },
      inventory: { useInventory: false },
    },
  })
  return createProductWithInventory(ids.venue, validado.body as never, actor())
}

async function edicionPorElPanel(productId: string, body: Record<string, unknown>) {
  const validado = UpdateProductSchema.parse({ params: { venueId: ids.venue, productId }, body })
  return updateProduct(ids.venue, productId, validado.body as never, actor())
}

const leer = (productId: string) =>
  prisma.product.findUniqueOrThrow({
    where: { id: productId },
    select: { allowCreditRedemption: true, requireCreditForBooking: true, upfrontPolicy: true },
  })

beforeAll(async () => {
  assertTestDatabase()
  const org = await prisma.organization.create({
    data: { name: fixture, email: `${fixture}@example.test`, phone: '5500000000' },
  })
  const v = await prisma.venue.create({
    data: { organizationId: org.id, name: fixture, slug: fixture, timezone: 'America/Mexico_City' },
  })
  Object.assign(ids, { org: org.id, venue: v.id })
  ids.category = (await prisma.menuCategory.create({ data: { venueId: ids.venue, name: fixture, slug: fixture } })).id
  ids.staff = (await prisma.staff.create({ data: { email: `${fixture}@example.test`, firstName: 'Serv', lastName: 'Reserva' } })).id
})

afterAll(async () => {
  assertTestDatabase()
  if (ids.venue) {
    await prisma.inventory.deleteMany({ where: { venueId: ids.venue } })
    await prisma.product.deleteMany({ where: { venueId: ids.venue } })
    await prisma.activityLog.deleteMany({ where: { venueId: ids.venue } })
    await prisma.menuCategory.deleteMany({ where: { venueId: ids.venue } })
    await prisma.venue.deleteMany({ where: { id: ids.venue } })
  }
  if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } })
  if (ids.staff) await prisma.staff.deleteMany({ where: { id: ids.staff } })
})

describe('Servicio: «Requiere crédito», «Acepta paquetes» y pago anticipado llegan a la base', () => {
  it('el alta guarda los tres ajustes que eligió la dueña', async () => {
    const { productId } = await altaPorElPanel({
      requireCreditForBooking: true,
      allowCreditRedemption: false,
      upfrontPolicy: 'required',
    })
    expect(await leer(productId)).toEqual({ requireCreditForBooking: true, allowCreditRedemption: false, upfrontPolicy: 'required' })
  })

  it('la edición guarda la política de pago anticipado, y regresar a «heredar» también', async () => {
    const { productId } = await altaPorElPanel({})
    await edicionPorElPanel(productId, { upfrontPolicy: 'at_venue' })
    expect((await leer(productId)).upfrontPolicy).toBe('at_venue')
    await edicionPorElPanel(productId, { upfrontPolicy: 'inherit' })
    expect((await leer(productId)).upfrontPolicy).toBe('inherit')
  })

  // Regresión: sin los ajustes, el alta queda con los de siempre y la edición no los toca.
  it('sin los ajustes: los de siempre, y editar otra cosa no los cambia', async () => {
    const { productId } = await altaPorElPanel({})
    expect(await leer(productId)).toEqual({ requireCreditForBooking: false, allowCreditRedemption: true, upfrontPolicy: 'inherit' })
    await edicionPorElPanel(productId, { upfrontPolicy: 'optional' })
    await edicionPorElPanel(productId, { name: `Pilates renombrada ${randomUUID()}` })
    expect((await leer(productId)).upfrontPolicy).toBe('optional')
  })
})
