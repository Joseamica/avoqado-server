/**
 * hz:3b3000c9:D4: la agenda cuenta por el tipo del producto. Si a un servicio se le cambiaba el tipo, sus citas dejaban de ocupar la hora y
 * entraba otra encima. Como en Square, lo que se agenda ya no cambia de tipo por ninguna puerta: el panel (y la IA y el MCP, que usan la
 * misma función), la app del POS y el catálogo maestro lo rechazan; importar el menú le conserva el suyo.
 */
import type { Request, Response } from 'express'
import type { ProductType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { updateProduct as updateProductMovil } from '@/controllers/mobile/product.mobile.controller'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import { persistCatalogPublicationTx } from '@/services/master-catalog/catalogPublicationPersistence.service'
import { countAppointmentOccupancy } from '@/services/dashboard/reservationAvailability.service'
import { crearNegocio, type NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: () => ({
      broadcastMenuUpdated: jest.fn(),
      broadcastMenuItemUpdated: jest.fn(),
      broadcastProductPriceChanged: jest.fn(),
    }),
  },
}))
jest.setTimeout(60_000)

const HORA = 3_600_000
const enHoras = (h: number) => new Date(Date.now() + h * HORA)
let n: NegocioDePrueba
let seq = 0

beforeAll(async () => {
  n = await crearNegocio('tipo-con-reservas')
  await prisma.staffVenue.create({ data: { staffId: n.staffId, venueId: n.venueId, role: 'ADMIN', active: true } })
})
afterEach(async () => {
  if (!n) return
  const venueId = n.venueId
  await prisma.reservation.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (!n) return
  await prisma.staffVenue.deleteMany({ where: { venueId: n.venueId } })
  await prisma.menuCategoryAssignment.deleteMany({ where: { menu: { venueId: n.venueId } } })
  await prisma.menu.deleteMany({ where: { venueId: n.venueId } })
  await n.limpiar()
})

const producto = (type: ProductType) =>
  prisma.product.create({
    data: {
      venueId: n.venueId,
      categoryId: n.categoryId,
      name: `Corte ${++seq}`,
      sku: `T-${seq}-${Date.now()}`,
      price: 100,
      type,
      duration: 60,
    },
  })
const cita = (productId: string, mas: Record<string, unknown> = {}) =>
  prisma.reservation.create({
    data: {
      venueId: n.venueId,
      productId,
      confirmationCode: `T-${++seq}-${Date.now()}`,
      cancelSecret: `s-${seq}-${Date.now()}`,
      status: 'CONFIRMED',
      startsAt: enHoras(24),
      endsAt: enHoras(25),
      blockedEndsAt: enHoras(25),
      duration: 60,
      guestName: 'Ana',
      ...mas,
    } as any,
  })
const tipo = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).type
const ocupadas = async () =>
  (await countAppointmentOccupancy(prisma, { venueId: n.venueId, startsAt: enHoras(24), endsAt: enHoras(25) })).reservations

const panel = (id: string, type: ProductType) => updateProduct(n.venueId, id, { type }, n.actor)
/** La app: el controlador contesta por `next(error)` lo que no guardó. */
const movil = async (id: string, type: ProductType) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response
  let error: unknown
  await updateProductMovil(
    {
      params: { venueId: n.venueId, productId: id },
      body: { type },
      headers: { 'x-device-platform': 'IOS' },
      authContext: { userId: n.staffId, venueId: n.venueId, orgId: n.organizationId, role: 'ADMIN' },
    } as unknown as Request,
    res,
    e => (error = e),
  )
  if (error) throw error
}
const maestro = async (id: string, type: ProductType) => {
  const before = await tipo(id)
  await prisma.$transaction(tx =>
    persistCatalogPublicationTx(tx, {
      organizationId: n.organizationId,
      staffId: n.staffId,
      lines: [
        {
          ...{ lineId: 'l', organizationId: n.organizationId, catalogItemId: 'i', venueId: n.venueId, productId: id, bindingId: 'b' },
          ...{ sourceCatalogRevision: 1, bindingRevision: 1, fieldMask: ['type'] },
          decisions: [
            { field: 'type', decision: 'PUBLISH_CORPORATE', before, proposed: type, after: type, overrideId: null, reason: null },
          ],
        } as any,
      ],
    }),
  )
}
const NO_SE_PUEDE = { statusCode: 409, code: 'TIPO_FIJO' }

