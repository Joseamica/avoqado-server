/**
 * Tests: printStationId on Product (print-station routing)
 *
 * Verifies:
 *  - createProduct persists printStationId when provided
 *  - createProduct defaults printStationId to null when not provided
 *  - updateProduct persists printStationId when provided
 *  - updateProduct WITHOUT printStationId does not overwrite existing value (regression)
 *  - updateProduct allows clearing printStationId by passing null
 */

import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import * as productService from '../../../../src/services/dashboard/product.dashboard.service'
import {
  assertLegacyProductReferencesForVenue,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../../../../src/services/master-catalog/catalogGovernance.service'
import AppError, { ConflictError } from '../../../../src/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { createProductStep1 } from '@/services/dashboard/productWizard.service'

const humanActor = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }
const serviceActor = { type: 'SERVICE' as const, servicePrincipalId: 'DEMO_VENUE_SEED' }

// Minimal mock product factory — typed as any to avoid Prisma payload shape strictness
const makeMockProduct = (overrides: Record<string, any> = {}): any => ({
  id: 'product-abc',
  venueId: 'venue-xyz',
  name: 'Producto Test',
  description: null,
  sku: 'SKU001',
  gtin: null,
  categoryId: 'cat-001',
  price: new Decimal(100),
  cost: null,
  taxRate: new Decimal(0.16),
  type: 'REGULAR' as const,
  active: true,
  displayOrder: 1,
  imageUrl: null,
  featured: false,
  tags: [],
  allergens: [],
  calories: null,
  prepTime: null,
  cookingNotes: null,
  trackInventory: false,
  inventoryMethod: null,
  unit: null,
  availableFrom: null,
  availableUntil: null,
  isAlcoholic: false,
  kitchenName: null,
  abbreviation: null,
  duration: null,
  eventDate: null,
  eventTime: null,
  eventEndTime: null,
  eventCapacity: null,
  eventLocation: null,
  downloadUrl: null,
  downloadLimit: null,
  fileSize: null,
  suggestedAmounts: [],
  allowCustomAmount: true,
  donationCause: null,
  allowCreditRedemption: true,
  requireCreditForBooking: false,
  durationMinutes: null,
  maxParticipants: null,
  layoutConfig: null,
  deletedAt: null,
  deletedBy: null,
  externalData: null,
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-01'),
  // SAT fields
  satProductKey: null,
  satUnitKey: null,
  objetoImp: '02',
  // Print station (ruteo de comandas)
  printStationId: null,
  // Relations (used by createProduct / updateProduct return)
  category: { id: 'cat-001', name: 'Categoría Test' },
  modifierGroups: [],
  inventory: null,
  recipe: null,
  ...overrides,
})

// Mock Socket.IO so getBroadcastingService() returns null (no broadcasts)
jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

jest.mock('../../../../src/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyCatalogProductUpdateGovernance: jest.fn().mockResolvedValue({ id: 'product-abc', active: true }),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn().mockResolvedValue(undefined),
}))

describe('getProducts — recipe/modifier trees are opt-out (perf: fan-out to ~10 pages)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('DEFAULT (no options) loads BOTH the modifier tree and the recipe tree (backward-compatible)', async () => {
    prismaMock.product.findMany.mockResolvedValue([] as any)
    await productService.getProducts('venue-xyz')
    const arg = (prismaMock.product.findMany as jest.Mock).mock.calls[0][0]
    expect(arg.include.modifierGroups).toBeDefined()
    expect(arg.include.recipe).toBeDefined()
  })

  it('🔒 includeRecipe:false + includeModifiers:false SKIP both deep trees (light path for dropdowns)', async () => {
    prismaMock.product.findMany.mockResolvedValue([] as any)
    await productService.getProducts('venue-xyz', { includeRecipe: false, includeModifiers: false })
    const arg = (prismaMock.product.findMany as jest.Mock).mock.calls[0][0]
    expect(arg.include.modifierGroups).toBeUndefined()
    expect(arg.include.recipe).toBeUndefined()
    expect(arg.include.category).toBe(true) // light fields still loaded
    expect(arg.include.inventory).toBe(true)
  })

  it('honors includeRecipe INDEPENDENTLY (regression: the flag used to be ignored — recipe always loaded)', async () => {
    prismaMock.product.findMany.mockResolvedValue([] as any)
    await productService.getProducts('venue-xyz', { includeRecipe: false }) // modifiers default ON
    const arg = (prismaMock.product.findMany as jest.Mock).mock.calls[0][0]
    expect(arg.include.recipe).toBeUndefined() // recipe skipped
    expect(arg.include.modifierGroups).toBeDefined() // modifiers still loaded (default ON)
  })

  it('light path does NOT compute availableQuantity; the default path does', async () => {
    prismaMock.product.findMany.mockResolvedValue([makeMockProduct()] as any)
    const light = await productService.getProducts('venue-xyz', { includeRecipe: false })
    expect(light[0]).not.toHaveProperty('availableQuantity')

    prismaMock.product.findMany.mockResolvedValue([makeMockProduct()] as any)
    const heavy = await productService.getProducts('venue-xyz')
    expect(heavy[0]).toHaveProperty('availableQuantity') // computeInventoryAvailability ran
  })
})

