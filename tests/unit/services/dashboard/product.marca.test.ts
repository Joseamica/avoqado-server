/**
 * Marca del producto (hz:5fad4f26:D18): crear y editar guardan `brand` limpia y con la forma que ya usa el negocio; la bitácora
 * (ActivityLog) dice de cuál a cuál cambió. Sin marca, el alta y la edición escriben exactamente lo de siempre.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import * as productService from '../../../../src/services/dashboard/product.dashboard.service'
import { createProductStep1 } from '../../../../src/services/dashboard/productWizard.service'

const humanActor = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }

jest.mock('../../../../src/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyCatalogProductUpdateGovernance: jest.fn().mockResolvedValue({ id: 'product-abc', active: true }),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
}))

// Plan 4: con un campo de IVA, el alta y la edición toman la organización ANTES del cerco (se prueba contra Postgres en
// tests/integration/fiscal/exclusionContable.trigger.integration.test.ts); aquí sólo el orden de llamada.
jest.mock('../../../../src/services/fiscal/exclusionContable', () => ({
  ...jest.requireActual('../../../../src/services/fiscal/exclusionContable'),
  bloquearParaCambiarIva: jest.fn().mockResolvedValue(undefined),
}))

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

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

/** Las formas que el negocio ya guarda, como las devuelve la base por clave (`formasGuardadas`): por cada marca pedida, la guardada. */
const guardadas = (pares: Record<string, string>) =>
  prismaMock.$queryRaw.mockResolvedValue(Object.entries(pares).map(([pedida, marca]) => ({ pedida, marca })) as any)
/** La consulta de marcas que se mandó (o `undefined`). */
const consultaDeMarcas = () =>
  (prismaMock.$queryRaw as jest.Mock).mock.calls
    .map(([q]) => q as { sql: string; values: unknown[] })
    .find(q => /"brand"/.test(q?.sql ?? ''))

const datosBase = { name: 'Papas Sabritas 45 g', sku: 'SAB045', price: 20, type: 'REGULAR' as any, categoryId: 'cat-001' }

