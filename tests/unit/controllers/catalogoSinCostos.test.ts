/**
 * hz:e255fb63:D1: el catálogo sale ya convertido a texto, sin pasar por la salida que tapa los costos. Quien no ve costos tiene su propia copia:
 * ninguno de los dos recibe nunca la del otro, en ningún orden, y con la misma versión cada una se arma una sola vez.
 */
import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getProductsHandler } from '@/controllers/dashboard/product.dashboard.controller'
import { listProducts } from '@/controllers/mobile/product.mobile.controller'
import { getProducts } from '@/controllers/tpv/menu.tpv.controller'
import { ocultarCostos } from '@/middlewares/ocultarCostos.middleware'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { vaciarCacheDelCatalogoMovil } from '@/services/mobile/catalogoMovil.cache'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
jest.mock('@/services/mobile/automaticosDeLaCaja.service', () => ({ automaticosDeLaCaja: jest.fn().mockResolvedValue([]) }))

const permiso = tienePermisoEnVenue as jest.Mock
const prismaMock = prisma as any
const app = express()
app.use(ocultarCostos)
app.get('/mobile/venues/:venueId/products', listProducts)
app.get('/tpv/venues/:venueId/products', getProducts)
app.get('/dashboard/venues/:venueId/products', getProductsHandler)

const producto = {
  ...{ id: 'p1', venueId: 'v1', name: 'Café', sku: 'C1', price: new Prisma.Decimal('45'), cost: new Prisma.Decimal('13.5791') },
  ...{ active: true, deletedAt: null, trackInventory: false, inventoryMethod: null, soldByWeight: false, ivaTratamiento: 'IVA_16' },
  ...{ category: { id: 'c1', name: 'Bebidas' }, inventory: null, productGroup: null, variantValues: [], recipe: null },
  modifierGroups: [{ group: { id: 'g1', modifiers: [{ id: 'm1', name: 'Avena', price: 12, cost: new Prisma.Decimal('13.5791') }] } }],
}

const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
beforeEach(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  vaciarCacheDelCatalogoMovil()
  prismaMock.product.findMany.mockReset().mockResolvedValue([producto])
})
afterAll(() => {
  if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
})
const pedir = async (app_: string, loVe: boolean) => {
  permiso.mockResolvedValue(loVe)
  const r = await request(app).get(`/${app_}/venues/v1/products`)
  expect(r.status).toBe(200)
  expect(r.body.data[0]).toMatchObject({ name: 'Café' })
  return r.text
}

describe.each(['mobile', 'tpv', 'dashboard'])('%s', app_ => {
  it.each([
    ['primero quien los ve', [true, false, true, false]],
    ['primero quien no', [false, true, false, true]],
  ])('%s', async (_, orden) => {
    prismaMock.$queryRaw.mockResolvedValue([{ version: 'ver-1' }])
    for (const loVe of orden) expect((await pedir(app_, loVe)).includes('13.5791')).toBe(loVe)
    expect(prismaMock.product.findMany).toHaveBeenCalledTimes(2)
  })

  it('si no hay versión no se guarda nada, y tampoco se le escapa', async () => {
    prismaMock.$queryRaw.mockRejectedValue(new Error('base ocupada'))
    expect(await pedir(app_, false)).not.toContain('13.5791')
    expect(await pedir(app_, true)).toContain('13.5791')
  })
})