describe('Product printStationId (print-station routing)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  // ──────────────────────────────────────────────────────────────
  // CREATE (direct product creation)
  // ──────────────────────────────────────────────────────────────
  describe('createProduct — printStationId', () => {
    it('persists printStationId when provided', async () => {
      const createdProduct = makeMockProduct({ printStationId: 'station-001' })

      // Serializable transaction mock: findFirst returns displayOrder, then create returns product
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(createdProduct)

      const result = await productService.createProduct(
        'venue-xyz',
        {
          name: 'Producto Test',
          sku: 'SKU001',
          price: 100,
          type: 'REGULAR' as any,
          categoryId: 'cat-001',
          printStationId: 'station-001',
        },
        humanActor,
      )

      const createCall = prismaMock.product.create.mock.calls[0][0]
      expect(createCall.data.printStationId).toBe('station-001')
      expect(createCall.data.createdById).toBe('staff-1')
      expect(result.printStationId).toBe('station-001')
    })

    it('defaults printStationId to null when not provided', async () => {
      const createdProduct = makeMockProduct()

      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(createdProduct)

      await productService.createProduct(
        'venue-xyz',
        {
          name: 'Producto Test',
          sku: 'SKU001',
          price: 100,
          type: 'REGULAR' as any,
          categoryId: 'cat-001',
        },
        humanActor,
      )

      const createCall = prismaMock.product.create.mock.calls[0][0]
      expect(createCall.data.printStationId).toBeNull()
    })

    it('co-commits exact SERVICE provenance while HUMAN creation has no duplicate legacy audit', async () => {
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(makeMockProduct())
      const input = { name: 'Producto Test', sku: 'SKU001', price: 100, type: 'REGULAR' as any, categoryId: 'cat-001' }

      await productService.createProduct('venue-xyz', input, humanActor)
      expect(writeLegacyServiceProductCreationAuditForVenue).not.toHaveBeenCalled()

      await productService.createProduct('venue-xyz', input, serviceActor)
      expect(prismaMock.product.create.mock.calls[1][0].data.createdById).toBeNull()
      expect(writeLegacyServiceProductCreationAuditForVenue).toHaveBeenCalledTimes(1)
      expect(writeLegacyServiceProductCreationAuditForVenue).toHaveBeenCalledWith(prismaMock, {
        venueId: 'venue-xyz',
        productId: 'product-abc',
        actor: serviceActor,
      })
    })

    it('does not resolve the SERVICE transaction when provenance audit fails', async () => {
      let committed = false
      prismaMock.$transaction.mockImplementationOnce(async (cb: any) => {
        const result = await cb(prismaMock)
        committed = true
        return result
      })
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(makeMockProduct())
      ;(writeLegacyServiceProductCreationAuditForVenue as jest.Mock).mockRejectedValueOnce(new Error('audit unavailable'))

      await expect(
        productService.createProduct(
          'venue-xyz',
          { name: 'Producto Test', sku: 'SKU001', price: 100, type: 'REGULAR' as any, categoryId: 'cat-001' },
          serviceActor,
        ),
      ).rejects.toThrow('audit unavailable')
      expect(prismaMock.product.create).toHaveBeenCalledTimes(1)
      expect(committed).toBe(false)
    })
  })

  // ──────────────────────────────────────────────────────────────
  // UPDATE
  // ──────────────────────────────────────────────────────────────
  describe('updateProduct — printStationId', () => {
    it('rechaza atómicamente un producto que cambió desde la vista previa MCP', async () => {
      const existing = makeMockProduct()
      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockRejectedValueOnce({ code: 'P2025' })
      const expected = { name: existing.name, price: existing.price, active: existing.active }
      await expect(
        (productService.updateProduct as any)('venue-xyz', existing.id, { price: 45 }, humanActor, expected),
      ).rejects.toMatchObject({ statusCode: 409 })
      expect(prismaMock.product.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: existing.id, venueId: 'venue-xyz', deletedAt: null, ...expected } }),
      )
    })

    it('persists printStationId when updating a product with it', async () => {
      const existing = makeMockProduct()
      const updated = makeMockProduct({ printStationId: 'station-002' })

      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      const result = await productService.updateProduct(
        'venue-xyz',
        'product-abc',
        {
          printStationId: 'station-002',
        },
        humanActor,
      )

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      expect(updateCall.data.printStationId).toBe('station-002')
      expect(result.printStationId).toBe('station-002')
    })

    it('REGRESSION — updating without printStationId does not overwrite existing value', async () => {
      const existing = makeMockProduct({ printStationId: 'station-001' })
      const updated = makeMockProduct({ name: 'Nombre Actualizado', printStationId: 'station-001' })

      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      // Update with only name — no printStationId provided
      await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Actualizado' }, humanActor)

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      // printStationId must NOT appear in updateData sent to Prisma
      expect(updateCall.data).not.toHaveProperty('printStationId')
    })

    it('allows clearing printStationId by passing null', async () => {
      const existing = makeMockProduct({ printStationId: 'station-001' })
      const updated = makeMockProduct({ printStationId: null })

      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      await productService.updateProduct(
        'venue-xyz',
        'product-abc',
        {
          printStationId: null,
        },
        humanActor,
      )

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      expect(updateCall.data.printStationId).toBeNull()
    })
  })
})