describe.each([
  ['el panel', panel],
  ['la app del POS', movil],
  ['el catálogo maestro', maestro],
])('desde %s', (_puerta, cambiar) => {
  it.each([
    ['APPOINTMENTS_SERVICE', 'REGULAR'],
    ['CLASS', 'EVENT'],
    ['EVENT', 'APPOINTMENTS_SERVICE'],
    ['SERVICE', 'REGULAR'],
  ] as const)('🔴 un %s no se vuelve %s, aunque no tenga nada agendado', async (de, a) => {
    const { id, name } = await producto(de)
    await expect(cambiar(id, a)).rejects.toMatchObject({
      ...NO_SE_PUEDE,
      message: `A «${name}» no se le puede cambiar el tipo. Crea otro producto con el tipo correcto.`,
    })
    expect(await tipo(id)).toBe(de)
  })
})

describe.each([
  ['el panel', panel],
  ['la app del POS', movil],
])('desde %s', (_puerta, cambiar) => {
  it.each([
    ['REGULAR', 'APPOINTMENTS_SERVICE'],
    ['REGULAR', 'RETAIL'],
    ['SERVICE', 'APPOINTMENTS_SERVICE'],
  ] as const)('un %s sí se vuelve %s', async (de, a) => {
    const { id } = await producto(de)
    await cambiar(id, a)
    expect(await tipo(id)).toBe(a)
  })
})

it('🔴 el iPad pinta el tipo viejo como alimentos y lo manda en cada guardado: sí guarda y conserva el tipo', async () => {
  const { id } = await producto('SERVICE')
  await movil(id, 'FOOD_AND_BEV')
  expect(await tipo(id)).toBe('SERVICE')
})

it('🔴 la cita de mañana sigue ocupando su hora, y el servicio se edita aunque el formulario mande su mismo tipo', async () => {
  const { id } = await producto('APPOINTMENTS_SERVICE')
  await cita(id)
  await expect(panel(id, 'REGULAR')).rejects.toMatchObject(NO_SE_PUEDE)
  await updateProduct(n.venueId, id, { type: 'APPOINTMENTS_SERVICE', price: 150 }, n.actor)
  expect(Number((await prisma.product.findUniqueOrThrow({ where: { id } })).price)).toBe(150)
  expect(await ocupadas()).toBe(1)
})

it('las citas de un servicio de tipo viejo ocupan su hora en cuanto pasa a cita', async () => {
  const { id } = await producto('SERVICE')
  await cita(id)
  await panel(id, 'APPOINTMENTS_SERVICE')
  expect(await ocupadas()).toBe(1)
})

