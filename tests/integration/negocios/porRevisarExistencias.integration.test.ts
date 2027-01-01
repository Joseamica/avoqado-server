/**
 * «Para revisar», las existencias (REAL PostgreSQL): productos e insumos agotados (hz:fefe1a4f:D11).
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern porRevisarExistencias --ci
 */

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { setProductInventoryMethod } from '@/services/dashboard/productInventoryIntegration.service'
import { avisosDeExistencias } from '@/services/negocios/porRevisar/existencias'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.setTimeout(120000)

const suffix = `porrevisarexistencias-${Date.now()}`
let orgId: string
let seq = 0
const siguiente = () => `${(seq += 1)}-${suffix}`
const venues: string[] = []

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  if (!orgId) return
  const deEstas = { venueId: { in: venues } }
  await prisma.product.deleteMany({ where: deEstas })
  await prisma.menuCategory.deleteMany({ where: deEstas })
  await prisma.rawMaterial.deleteMany({ where: deEstas })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})
afterAll(() => prisma.$disconnect())

/** Una sucursal con su categoría. */
async function sucursal() {
  const nombre = `suc-${siguiente()}`
  const { id, menuCategories } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, menuCategories: { create: { name: 'Todo', slug: 'todo' } } },
    select: { id: true, menuCategories: { select: { id: true } } },
  })
  venues.push(id)
  return { venueId: id, categoryId: menuCategories[0].id }
}

/** Un producto que se lleva por pieza, con `hay` piezas y su mínimo. */
async function producto(
  { venueId, categoryId }: { venueId: string; categoryId: string },
  hay: number,
  minimumStock = 5,
  extra: Partial<Prisma.ProductUncheckedCreateInput> = {},
) {
  const sku = `p-${siguiente()}`
  const { id } = await prisma.product.create({
    data: {
      venueId,
      categoryId,
      name: sku,
      sku,
      price: 50,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      ...extra,
      inventory: { create: { venueId, currentStock: hay, minimumStock } },
    },
    select: { id: true },
  })
  return id
}

const insumo = (venueId: string, hay: number, reorderPoint = 5, extra: Partial<Prisma.RawMaterialUncheckedCreateInput> = {}) => {
  const sku = `i-${siguiente()}`
  return prisma.rawMaterial.create({
    data: {
      venueId,
      name: sku,
      sku,
      unit: 'KILOGRAM',
      unitType: 'WEIGHT',
      currentStock: hay,
      minimumStock: 1,
      reorderPoint,
      costPerUnit: 30,
      avgCostPerUnit: 30,
      ...extra,
    },
  })
}

const borrado = { active: false, deletedAt: new Date() }

it('productos: cuenta los que están en 0 o en negativo; no los que aún tienen, sin mínimo, apagados, borrados, sin control o con receta', async () => {
  const s = await sucursal()
  await producto(s, 0.5)
  await producto(s, 0, 0)
  await producto(s, 0, 5, { active: false })
  await producto(s, 0, 5, borrado)
  await producto(s, 0, 5, { trackInventory: false })
  // Conserva su fila de cuando era por pieza.
  await setProductInventoryMethod(s.venueId, await producto(s, 0), 'RECIPE')
  expect(await avisosDeExistencias([s.venueId], [])).toEqual([])

  await producto(s, -3)
  await producto(s, 0)
  expect(await avisosDeExistencias([s.venueId], [])).toEqual([{ type: 'PRODUCTS_OUT', venueId: s.venueId, count: 2 }])
})

it('insumos: la misma regla, con su punto de reorden', async () => {
  const { venueId } = await sucursal()
  await insumo(venueId, 0.001)
  await insumo(venueId, 0, 0)
  await insumo(venueId, 0, 5, { active: false })
  await insumo(venueId, 0, 5, borrado)
  expect(await avisosDeExistencias([], [venueId])).toEqual([])

  await insumo(venueId, -0.2)
  await insumo(venueId, 0)
  expect(await avisosDeExistencias([], [venueId])).toEqual([{ type: 'SUPPLIES_OUT', venueId, count: 2 }])
})

it('cada lista con lo suyo: una sucursal sin inventario en su plan avisa de productos y no de insumos', async () => {
  const [a, b] = [await sucursal(), await sucursal()]
  for (const s of [a, b]) {
    await producto(s, 0)
    await insumo(s.venueId, 0)
  }
  const avisos = await avisosDeExistencias([a.venueId, b.venueId], [b.venueId])
  expect(avisos).toHaveLength(3)
  expect(avisos).toEqual(
    expect.arrayContaining([
      { type: 'PRODUCTS_OUT', venueId: a.venueId, count: 1 },
      { type: 'PRODUCTS_OUT', venueId: b.venueId, count: 1 },
      { type: 'SUPPLIES_OUT', venueId: b.venueId, count: 1 },
    ]),
  )
  expect(await avisosDeExistencias([], [])).toEqual([])
})