describe('Product governed tenant references', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
  })

  it('does not create a Product when its category belongs to another venue', async () => {
    ;(assertLegacyProductReferencesForVenue as jest.Mock).mockRejectedValueOnce(new AppError('Categoría no encontrada', 404))

    await expect(
      productService.createProduct(
        'venue-xyz',
        {
          name: 'Foreign',
          sku: 'FOREIGN',
          price: 10,
          type: 'REGULAR' as any,
          categoryId: 'foreign-category',
        },
        humanActor,
      ),
    ).rejects.toMatchObject({ statusCode: 404 })
    expect(prismaMock.product.create).not.toHaveBeenCalled()
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Venta por peso (soldByWeight) — spec 2026-07-18-venta-por-peso-bascula.md
// price becomes precio POR KG and unit is pinned to KILOGRAM when enabled.
// ════════════════════════════════════════════════════════════════════════════
describe('Product soldByWeight (venta por peso)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('createProduct — soldByWeight', () => {
    it('persists soldByWeight=true and forces unit=KILOGRAM', async () => {
      const created = makeMockProduct({ soldByWeight: true, unit: 'KILOGRAM' } as any)
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(created)

      await productService.createProduct(
        'venue-xyz',
        {
          name: 'Jamón serrano',
          sku: 'CHA-001',
          price: 420,
          type: 'REGULAR' as any,
          categoryId: 'cat-001',
          soldByWeight: true,
        },
        humanActor,
      )

      const createCall = prismaMock.product.create.mock.calls[0][0]
      expect(createCall.data.soldByWeight).toBe(true)
      expect(createCall.data.unit).toBe('KILOGRAM')
    })

    it('defaults soldByWeight=false and does NOT force a unit', async () => {
      const created = makeMockProduct()
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(created)

      await productService.createProduct(
        'venue-xyz',
        {
          name: 'Refresco',
          sku: 'BEB-001',
          price: 40,
          type: 'REGULAR' as any,
          categoryId: 'cat-001',
        },
        humanActor,
      )

      const createCall = prismaMock.product.create.mock.calls[0][0]
      expect(createCall.data.soldByWeight).toBe(false)
      expect(createCall.data.unit).toBeUndefined()
    })
  })

  describe('updateProduct — soldByWeight', () => {
    it('forces unit=KILOGRAM when enabling soldByWeight', async () => {
      const existing = makeMockProduct()
      const updated = makeMockProduct({ soldByWeight: true, unit: 'KILOGRAM' } as any)
      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      await productService.updateProduct('venue-xyz', 'product-abc', { soldByWeight: true } as any, humanActor)

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      expect(updateCall.data.soldByWeight).toBe(true)
      expect(updateCall.data.unit).toBe('KILOGRAM')
    })

    it('REGRESSION — updating without soldByWeight does not inject soldByWeight/unit', async () => {
      const existing = makeMockProduct({ soldByWeight: true, unit: 'KILOGRAM' } as any)
      const updated = makeMockProduct({ name: 'Nombre Actualizado' })
      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Actualizado' }, humanActor)

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      expect(updateCall.data).not.toHaveProperty('soldByWeight')
      expect(updateCall.data).not.toHaveProperty('unit')
    })

    // Codex (fusión con develop, 30-sep): el PATCH parcial no trae `type`, así que la validación de entrada no lo veía; el
    // móvil ya revisa el estado FINAL. Una cita no se inventaría: 400 y sin fila de Inventory.
    it('rejects enabling QUANTITY inventory on an appointment service through a partial update (final state)', async () => {
      const existing = makeMockProduct({ type: 'APPOINTMENTS_SERVICE' } as any)
      const updated = makeMockProduct({ type: 'APPOINTMENTS_SERVICE', trackInventory: true, inventoryMethod: 'QUANTITY' } as any)
      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      await expect(
        productService.updateProduct('venue-xyz', 'product-abc', { trackInventory: true, inventoryMethod: 'QUANTITY' } as any, humanActor),
      ).rejects.toMatchObject({ statusCode: 400, message: 'Este tipo de producto no puede tener seguimiento de inventario' })
      expect(prismaMock.inventory.create).not.toHaveBeenCalled()
      expect(prismaMock.inventory.upsert).not.toHaveBeenCalled()
    })

    it('does NOT force unit when disabling soldByWeight (no reversion logic)', async () => {
      const existing = makeMockProduct({ soldByWeight: true, unit: 'KILOGRAM' } as any)
      const updated = makeMockProduct({ soldByWeight: false } as any)
      prismaMock.product.findFirst.mockResolvedValue(existing)
      prismaMock.product.update.mockResolvedValue(updated)

      await productService.updateProduct('venue-xyz', 'product-abc', { soldByWeight: false } as any, humanActor)

      const updateCall = prismaMock.product.update.mock.calls[0][0]
      expect(updateCall.data.soldByWeight).toBe(false)
      // unit is left as-is (not forced) when turning weight off
      expect(updateCall.data).not.toHaveProperty('unit')
    })
  })
})