describe('Marca del producto', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.product.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockResolvedValue([] as any)
  })

  describe('createProduct', () => {
    it('guarda la marca limpia (sin espacios de sobra)', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(makeMockProduct({ brand: 'Sabritas' }))

      await productService.createProduct('venue-xyz', { ...datosBase, brand: '  Sabritas  ' }, humanActor)

      expect(prismaMock.product.create.mock.calls[0][0].data.brand).toBe('Sabritas')
    })

    it('🔴 reusa la forma que ya usa el negocio: «sabritas» se guarda «Sabritas»', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      guardadas({ sabritas: 'Sabritas' })
      prismaMock.product.create.mockResolvedValue(makeMockProduct({ brand: 'Sabritas' }))

      await productService.createProduct('venue-xyz', { ...datosBase, brand: 'sabritas' }, humanActor)

      expect(prismaMock.product.create.mock.calls[0][0].data.brand).toBe('Sabritas')
      // Sólo las marcas de ESTE negocio, buscando la clave de la pedida (no una lista con tope).
      expect(consultaDeMarcas()?.values).toEqual(expect.arrayContaining(['venue-xyz', ['sabritas']]))
    })

    it('REGRESIÓN — sin marca (o vacía) el alta no lleva `brand` ni lee marcas', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 })
      prismaMock.product.create.mockResolvedValue(makeMockProduct())

      await productService.createProduct('venue-xyz', datosBase, humanActor)
      await productService.createProduct('venue-xyz', { ...datosBase, brand: '   ' }, humanActor)
      await productService.createProduct('venue-xyz', { ...datosBase, brand: null }, humanActor)

      for (const [args] of prismaMock.product.create.mock.calls) expect(args.data).not.toHaveProperty('brand')
      expect(consultaDeMarcas()).toBeUndefined()
    })
  })

  // El alta del panel va por el asistente de productos («Siguiente»), con su propia transacción.
  describe('asistente de productos (createProductStep1)', () => {
    beforeEach(() => {
      prismaMock.menuCategory.findFirst.mockResolvedValue({ id: 'cat-001', venueId: 'venue-xyz' } as any)
      prismaMock.product.create.mockResolvedValue(makeMockProduct())
    })

    it('guarda la marca con la forma que ya usa el negocio', async () => {
      guardadas({ PENAFIEL: 'Peñafiel' })
      await createProductStep1('venue-xyz', { name: 'Agua mineral', price: 18, categoryId: 'cat-001', brand: ' PENAFIEL ' }, humanActor)

      expect(prismaMock.product.create.mock.calls[0][0].data.brand).toBe('Peñafiel')
    })

    it('REGRESIÓN — sin marca no lleva `brand` ni lee marcas', async () => {
      await createProductStep1('venue-xyz', { name: 'Agua mineral', price: 18, categoryId: 'cat-001' }, humanActor)

      expect(prismaMock.product.create.mock.calls[0][0].data).not.toHaveProperty('brand')
      expect(consultaDeMarcas()).toBeUndefined()
    })
  })

  describe('updateProduct', () => {
    const editar = async (brand: string | null | undefined, antes: string | null, despues: string | null) => {
      prismaMock.product.findFirst.mockResolvedValue(makeMockProduct({ brand: antes }))
      prismaMock.product.findFirstOrThrow.mockResolvedValueOnce({
        ivaTratamiento: 'IVA_16',
        taxRate: 0.16,
        objetoImp: '02',
        price: new Decimal(20),
        soldByWeight: false,
        cost: null,
        brand: antes,
      })
      prismaMock.product.update.mockResolvedValue(makeMockProduct({ brand: despues }))
      return productService.updateProduct(
        'venue-xyz',
        'product-abc',
        brand === undefined ? { name: 'Papas' } : { name: 'Papas', brand },
        humanActor,
      )
    }

    it('cambia la marca, reusando la forma de OTRO producto del negocio (su propia marca no cuenta)', async () => {
      guardadas({ 'coca-cola': 'Coca-Cola' })
      await editar('coca-cola', null, 'Coca-Cola')

      expect(prismaMock.product.update.mock.calls[0][0].data.brand).toBe('Coca-Cola')
      expect(consultaDeMarcas()?.values).toEqual(expect.arrayContaining(['venue-xyz', 'product-abc']))
    })

    it('🔴 la bitácora (ActivityLog) dice de cuál a cuál cambió la marca', async () => {
      await editar('Pepsi', 'Coca-Cola', 'Pepsi')

      const data = (logAction as jest.Mock).mock.calls.find(([a]) => a.action === 'PRODUCT_UPDATED')[0].data
      expect(data.changes).toContain('brand')
      expect(data.brand).toEqual({ from: 'Coca-Cola', to: 'Pepsi' })
    })

    it('vaciar la marca la quita (null) y queda en la bitácora', async () => {
      await editar('', 'Coca-Cola', null)

      expect(prismaMock.product.update.mock.calls[0][0].data.brand).toBeNull()
      const data = (logAction as jest.Mock).mock.calls.find(([a]) => a.action === 'PRODUCT_UPDATED')[0].data
      expect(data.brand).toEqual({ from: 'Coca-Cola', to: null })
    })

    it('REGRESIÓN — una edición sin `brand` no toca la marca ni la bitácora la menciona', async () => {
      await editar(undefined, 'Sabritas', 'Sabritas')

      expect(prismaMock.product.update.mock.calls[0][0].data).not.toHaveProperty('brand')
      expect(consultaDeMarcas()).toBeUndefined()
      const data = (logAction as jest.Mock).mock.calls.find(([a]) => a.action === 'PRODUCT_UPDATED')[0].data
      expect(data).not.toHaveProperty('brand')
    })

    it('mandar la MISMA marca no la anota como cambio', async () => {
      await editar('Sabritas', 'Sabritas', 'Sabritas')

      const data = (logAction as jest.Mock).mock.calls.find(([a]) => a.action === 'PRODUCT_UPDATED')[0].data
      expect(data).not.toHaveProperty('brand')
    })
  })
})