describe('importar el menú', () => {
  const importar = async (sku: string, extra: object = {}) => {
    const cat = await prisma.menuCategory.findUniqueOrThrow({ where: { id: n.categoryId } })
    const fila = { name: 'Corte', sku, price: 180, ...extra }
    return importMenu(n.venueId, { mode: 'merge', categories: [{ name: cat.name, slug: cat.slug, products: [fila] }] } as any, n.actor)
  }
  it.each(['APPOINTMENTS_SERVICE', 'CLASS', 'EVENT'] as const)(
    '🔴 un %s que vuelve en el archivo como comida conserva su tipo y sí cambia de precio',
    async type => {
      const { id, sku } = await producto(type)
      await importar(sku, { type: 'FOOD' })
      const quedo = await prisma.product.findUniqueOrThrow({ where: { id } })
      expect([quedo.type, Number(quedo.price)]).toEqual([type, 180])
    },
  )
  it.each([
    ['APPOINTMENTS_SERVICE', { trackInventory: true, currentStock: 5 }],
    ['SERVICE', { trackInventory: true, currentStock: 5 }],
    ['CLASS', { inventoryByQuantity: { unit: 'PIECE' } }],
    ['SERVICE', { inventoryByQuantity: { unit: 'PIECE' } }],
  ] as const)(
    '🔴 un %s que el archivo quiere contar (%j) guarda lo demás, se queda sin existencias y no tumba el lote',
    async (type, pide) => {
      const { id, sku } = await producto(type)
      const r = await importar(sku, { type: 'REGULAR', ...pide })
      const quedo = await prisma.product.findUniqueOrThrow({ where: { id } })
      expect([quedo.type, Number(quedo.price), Boolean(quedo.trackInventory)]).toEqual([type, 180, false])
      expect(await prisma.inventory.count({ where: { productId: id } })).toBe(0)
      expect(r.stats.productsKeptUntracked).toBe(1)
      await panel(id, type) // y se sigue pudiendo editar
    },
  )
  it('🔴 un servicio de tipo viejo que ya se contaba por piezas deja de contarse, conserva su fila y se puede editar', async () => {
    const { id, sku } = await producto('SERVICE')
    await prisma.product.update({ where: { id }, data: { trackInventory: true, inventoryMethod: 'QUANTITY' } })
    await prisma.inventory.create({ data: { productId: id, venueId: n.venueId, currentStock: 7, minimumStock: 0 } })
    await importar(sku, { type: 'REGULAR', inventoryByQuantity: { unit: 'PIECE' } })
    const quedo = await prisma.product.findUniqueOrThrow({ where: { id }, include: { inventory: true } })
    expect([quedo.type, quedo.trackInventory, quedo.inventoryMethod, Number(quedo.inventory?.currentStock)]).toEqual([
      'SERVICE',
      false,
      null,
      7,
    ])
    await updateProduct(n.venueId, id, { type: 'SERVICE', name: 'Otro nombre', trackInventory: quedo.trackInventory }, n.actor)
  })
  it('una cita que ya tenía existencias apagadas tampoco tumba el lote, y no las pierde', async () => {
    const { id, sku } = await producto('APPOINTMENTS_SERVICE')
    await prisma.inventory.create({ data: { productId: id, venueId: n.venueId, currentStock: 7, minimumStock: 0 } })
    await importar(sku, { type: 'REGULAR', inventoryByQuantity: { unit: 'PIECE' } })
    expect(Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: id } })).currentStock)).toBe(7)
    expect(await tipo(id)).toBe('APPOINTMENTS_SERVICE')
  })
  it.each([undefined, 'FOOD', 'RETAIL'])('🔴 el servicio de tipo viejo conserva el suyo si el archivo dice %s', async type => {
    const { id, sku } = await producto('SERVICE')
    await importar(sku, { type })
    const quedo = await prisma.product.findUniqueOrThrow({ where: { id } })
    expect([quedo.type, Number(quedo.price)]).toEqual(['SERVICE', 180])
  })
  it.each([
    ['🔴 como clase no le pone la duración de la clase', { type: 'CLASS', duration: 60 }, 30],
    ['como cita sí se la cambia', { type: 'APPOINTMENTS_SERVICE', duration: 60 }, 60],
    ['como comida (lo que pone el servidor si el archivo no dice tipo) sí se la cambia', { type: 'FOOD', duration: 60 }, 60],
  ] as const)('una cita de 30 min que el archivo trae %s', async (_caso, extra, minutos) => {
    const { id, sku } = await producto('APPOINTMENTS_SERVICE')
    await prisma.product.update({ where: { id }, data: { duration: 30 } })
    await importar(sku, extra)
    const quedo = await prisma.product.findUniqueOrThrow({ where: { id } })
    expect([quedo.type, quedo.duration]).toEqual(['APPOINTMENTS_SERVICE', minutos])
  })
  it('lo que no se reserva toma el tipo del archivo, como siempre', async () => {
    const { id, sku } = await producto('REGULAR')
    await importar(sku, { type: 'BEVERAGE' })
    expect(await tipo(id)).toBe('BEVERAGE')
  })
})