// hz:fadcb147:D29: cada venta de un producto por cantidad congela su costo por unidad de venta (pieza o kilo, hz:7dc9092c:D1).
// Cambiar la forma de venta sin escribir el costo nuevo dejaba el de la pieza como si fuera del kilo: 0.5 kg salía en $20.
describe('updateProduct — cambiar pieza ↔ peso sin costo nuevo vacía el costo viejo (D29)', () => {
  const porCantidad = { trackInventory: true, inventoryMethod: 'QUANTITY' }
  const leido = (extra: Record<string, any> = {}) => ({
    ivaTratamiento: 'IVA_16',
    taxRate: 0.16,
    objetoImp: '02',
    price: new Decimal(100),
    soldByWeight: false,
    cost: new Decimal(40),
    ...extra,
  })
  // El `update` simulado devuelve el estado final con lo que se escribió encima (también el `cost: null` del vaciado).
  const guardar = (cambio: Record<string, any>, antes = leido(), final: Record<string, any> = { ...porCantidad, soldByWeight: true }) => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ ...porCantidad, soldByWeight: antes.soldByWeight, cost: antes.cost }))
    prismaMock.product.findFirstOrThrow.mockResolvedValueOnce(antes)
    prismaMock.product.update.mockImplementation((args: any) =>
      Promise.resolve(makeMockProduct({ ...porCantidad, cost: antes.cost, ...final, ...args.data })),
    )
    return productService.updateProduct('venue-xyz', 'product-abc', cambio as any, humanActor)
  }
  const escrituras = () => prismaMock.product.update.mock.calls.map((c: any[]) => c[0].data)
  const bitacora = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).find(p => p.action === 'PRODUCT_UPDATED')

  beforeEach(() => jest.clearAllMocks())

  it('de pieza a peso sin costo nuevo: guarda, el costo queda vacío y la bitácora lo dice', async () => {
    const producto = await guardar({ soldByWeight: true })
    expect(producto.cost).toBeNull()
    expect(escrituras()).toEqual([expect.objectContaining({ soldByWeight: true }), { cost: null }])
    expect(bitacora().data.costCleared).toEqual({ from: 40, reason: 'SOLD_BY_WEIGHT_CHANGED' })
  })

  it('🔴 quien no ve costos no lo vacía, aunque el dueño lo haya guardado un instante antes (hz:e255fb63:D1)', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ ...porCantidad, soldByWeight: false, cost: null }))
    prismaMock.product.findFirstOrThrow.mockResolvedValueOnce(leido())
    prismaMock.product.update.mockImplementation((args: any) =>
      Promise.resolve(makeMockProduct({ ...porCantidad, cost: new Decimal(40), ...args.data })),
    )
    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { soldByWeight: true } as any, humanActor, undefined, { veCostos: false }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'COSTO_GUARDADO' })
    expect(escrituras()).not.toContainEqual({ cost: null })
  })

  it('de peso a pieza sin costo nuevo: también lo vacía', async () => {
    const producto = await guardar({ soldByWeight: false }, leido({ soldByWeight: true, cost: new Decimal(120) }), {
      ...porCantidad,
      soldByWeight: false,
    })
    expect(producto.cost).toBeNull()
    expect(escrituras()[1]).toEqual({ cost: null })
  })

  it('con el costo nuevo en la misma petición, guarda ese y no vacía nada', async () => {
    const producto = await guardar({ soldByWeight: true, cost: 120 })
    expect(escrituras()).toEqual([expect.objectContaining({ soldByWeight: true, cost: 120 })])
    expect(producto.cost).toBe(120)
    expect(bitacora().data.costCleared).toBeUndefined()
  })

  it('un costo escrito explícito (0 o null) cuenta como costo nuevo: una sola escritura', async () => {
    await guardar({ soldByWeight: true, cost: 0 })
    expect(escrituras()).toHaveLength(1)
    jest.clearAllMocks()
    await guardar({ soldByWeight: true, cost: null })
    expect(escrituras()).toHaveLength(1)
  })

  it('REGRESIÓN — sin cambiar la forma de venta el costo no se toca', async () => {
    const producto = await guardar({ name: 'Queso Oaxaca' }, leido(), { ...porCantidad, soldByWeight: false })
    expect(escrituras()).toHaveLength(1)
    expect(Number(producto.cost)).toBe(40)
    jest.clearAllMocks()
    await guardar({ soldByWeight: false }, leido(), { ...porCantidad, soldByWeight: false })
    expect(escrituras()).toHaveLength(1)
  })

  it('REGRESIÓN — sin costo guardado no hay nada que vaciar', async () => {
    await guardar({ soldByWeight: true }, leido({ cost: null }))
    expect(escrituras()).toHaveLength(1)
  })

  // hz:2cf27d4c:D3 (Codex r2 #8): el costo por pieza seguía guardado y, al volver a llevar existencias, salía como «Costo por kilo».
  it.each([
    { trackInventory: false, inventoryMethod: null },
    { trackInventory: true, inventoryMethod: 'RECIPE' },
  ])('🔴 aunque no se cuente por cantidad, el costo de la otra forma de venta se vacía: %o', async estado => {
    await guardar({ soldByWeight: true }, leido(), { ...estado, soldByWeight: true })
    expect(escrituras()[1]).toEqual({ cost: null })
  })

  // Codex r1 #1: el asistente manda primero la forma de venta (el producto sigue por cantidad) y después la receta.
  it('asistente «peso + receta»: el primer guardado pasa (costo vacío) y el de la receta también', async () => {
    await expect(guardar({ soldByWeight: true, unit: 'KILOGRAM' })).resolves.toMatchObject({ cost: null })
    await expect(
      guardar({ trackInventory: true, inventoryMethod: 'RECIPE' }, leido({ soldByWeight: true, cost: null }), {
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        soldByWeight: true,
      }),
    ).resolves.toBeDefined()
    expect(escrituras()).toEqual([
      expect.objectContaining({ soldByWeight: true }),
      { cost: null },
      expect.objectContaining({ inventoryMethod: 'RECIPE' }),
    ])
  })
})

