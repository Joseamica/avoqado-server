/**
 * hz:00e03653:D5: el POS ofrecía «Precio variable» y el SERVIDOR no tiene dónde guardarlo: el alta quedaba en $0 y la edición lo
 * ignoraba, las dos diciendo que se guardó. Las apps ya instaladas lo siguen mandando: ahora se les dice por qué no se puede.
 */
jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn(),
  assertLegacyProductReferencesForVenue: jest.fn(),
  assertLegacyCatalogProductUpdateGovernance: jest.fn(),
  resolveLegacyCatalogActor: jest.fn(() => ({ type: 'HUMAN', staffId: 'staff-1' })),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn(),
}))
jest.mock('@/services/dashboard/quantityInventoryRow', () => ({
  ...jest.requireActual('@/services/dashboard/quantityInventoryRow'),
  ensureQuantityInventoryRow: jest.fn(),
}))
jest.mock('@/services/fiscal/normalizarIvaDeProducto', () => ({
  normalizarIvaDeProducto: jest.fn(() => ({})),
  traducirErrorDeIva: jest.fn(),
}))
jest.mock('@/services/fiscal/exclusionContable', () => ({ bloquearParaCambiarIva: jest.fn() }))
jest.mock('@/services/fiscal/encendidoIva.service', () => ({ registrarCambioDeIva: jest.fn() }))
jest.mock('@/services/product-variants/groupOwnedFields', () => ({ assertNoGroupOwnedChanges: jest.fn() }))
jest.mock('@/services/dashboard/product.dashboard.service', () => ({
  archivarProductos: jest.fn(),
  computeInventoryAvailability: jest.fn(() => ({})),
}))
jest.mock('@/services/commerce-channels/shopify/shopify.store.service', () => ({ ajustarParejaAlProducto: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { createProduct, updateProduct } from '@/controllers/mobile/product.mobile.controller'

const db = prisma as any
const MOTIVO = {
  success: false,
  message: 'Todavía no se puede guardar un producto con precio variable: elige precio fijo y escribe el precio.',
}

async function llamar(accion: typeof createProduct, body: Record<string, unknown>) {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  const next = jest.fn()
  await accion({ params: { venueId: 'v1', productId: 'p1' }, body, headers: {}, authContext: { userId: 'staff-1' } } as any, res, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
  db.product.findFirst = jest.fn().mockResolvedValue({ id: 'p1', active: true, productGroupId: null, type: 'REGULAR' })
  db.product.findFirstOrThrow = jest.fn().mockResolvedValue({ price: new Decimal(80), cost: null, soldByWeight: false })
  db.product.create = jest.fn(async ({ data }: any) => ({ id: 'p1', ...data }))
  db.product.update = jest.fn(async ({ data }: any) => ({ id: 'p1', name: 'Corte', type: 'REGULAR', price: new Decimal(80), ...data }))
})

describe('«Precio variable» desde el POS (hz:00e03653:D5)', () => {
  // iOS no manda el precio; ANDROID manda lo que haya quedado escrito.
  it.each([[{}], [{ price: 250 }]])('alta con precio variable y %j: 400 con motivo y no crea nada', async extra => {
    const { res, next } = await llamar(createProduct, { name: 'Corte', categoryId: 'c1', priceType: 'VARIABLE', ...extra })

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json.mock.calls[0][0]).toEqual(MOTIVO)
    expect(db.product.create).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ price: 250 }]])('edición con precio variable y %j: 400 con motivo y no cambia nada', async extra => {
    const { res, next } = await llamar(updateProduct, { name: 'Corte nuevo', priceType: 'VARIABLE', ...extra })

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json.mock.calls[0][0]).toEqual(MOTIVO)
    expect(db.product.update).not.toHaveBeenCalled()
  })

  it.each([[{ priceType: 'FIXED' }], [{}], [{ priceType: null }]])('REGRESIÓN — con %j el alta guarda el precio', async extra => {
    const { res } = await llamar(createProduct, { name: 'Corte', categoryId: 'c1', price: 250, ...extra })

    expect(res.status).toHaveBeenCalledWith(201)
    expect(db.product.create.mock.calls[0][0].data).toMatchObject({ price: 250 })
  })

  it.each([[{ priceType: 'FIXED' }], [{}], [{ priceType: null }]])('REGRESIÓN — con %j la edición guarda el precio', async extra => {
    const { res, next } = await llamar(updateProduct, { price: 250, ...extra })

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    expect(db.product.update.mock.calls[0][0].data).toMatchObject({ price: 250 })
  })
})

describe('nombre en blanco desde el POS (hz:e8fc64b1:D6)', () => {
  it.each([[''], ['   '], [null]])('editar con nombre %j: 400 con motivo y no toca el producto', async name => {
    const { res, next } = await llamar(updateProduct, { name, price: 90 })
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'El nombre del producto es obligatorio' })
    expect(db.product.update).not.toHaveBeenCalled()
  })

  it('editar sin mandar el nombre guarda lo demás', async () => {
    const { res } = await llamar(updateProduct, { price: 90 })
    expect(res.status).not.toHaveBeenCalledWith(400)
    expect(db.product.update).toHaveBeenCalled()
  })
})

it('el mapa de lugares del alta se valida como en el panel: una casilla que no se ve daría cupo (hz:02940462:D2)', async () => {
  const lugar = { id: 'a', row: 0, col: 0, label: '1', enabled: true }
  const alta = (spots: object[]) =>
    llamar(createProduct, { name: 'Clase', categoryId: 'c1', type: 'CLASS', layoutConfig: { iconType: 'mat', rows: 1, cols: 1, spots } })
  const { res } = await alta([lugar, { ...lugar, id: 'b', row: 1 }])
  expect(res.status).toHaveBeenCalledWith(400)
  expect(db.product.create).not.toHaveBeenCalled()
  await alta([lugar])
  expect(db.product.create).toHaveBeenCalledTimes(1)
})
