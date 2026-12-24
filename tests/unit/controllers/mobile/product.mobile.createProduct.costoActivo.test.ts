/**
 * hz:8241b8ca:D2: el alta del POS manda `cost` y `active`, y el SERVIDOR los tiraba: el producto nacía sin costo y activo, con un
 * 201. Ahora se guardan con la misma lectura que la edición; quien no los manda queda igual que antes.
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
jest.mock('@/services/fiscal/encendidoIva.service', () => ({ registrarCambioDeIva: jest.fn() }))
jest.mock('@/services/dashboard/product.dashboard.service', () => ({
  archivarProductos: jest.fn(),
  computeInventoryAvailability: jest.fn(() => ({})),
}))
jest.mock('@/services/commerce-channels/shopify/shopify.store.service', () => ({ ajustarParejaAlProducto: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { createProduct } from '@/controllers/mobile/product.mobile.controller'

const db = prisma as any

async function crear(extra: Record<string, unknown>) {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  const next = jest.fn()
  const body = { name: 'Café', price: 25, categoryId: 'c1', ...extra }
  await createProduct({ params: { venueId: 'v1' }, body, authContext: { userId: 'staff-1' } } as any, res, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
  // Como la base: lo que no se manda toma su valor de fábrica (sin costo, activo).
  db.product.create = jest.fn(async ({ data }: any) => ({ id: 'p1', cost: null, active: true, ...data }))
})

const guardado = () => db.product.create.mock.results[0].value

describe('POST /mobile/venues/:venueId/products — costo y activo (hz:8241b8ca:D2)', () => {
  it('guarda el costo y nace apagado, y la respuesta dice lo guardado', async () => {
    const { res, next } = await crear({ cost: 12.5, active: false })

    expect(next).not.toHaveBeenCalled()
    expect(await guardado()).toMatchObject({ cost: 12.5, active: false })
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json.mock.calls[0][0]).toMatchObject({ cost: 12.5, active: false, data: { cost: 12.5, active: false } })
  })

  it.each([
    ['12.50', 12.5],
    [0, 0],
    [99_999_999.99, 99_999_999.99],
  ])('costo %j se guarda como %d', async (cost, esperado) => {
    await crear({ cost })
    expect((await guardado()).cost).toBe(esperado)
  })

  it.each([[-5], ['abc'], [99_999_999.995], [7501035911208]])('costo %j: 400 con motivo y no crea nada', async cost => {
    const { res } = await crear({ cost })

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json.mock.calls[0][0]).toEqual({ success: false, message: 'El costo no es válido: va de $0 a $99,999,999.99' })
    expect(db.product.create).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ cost: null }], [{ cost: '' }], [{ cost: ' ' }], [{ active: true }], [{ active: null }]])(
    'regresión: %j nace sin costo y activo, como antes',
    async extra => {
      const { res } = await crear(extra)

      expect(res.status).toHaveBeenCalledWith(201)
      expect(await guardado()).toMatchObject({ cost: null, active: true })
    },
  )
})