// IVA por producto, plan 4 (Tarea 2, paso 9): un conflicto de concurrencia en el alta se reintenta o sale como 409, nunca 500.
describe('createProduct — el catálogo ocupado sale 409 CATALOGO_OCUPADO tras agotar los reintentos', () => {
  const alta = { name: 'Producto Test', sku: 'SKU001', price: 100, type: 'REGULAR' as any, categoryId: 'cat-001' }
  const choque40001 = () => Object.assign(new Error('Raw query failed. Code: `40001`'), { code: 'P2010', meta: { code: '40001' } })
  const choqueP2034 = () => Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' })

  it.each([
    ['tres 40001 del candado crudo de la organización (P2010)', choque40001],
    ['tres P2034', choqueP2034],
  ])('%s ⇒ ConflictError 409 con su código y su mensaje', async (_caso, choque) => {
    prismaMock.$transaction.mockRejectedValueOnce(choque()).mockRejectedValueOnce(choque()).mockRejectedValueOnce(choque())

    const error = await productService.createProduct('venue-xyz', alta, humanActor).then(
      () => null,
      (e: unknown) => e,
    )

    expect(error).toBeInstanceOf(ConflictError)
    expect(error).toMatchObject({
      statusCode: 409,
      code: 'CATALOGO_OCUPADO',
      message: 'El catálogo de este negocio está ocupado en este momento. Vuelve a intentarlo en unos segundos.',
    })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
  })

  it('un error que no se reintenta sale tal cual, sin reintentar', async () => {
    const otro = new Error('columna inexistente')
    prismaMock.$transaction.mockRejectedValueOnce(otro)

    await expect(productService.createProduct('venue-xyz', alta, humanActor)).rejects.toBe(otro)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('un 40001 y después éxito ⇒ el producto se crea', async () => {
    prismaMock.$transaction.mockRejectedValueOnce(choque40001()).mockImplementationOnce(async (cb: any) => cb(prismaMock))
    prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
    prismaMock.product.create.mockResolvedValue(makeMockProduct())

    await expect(productService.createProduct('venue-xyz', alta, humanActor)).resolves.toMatchObject({ id: 'product-abc' })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(prismaMock.product.create).toHaveBeenCalledTimes(1)
  })
})

// Evidencia (founder, 15-oct): «producto actualizado» no decía QUIÉN lo cambió (113 de 113 filas sin persona en 30
// días, también las del dashboard) ni de cuánto a cuánto quedó el precio.
describe('updateProduct — la bitácora dice quién lo cambió y de cuánto a cuánto quedó el precio', () => {
  beforeEach(() => jest.clearAllMocks())

  const bitacora = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).find(p => p.action === 'PRODUCT_UPDATED')

  // La lectura que el código hace DENTRO de la transacción, ya con el candado del catálogo.
  const bajoCandado = (precio: number) =>
    prismaMock.product.findFirstOrThrow.mockResolvedValueOnce({
      ivaTratamiento: 'IVA_16',
      taxRate: 0.16,
      objetoImp: '02',
      price: new Decimal(precio),
    })

  it('guarda a la persona y el precio anterior → nuevo', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ price: new Decimal(4850) }))
    bajoCandado(4850)
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ price: new Decimal(4500) }))
    await productService.updateProduct('venue-xyz', 'product-abc', { price: 4500 }, humanActor)
    expect(bitacora()).toEqual({
      venueId: 'venue-xyz',
      staffId: 'staff-1',
      action: 'PRODUCT_UPDATED',
      entity: 'Product',
      entityId: 'product-abc',
      data: { changes: ['price'], price: { from: 4850, to: 4500 } },
    })
  })

  // Codex 15-oct, su caso exacto: A lee $100 y sólo cambia el nombre; B cambió el precio a $120 en medio.
  it('quien sólo cambió el nombre no queda con el cambio de precio que hizo otra persona en medio', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ price: new Decimal(100) }))
    bajoCandado(120)
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ name: 'Nombre Nuevo', price: new Decimal(120) }))
    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Nuevo' }, humanActor)
    expect(bitacora().data).toEqual({ changes: ['name'] })
  })

  it('el precio anterior es el vigente bajo el candado, no el que se leyó antes', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ price: new Decimal(100) }))
    bajoCandado(120)
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ price: new Decimal(130) }))
    await productService.updateProduct('venue-xyz', 'product-abc', { price: 130 }, humanActor)
    expect(bitacora().data).toEqual({ changes: ['price'], price: { from: 120, to: 130 } })
  })

  it('si el precio no cambió, no inventa un «de → a»', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ name: 'Nombre Nuevo' }))
    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Nuevo' }, humanActor)
    expect(bitacora()).toMatchObject({ staffId: 'staff-1', data: { changes: ['name'] } })
    expect(bitacora().data).not.toHaveProperty('price')
  })

  it('un proceso automático no tiene persona: deja su identificador', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ name: 'Nombre Nuevo' }))
    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Nuevo' }, serviceActor)
    expect(bitacora().staffId).toBeUndefined()
    expect(bitacora().data).toEqual({ changes: ['name'], servicePrincipalId: 'DEMO_VENUE_SEED' })
  })

  it('un cambio hecho suplantando a alguien queda marcado', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ name: 'Nombre Nuevo' }))
    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Nombre Nuevo' }, { ...humanActor, impersonating: true })
    expect(bitacora()).toMatchObject({ staffId: 'staff-1', data: { changes: ['name'], impersonating: true } })
  })
})

