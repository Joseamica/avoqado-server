/**
 * hz:fadcb147:D29: el PATCH móvil acepta `soldByWeight`. Cambiar la forma de venta (pieza ↔ peso) de un producto por cantidad con
 * costo, sin mandar el costo nuevo, dejaba el costo por pieza como si fuera por kilo. Ahora el costo viejo se vacía (queda «sin costo»),
 * en la misma transacción; misma regla que la ficha del dashboard.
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
jest.mock('@/middlewares/ocultarCostos.middleware', () => ({ veLosCostos: jest.fn().mockResolvedValue(true) }))

import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/controllers/mobile/product.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'
import { veLosCostos } from '@/middlewares/ocultarCostos.middleware'

const db = prisma as any
const mockLog = logAction as jest.Mock
const porCantidad = { trackInventory: true, inventoryMethod: 'QUANTITY' }

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}

async function editar(body: Record<string, unknown>, antes = { soldByWeight: false, cost: new Decimal(40) }) {
  db.product.findFirst = jest.fn().mockResolvedValue({ id: 'p1', active: true, productGroupId: null, type: 'REGULAR' })
  db.product.findFirstOrThrow = jest
    .fn()
    .mockResolvedValue({ ivaTratamiento: 'IVA_16', taxRate: 0.16, objetoImp: '02', price: new Decimal(180), ...antes })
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

const escrituras = () => db.product.update.mock.calls.map((c: any[]) => c[0].data)
const enviado = (res: any) => res.json.mock.calls[0][0].data

describe('PATCH /mobile/venues/:venueId/products/:productId — costo al cambiar la forma de venta (D29)', () => {
  it('de pieza a peso sin costo nuevo: guarda y el costo queda vacío', async () => {
    const { res, next } = await editar({ soldByWeight: true })
    expect(next).not.toHaveBeenCalled()
    expect(escrituras()).toEqual([expect.objectContaining({ soldByWeight: true }), { cost: null }])
    expect(enviado(res).cost).toBeNull()
  })

  it('🔴 quien no ve costos no lo vacía, aunque el dueño lo haya guardado un instante antes (hz:e255fb63:D1)', async () => {
    ;(veLosCostos as jest.Mock).mockResolvedValueOnce(false)
    const { res, next } = await editar({ soldByWeight: true })
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'COSTO_GUARDADO' }))
    expect(escrituras()).not.toContainEqual({ cost: null })
    expect(res.json).not.toHaveBeenCalled()
  })

  it('un costo ilegible no cuenta como costo nuevo: también lo vacía', async () => {
    const { next } = await editar({ soldByWeight: true, cost: 'abc' })
    expect(next).not.toHaveBeenCalled()
    expect(escrituras()[1]).toEqual({ cost: null })
  })

  it('con el costo nuevo, guarda ese y no vacía nada', async () => {
    const { res, next } = await editar({ soldByWeight: true, cost: '120' })
    expect(next).not.toHaveBeenCalled()
    expect(escrituras()).toEqual([expect.objectContaining({ soldByWeight: true, cost: 120 })])
    expect(enviado(res).cost).toBe(120)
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
    expect(escrituras()).toHaveLength(1)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
  })
})

/**
 * hz:8241b8ca:D6: el POS borra «Costo», «Código de barras» o «Descripción» mandando `null`; un campo AUSENTE no se toca. Las apps
 * publicadas nunca mandan `null` en estos tres: si ausente empezara a borrar, les destruiría datos en cada guardado.
 */
describe('PUT /mobile/venues/:venueId/products/:productId — borrar al editar (hz:8241b8ca:D6)', () => {
  it('`null` explícito borra costo, código y descripción', async () => {
    const { next } = await editar({ cost: null, gtin: null, description: null })
    expect(next).not.toHaveBeenCalled()
    expect(escrituras()).toEqual([{ cost: null, gtin: null, description: null }])
  })

  it('COMPATIBILIDAD — una app vieja que omite lo vacío no borra nada', async () => {
    const { next } = await editar({ name: 'Queso fresco', price: 180, active: true })
    expect(next).not.toHaveBeenCalled()
    expect(escrituras()).toEqual([{ name: 'Queso fresco', price: 180, active: true }])
  })
})

describe('editar desde el POS queda en la Bitácora (hz:00e03653:D3)', () => {
  const fila = (data: Record<string, unknown>) => ({
    staffId: 'staff-1',
    venueId: 'v1',
    action: 'PRODUCT_UPDATED',
    entity: 'Product',
    entityId: 'p1',
    data,
  })

  it('cambiar el precio: una fila con el antes y el después', async () => {
    const { res } = await editar({ price: '200.50' })

    expect(res.json).toHaveBeenCalled()
    expect(mockLog.mock.calls).toEqual([[fila({ name: 'Queso Oaxaca', changes: ['price'], price: { from: 180, to: 200.5 } })]])
  })

  it('la app manda la ficha entera con el mismo precio: no inventa un cambio de precio', async () => {
    await editar({ name: 'Queso', price: 180, campoDesconocido: 1 })

    expect(mockLog.mock.calls).toEqual([[fila({ name: 'Queso', changes: ['name', 'price'] })]])
  })

  it('pieza ↔ peso sin costo nuevo: dice el costo que se vació', async () => {
    await editar({ soldByWeight: true })

    expect(mockLog.mock.calls).toEqual([
      [fila({ name: 'Queso Oaxaca', changes: ['soldByWeight'], costCleared: { from: 40, reason: 'SOLD_BY_WEIGHT_CHANGED' } })],
    ])
  })

  it('un cambio revertido (400) no deja fila', async () => {
    const { res, next } = await editar({ price: 200, type: 'CLASS' })

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
    expect(res.json).not.toHaveBeenCalled()
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('si la Bitácora falla, la edición contesta igual', async () => {
    const { res: normal } = await editar({ price: 200 })
    mockLog.mockImplementationOnce(jest.requireActual('@/services/dashboard/activity-log.service').logAction)
    db.activityLog.create = jest.fn().mockRejectedValue(new Error('sin conexión con la base'))

    const { res, next } = await editar({ price: 200 })

    expect(db.activityLog.create).toHaveBeenCalledTimes(1)
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls).toEqual(normal.json.mock.calls)
  })
})
