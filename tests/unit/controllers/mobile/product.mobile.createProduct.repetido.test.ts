/**
 * hz:310453f8:D14: si la respuesta del alta se pierde, repetirla no crea otro producto (llave de un solo envío) y un código ya
 * usado contesta 409 en español, nunca «Ocurrió un error inesperado en el servidor.».
 */
jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn(),
  assertLegacyProductReferencesForVenue: jest.fn(),
  resolveLegacyCatalogActor: jest.fn(() => ({ type: 'HUMAN', staffId: 'staff-1' })),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn(),
}))
jest.mock('@/services/dashboard/quantityInventoryRow', () => ({
  ensureQuantityInventoryRow: jest.fn(),
  inventoryMethodForNewProduct: jest.fn(() => null),
  isNonInventoriable: jest.fn(() => false),
  NON_INVENTORIABLE_MESSAGE: 'no inventariable',
}))
jest.mock('@/services/fiscal/normalizarIvaDeProducto', () => ({
  normalizarIvaDeProducto: jest.fn(() => ({})),
  traducirErrorDeIva: jest.fn(),
}))
jest.mock('@/services/fiscal/exclusionContable', () => ({ bloquearParaCambiarIva: jest.fn() }))
jest.mock('@/services/dashboard/product.dashboard.service', () => ({
  archivarProductos: jest.fn(),
  computeInventoryAvailability: jest.fn(() => ({})),
}))
jest.mock('@/services/commerce-channels/shopify/shopify.store.service', () => ({ ajustarParejaAlProducto: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { createProduct } from '@/controllers/mobile/product.mobile.controller'

const db = prisma as any

async function crear(body: Record<string, unknown>) {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  const next = jest.fn()
  await createProduct({ params: { venueId: 'v1' }, body, authContext: { userId: 'staff-1' } } as any, res, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  db.product.findFirst = jest.fn().mockResolvedValue(null)
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
})

describe('POST /mobile/venues/:venueId/products con un código que ya existe', () => {
  it.each([
    [['venueId', 'sku'], /El SKU «ABC-1» ya lo tiene otro producto/],
    [['venueId', 'gtin'], /El código de barras «750» ya lo tiene otro producto/],
  ])('choque en %j: 409 en español, con dónde buscarlo', async (target, texto) => {
    db.product.create = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target } }))

    const { res, next } = await crear({ name: 'Café', price: 25, sku: 'ABC-1', gtin: '750', categoryId: 'c1' })

    expect(res.json).not.toHaveBeenCalled()
    const error = next.mock.calls[0][0]
    expect(error.statusCode).toBe(409)
    expect(error.message).toMatch(texto)
    expect(error.message).toContain('búscalo en tu Catálogo')
  })

  it.each([
    [{ active: true, deletedAt: null }, /ya lo tiene «Latte»\. Si lo acabas de guardar/],
    [{ active: false, deletedAt: null }, /es de «Latte», que está apagado/],
    [{ active: false, deletedAt: new Date() }, /es de «Latte», que está eliminado/],
  ])('dice de quién es el código y si se ve: %j', async (estado, texto) => {
    db.product.create = jest.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'P2002', meta: { target: ['venueId', 'sku'] } }))
    db.product.findFirst.mockResolvedValue({ name: 'Latte', ...estado })

    const { next } = await crear({ name: 'Café', price: 25, sku: 'ABC-1', categoryId: 'c1' })

    expect(next.mock.calls[0][0].message).toMatch(texto)
    expect(db.product.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'v1', sku: 'ABC-1' } }))
  })

  it('un precio que no cabe en la base es un 400 con motivo, no un 500', async () => {
    db.product.create = jest.fn()

    const { res } = await crear({ name: 'Café', price: 7501035911208 })

    expect(res.status).toHaveBeenCalledWith(400)
    expect(db.product.create).not.toHaveBeenCalled()
  })

  it('regresión: otro error se lanza tal cual', async () => {
    const otro = new Error('sin conexión con la base')
    db.product.create = jest.fn().mockRejectedValue(otro)

    const { next } = await crear({ name: 'Café', price: 25, categoryId: 'c1' })

    expect(next).toHaveBeenCalledWith(otro)
  })
})