// Codex r4 #1 (PR #273 del DASHBOARD): una activación de inventario atrasada no deshace un apagado posterior. El asistente manda la
// versión que obtuvo en su paso anterior; si alguien cambió el producto en medio, 409 en español y nada se escribe.
describe('updateProduct — versión esperada (expectedUpdatedAt)', () => {
  beforeEach(() => jest.clearAllMocks())
  const version = '2026-11-05T18:00:00.123Z'

  it('con versión: la exige en la escritura y no la guarda como campo', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct({ trackInventory: true, inventoryMethod: 'QUANTITY' }))

    await productService.updateProduct(
      'venue-xyz',
      'product-abc',
      { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: version } as any,
      humanActor,
    )

    const updateCall = prismaMock.product.update.mock.calls[0][0]
    expect(updateCall.where).toEqual({ id: 'product-abc', updatedAt: new Date(version) })
    expect(updateCall.data).not.toHaveProperty('expectedUpdatedAt')
  })

  it('con versión vieja: 409 PRODUCT_CHANGED en español', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockRejectedValueOnce({ code: 'P2025' })

    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { trackInventory: true, expectedUpdatedAt: version } as any, humanActor),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED', message: expect.stringContaining('cambió mientras se guardaba') })
  })

  // Codex r2 de la ronda 5: que lo pedido coincida con lo que hay NO prueba que sea una repetición (otra ventana pudo guardar costo y
  // mínimo con el inventario prendido). Con versión vieja, siempre 409.
  it('versión vieja aunque lo pedido ya sea lo que hay: igual exige la versión (409)', async () => {
    prismaMock.product.findFirst.mockResolvedValue(
      makeMockProduct({ trackInventory: true, inventoryMethod: 'QUANTITY', updatedAt: new Date('2026-11-05T18:00:01.000Z') }),
    )
    prismaMock.product.update.mockRejectedValueOnce({ code: 'P2025' })
    await expect(
      productService.updateProduct(
        'venue-xyz',
        'product-abc',
        { trackInventory: true, inventoryMethod: 'QUANTITY', expectedUpdatedAt: version } as any,
        humanActor,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    expect(prismaMock.product.update.mock.calls[0][0].where).toEqual({ id: 'product-abc', updatedAt: new Date(version) })
  })

  it('sin versión (ANDROID, MCP, paneles viejos): igual que hoy', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct())

    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Otro' }, humanActor)

    expect(prismaMock.product.update.mock.calls[0][0].where).toEqual({ id: 'product-abc' })
  })
})

