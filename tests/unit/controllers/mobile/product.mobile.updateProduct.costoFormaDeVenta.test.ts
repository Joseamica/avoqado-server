/**
 * hz:fadcb147:D29: el PATCH móvil acepta `soldByWeight`. Cambiar la forma de venta (pieza ↔ peso) de un producto por cantidad con
 * costo, sin mandar el costo nuevo, dejaba el costo por pieza como si fuera por kilo. Misma regla que la ficha del dashboard.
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
import { updateProduct } from '@/controllers/mobile/product.mobile.controller'

const db = prisma as any
const porCantidad = { trackInventory: true, inventoryMethod: 'QUANTITY' }

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}

async function editar(body: Record<string, unknown>, antes = { soldByWeight: false, cost: new Decimal(40) }) {
  db.product.findFirst = jest.fn().mockResolvedValue({ id: 'p1', active: true, productGroupId: null, type: 'REGULAR' })
  db.product.findFirstOrThrow = jest.fn().mockResolvedValue({ ivaTratamiento: 'IVA_16', taxRate: 0.16, objetoImp: '02', ...antes })
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
  db.product.update = jest.fn(async ({ data }: any) => ({
    id: 'p1',
    venueId: 'v1',
    name: 'Queso Oaxaca',
    type: 'REGULAR',
    price: new Decimal(180),
    ...porCantidad,
    ...antes,
    ...data,
    inventory: { currentStock: new Decimal(3) },
  }))
  const res = respuesta()
  const next = jest.fn()
  await updateProduct(
    { params: { venueId: 'v1', productId: 'p1' }, body, headers: {}, authContext: { userId: 'staff-1' } } as any,
    res,
    next,
  )
  return { res, next }
}

beforeEach(() => jest.clearAllMocks())

describe('PATCH /mobile/venues/:venueId/products/:productId — costo al cambiar la forma de venta (D29)', () => {
  it('de pieza a peso sin costo nuevo: 400 por el manejador de errores y no se guarda', async () => {
    const { res, next } = await editar({ soldByWeight: true })
    expect(res.json).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: 'Cambiaste cómo se vende: el costo anterior ($40.00) ya no aplica. Escribe el costo por kilo.',
      }),
    )
  })

  it('un costo ilegible no cuenta como costo nuevo', async () => {
    const { next } = await editar({ soldByWeight: true, cost: 'abc' })
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
  })

  it('con el costo nuevo, guarda', async () => {
    const { res, next } = await editar({ soldByWeight: true, cost: '120' })
    expect(next).not.toHaveBeenCalled()
    expect(db.product.update.mock.calls[0][0].data).toMatchObject({ soldByWeight: true, cost: 120 })
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
  })

  it('REGRESIÓN — la ficha de Android e iOS (sin soldByWeight, con su costo de siempre) guarda igual que hoy', async () => {
    const { res, next } = await editar({
      name: 'Queso Oaxaca',
      cost: 40,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      unit: 'KILOGRAM',
    })
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
  })
})