// D1 (choques, 24-nov): guardar un producto cuyo grupo de modificadores otra persona borró mientras se editaba.
describe('updateProduct — grupo de modificadores que ya no existe', () => {
  it('rechaza con 400 en español, sin ids, y no escribe el producto', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.modifierGroup.findMany.mockResolvedValue([])

    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['grupo-borrado'] } as any, humanActor),
    ).rejects.toMatchObject({ statusCode: 400, message: productService.GRUPO_DE_MODIFICADORES_YA_NO_EXISTE })
    expect(productService.GRUPO_DE_MODIFICADORES_YA_NO_EXISTE).toMatch(/^Uno de los grupos de modificadores ya no existe/)
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })

  it('el choque de verdad: estaba vivo al validar y otra persona lo borró antes del candado → mismo aviso, sin escribir', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.modifierGroup.findMany.mockResolvedValue([{ id: 'grupo-vivo' }] as any)
    prismaMock.modifierGroup.count.mockResolvedValue(0)

    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['grupo-vivo'] } as any, humanActor),
    ).rejects.toMatchObject({ statusCode: 400, message: productService.GRUPO_DE_MODIFICADORES_YA_NO_EXISTE })
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })

  it('REGRESSION — con todos los grupos vivos sigue guardando', async () => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.modifierGroup.findMany.mockResolvedValue([{ id: 'grupo-vivo' }] as any)
    prismaMock.modifierGroup.count.mockResolvedValue(1) // la relectura con el candado puesto (D16) también lo ve vivo
    prismaMock.product.update.mockResolvedValue(makeMockProduct())

    await productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['grupo-vivo'] } as any, humanActor)

    expect(prismaMock.product.update).toHaveBeenCalled()
  })
})

// hz:960ee149:D1: al editar, el orden guardado de los grupos era el que devolvía la base, no el que mandó el panel.
describe('updateProduct — orden de los grupos de modificadores', () => {
  const vivos = (...ids: string[]) => {
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    // La base los devuelve en SU orden, no en el pedido.
    prismaMock.modifierGroup.findMany.mockResolvedValue(ids.map(id => ({ id })) as any)
    prismaMock.modifierGroup.count.mockResolvedValue(ids.length)
    prismaMock.product.update.mockResolvedValue(makeMockProduct())
  }
  const guardado = () => prismaMock.product.update.mock.calls[0][0].data.modifierGroups

  it('guarda el orden recibido, no el de la base', async () => {
    vivos('g1', 'g2', 'g3')
    await productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['g3', 'g1', 'g2'] } as any, humanActor)
    expect(guardado()).toEqual({
      deleteMany: {},
      create: [
        { groupId: 'g3', displayOrder: 0 },
        { groupId: 'g1', displayOrder: 1 },
        { groupId: 'g2', displayOrder: 2 },
      ],
    })
  })

  it('un id repetido cuenta una vez, en su primera posición', async () => {
    vivos('g1', 'g2')
    await productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['g2', 'g1', 'g2'] } as any, humanActor)
    expect(guardado().create).toEqual([
      { groupId: 'g2', displayOrder: 0 },
      { groupId: 'g1', displayOrder: 1 },
    ])
  })

  it('un id que no es un grupo vivo del negocio: el mismo 400 de hoy y nada se escribe', async () => {
    vivos('g1')
    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['g1', 'ajeno'] } as any, humanActor),
    ).rejects.toMatchObject({ statusCode: 400, message: productService.GRUPO_DE_MODIFICADORES_YA_NO_EXISTE })
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })

  it('REGRESSION — lista vacía quita todas las uniones', async () => {
    vivos()
    await productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: [] } as any, humanActor)
    expect(guardado()).toEqual({ deleteMany: {} })
  })

  it('REGRESSION — sin modifierGroupIds no toca las uniones', async () => {
    vivos()
    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Otro' }, humanActor)
    expect(prismaMock.product.update.mock.calls[0][0].data).not.toHaveProperty('modifierGroups')
  })
})

// hz:5fad4f26:D10 (Codex r1 #2): un grupo heredado que la caja ya no puede cumplir («Salsas» pide 4 y sólo deja elegir 1) no se liga a
// otro producto al crearlo o editarlo: quedaría sin vender. Lo que el producto ya tenía no se revisa (se puede seguir editando).
describe('D10 · crear o editar un producto con un grupo que no se puede vender', () => {
  const salsasRoto = { name: 'Salsas', required: true, allowMultiple: true, allowRepeat: false, minSelections: 4, maxSelections: 2 }
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.modifierGroup.findMany.mockResolvedValue([{ id: 'g-salsas' }] as any)
    prismaMock.modifierGroup.count.mockResolvedValue(1)
    prismaMock.modifierGroup.findUnique.mockResolvedValue(salsasRoto as any)
    prismaMock.modifier.findMany.mockResolvedValue([{ id: 'm-verde', active: true, maxQuantity: null }] as any)
    prismaMock.product.findFirst.mockResolvedValue(makeMockProduct())
    prismaMock.product.create.mockResolvedValue(makeMockProduct())
    prismaMock.product.update.mockResolvedValue(makeMockProduct())
  })

  it('🔴 crear «Tacos» con «Salsas» → 400 con el motivo y no se crea', async () => {
    await expect(
      productService.createProduct(
        'venue-xyz',
        { name: 'Tacos', sku: 'TACOS', price: 100, type: 'REGULAR' as any, categoryId: 'cat-001', modifierGroupIds: ['g-salsas'] },
        humanActor,
      ),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Salsas»') })
    expect(prismaMock.product.create).not.toHaveBeenCalled()
  })

  it('🔴 editar «Tacos» agregándole «Salsas» → 400 y no se guarda', async () => {
    prismaMock.productModifierGroup.findMany.mockResolvedValue([])

    await expect(
      productService.updateProduct('venue-xyz', 'product-abc', { modifierGroupIds: ['g-salsas'] } as any, humanActor),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Salsas»') })
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })

  // Codex r2 #1: el asistente de productos (el alta del panel con «Siguiente») tiene su propia transacción.
  it('🔴 el asistente de productos con «Salsas» → 400 con el motivo y no se crea', async () => {
    prismaMock.menuCategory.findFirst.mockResolvedValue({ id: 'cat-001', venueId: 'venue-xyz' } as any)

    await expect(
      createProductStep1('venue-xyz', { name: 'Tacos', price: 100, categoryId: 'cat-001', modifierGroupIds: ['g-salsas'] }, humanActor),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Salsas»') })
    expect(prismaMock.product.create).not.toHaveBeenCalled()
  })

  it('el asistente con un grupo que sí se puede vender crea el producto', async () => {
    prismaMock.menuCategory.findFirst.mockResolvedValue({ id: 'cat-001', venueId: 'venue-xyz' } as any)
    prismaMock.modifierGroup.findUnique.mockResolvedValue({ ...salsasRoto, minSelections: 1, maxSelections: null } as any)

    await createProductStep1('venue-xyz', { name: 'Tacos', price: 100, categoryId: 'cat-001', modifierGroupIds: ['g-salsas'] }, humanActor)

    expect(prismaMock.product.create).toHaveBeenCalled()
  })

  it('editar «Tacos» que YA tenía «Salsas» (cambiarle el nombre) sí se guarda', async () => {
    prismaMock.productModifierGroup.findMany.mockResolvedValue([{ groupId: 'g-salsas' }] as any)

    await productService.updateProduct('venue-xyz', 'product-abc', { name: 'Tacos', modifierGroupIds: ['g-salsas'] } as any, humanActor)

    expect(prismaMock.product.update).toHaveBeenCalled()
  })
})
