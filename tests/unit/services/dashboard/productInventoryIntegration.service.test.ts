import { Decimal } from '@prisma/client/runtime/library'
import { MovementType } from '@prisma/client'

// import AppError from '../../../../src/errors/AppError'
import { prismaMock } from '../../../__helpers__/setup'

// Import the service - need to import after mock setup
import * as productInventoryIntegrationService from '../../../../src/services/dashboard/productInventoryIntegration.service'

// Helper to create mock Product
const createMockProduct = (overrides: Record<string, any> = {}) => ({
  id: 'product-123',
  venueId: 'venue-123',
  name: 'Test Product',
  price: new Decimal(100),
  cost: new Decimal(50),
  trackInventory: true,
  inventoryMethod: 'QUANTITY' as const,
  externalData: null,
  recipe: null,
  ...overrides,
})

// Helper to create mock Inventory
const createMockInventory = (overrides: Record<string, any> = {}) => ({
  id: 'inventory-123',
  productId: 'product-123',
  venueId: 'venue-123',
  currentStock: new Decimal(100),
  reservedStock: new Decimal(0),
  minimumStock: new Decimal(10),
  maximumStock: null,
  lastCountedAt: null,
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-20'),
  ...overrides,
})

describe('ProductInventoryIntegration Service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('deductInventoryForProduct - QUANTITY method', () => {
    /**
     * ✅ FIX VALIDATION: This test validates the 2025-11-29 fix
     * that deductSimpleStock now uses the Inventory table
     * instead of the RawMaterial table
     */
    it('should deduct stock from Inventory table for QUANTITY products', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(100),
      })

      // Mock top-level product.findUnique (called by getProductInventoryMethod)
      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      // Mock interactive transaction (callback pattern)
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        const txMock = {
          product: {
            findUnique: jest.fn().mockResolvedValue(mockProduct),
          },
          // Conditional UPDATE returns the new row (success path)
          $queryRaw: jest
            .fn()
            .mockResolvedValue([{ id: mockInventory.id, currentStock: new Decimal(98), previousStock: new Decimal(100) }]),
          inventory: {
            findUnique: jest.fn().mockResolvedValue(mockInventory),
            update: jest.fn().mockResolvedValue({
              ...mockInventory,
              currentStock: new Decimal(98),
            }),
          },
          inventoryMovement: {
            create: jest.fn().mockResolvedValue({
              id: 'movement-123',
              inventoryId: mockInventory.id,
              type: MovementType.SALE,
              quantity: new Decimal(-2),
              previousStock: new Decimal(100),
              newStock: new Decimal(98),
            }),
          },
        }
        return callback(txMock)
      })

      const result = await productInventoryIntegrationService.deductInventoryForProduct(
        'venue-123',
        'product-123',
        2, // quantity
        'order-123',
        'staff-123',
      )

      // Verify result structure
      expect(result).toEqual(
        expect.objectContaining({
          inventoryMethod: 'QUANTITY',
          inventoryId: 'inventory-123',
          quantityDeducted: 2,
          remainingStock: 98,
          previousStock: 100,
          message: 'Deducted 2 unit(s) from inventory tracking',
        }),
      )
    })

    it('should throw 404 error when no Inventory record exists', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
        name: 'Orphan Product',
      })

      // Mock top-level product.findUnique (called by getProductInventoryMethod)
      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      // Mock interactive transaction - returns null for inventory
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        const txMock = {
          product: {
            findUnique: jest.fn().mockResolvedValue(mockProduct),
          },
          // Conditional UPDATE affects 0 rows (no inventory record)
          $queryRaw: jest.fn().mockResolvedValue([]),
          inventory: {
            findUnique: jest.fn().mockResolvedValue(null), // No inventory!
          },
        }
        return callback(txMock)
      })

      await expect(
        productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 2, 'order-123'),
      ).rejects.toThrow(/No inventory record for product/)
    })

    it('con stock insuficiente deduce a NEGATIVO en vez de lanzar (Square-parity 2026-08-12)', async () => {
      // Antes este test fijaba el throw de "Insufficient stock" — que arriba
      // revertía una orden YA COBRADA a PENDING. La venta cobrada es un hecho:
      // el stock queda negativo y ese número ES la señal de descuadre.
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
        name: 'Low Stock Product',
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(5), // Only 5 units
      })

      // Mock top-level product.findUnique (called by getProductInventoryMethod)
      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const movementCreate = jest.fn().mockResolvedValue({})
      // Unconditional UPDATE: siempre afecta la fila, aunque quede negativa
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        const txMock = {
          product: {
            findUnique: jest.fn().mockResolvedValue(mockProduct),
          },
          $queryRaw: jest.fn().mockResolvedValue([{ id: mockInventory.id, currentStock: new Decimal(-5), previousStock: new Decimal(5) }]),
          inventory: {
            findUnique: jest.fn().mockResolvedValue(mockInventory),
          },
          inventoryMovement: { create: movementCreate },
        }
        return callback(txMock)
      })

      // Deduct 10 units (more than the 5 available) → -5, sin error
      const result: any = await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 10, 'order-123')

      expect(result.remainingStock).toBe(-5)
      expect(movementCreate).toHaveBeenCalledTimes(1)
    })

    it('should create InventoryMovement with correct audit data', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
        name: 'Audited Product',
      })
      const mockInventory = createMockInventory({
        id: 'inv-456',
        currentStock: new Decimal(50),
      })

      const movementCreateMock = jest.fn().mockResolvedValue({
        id: 'movement-456',
        inventoryId: 'inv-456',
        type: MovementType.SALE,
        quantity: new Decimal(-5),
        previousStock: new Decimal(50),
        newStock: new Decimal(45),
        reason: 'Sold 5x Audited Product',
        reference: 'order-789',
        createdBy: 'staff-456',
      })

      // Mock top-level product.findUnique (called by getProductInventoryMethod)
      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      // Mock interactive transaction
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        const txMock = {
          product: {
            findUnique: jest.fn().mockResolvedValue(mockProduct),
          },
          $queryRaw: jest.fn().mockResolvedValue([{ id: 'inv-456', currentStock: new Decimal(45), previousStock: new Decimal(50) }]),
          inventory: {
            findUnique: jest.fn().mockResolvedValue(mockInventory),
            update: jest.fn().mockResolvedValue({
              ...mockInventory,
              currentStock: new Decimal(45),
            }),
          },
          inventoryMovement: {
            create: movementCreateMock,
          },
        }
        return callback(txMock)
      })

      await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 5, 'order-789', 'staff-456')

      // Verify InventoryMovement was created with correct audit data
      expect(movementCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            inventoryId: 'inv-456',
            type: MovementType.SALE,
            reason: 'Sold 5x Audited Product',
            reference: 'order-789',
            createdBy: 'staff-456',
          }),
        }),
      )
    })

    it('should handle exact stock deduction (stock goes to zero)', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(10), // Exactly 10 units
      })

      // Mock top-level product.findUnique (called by getProductInventoryMethod)
      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      // Mock interactive transaction
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        const txMock = {
          product: {
            findUnique: jest.fn().mockResolvedValue(mockProduct),
          },
          $queryRaw: jest.fn().mockResolvedValue([{ id: mockInventory.id, currentStock: new Decimal(0), previousStock: new Decimal(10) }]),
          inventory: {
            findUnique: jest.fn().mockResolvedValue(mockInventory),
            update: jest.fn().mockResolvedValue({
              ...mockInventory,
              currentStock: new Decimal(0),
            }),
          },
          inventoryMovement: {
            create: jest.fn().mockResolvedValue({
              id: 'movement-123',
              inventoryId: mockInventory.id,
              type: MovementType.SALE,
              quantity: new Decimal(-10),
              previousStock: new Decimal(10),
              newStock: new Decimal(0),
            }),
          },
        }
        return callback(txMock)
      })

      const result = await productInventoryIntegrationService.deductInventoryForProduct(
        'venue-123',
        'product-123',
        10, // Deduct all 10
        'order-123',
      )

      // Cast to expected type for QUANTITY method
      expect((result as any).remainingStock).toBe(0)
    })
  })

  describe('getProductInventoryMethod', () => {
    it('should return QUANTITY when inventoryMethod is set to QUANTITY', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const result = await productInventoryIntegrationService.getProductInventoryMethod('product-123')

      expect(result).toBe('QUANTITY')
    })

    it('should return RECIPE when inventoryMethod is set to RECIPE', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: 'RECIPE',
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const result = await productInventoryIntegrationService.getProductInventoryMethod('product-123')

      expect(result).toBe('RECIPE')
    })

    it('should return null when trackInventory is false', async () => {
      const mockProduct = createMockProduct({
        trackInventory: false,
        inventoryMethod: null,
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const result = await productInventoryIntegrationService.getProductInventoryMethod('product-123')

      expect(result).toBeNull()
    })

    it('should fallback to RECIPE when product has recipe relation but no inventoryMethod', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: null, // Legacy product without explicit method
        recipe: { id: 'recipe-123' }, // Has a recipe
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const result = await productInventoryIntegrationService.getProductInventoryMethod('product-123')

      expect(result).toBe('RECIPE')
    })
  })

  describe('getProductInventoryStatus - QUANTITY method', () => {
    it('should return status from Inventory table for QUANTITY products', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        recipe: null,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(75),
        minimumStock: new Decimal(10),
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)
      prismaMock.inventory.findUnique.mockResolvedValue(mockInventory as any)

      const result = await productInventoryIntegrationService.getProductInventoryStatus('venue-123', 'product-123')

      expect(result).toEqual({
        inventoryMethod: 'QUANTITY',
        available: true,
        currentStock: 75,
        reorderPoint: 10,
        lowStock: false,
        message: '75 unit(s) in stock',
      })
    })

    it('should detect low stock correctly', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        recipe: null,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(8), // Below minimum of 10
        minimumStock: new Decimal(10),
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)
      prismaMock.inventory.findUnique.mockResolvedValue(mockInventory as any)

      const result = await productInventoryIntegrationService.getProductInventoryStatus('venue-123', 'product-123')

      expect(result.lowStock).toBe(true)
    })

    it('should return not available when stock is zero', async () => {
      const mockProduct = createMockProduct({
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        recipe: null,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(0),
        minimumStock: new Decimal(10),
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)
      prismaMock.inventory.findUnique.mockResolvedValue(mockInventory as any)

      const result = await productInventoryIntegrationService.getProductInventoryStatus('venue-123', 'product-123')

      expect(result.available).toBe(false)
    })
  })

  describe('Regression tests - ensure no breaking changes', () => {
    it('should not query RawMaterial for QUANTITY products', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(50),
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)
      prismaMock.inventory.findUnique.mockResolvedValue(mockInventory as any)
      // Mock array-based $transaction
      prismaMock.$transaction.mockResolvedValue([mockInventory, { id: 'movement-123' }])

      await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 5, 'order-123')

      // CRITICAL: Should NOT query RawMaterial for QUANTITY products
      expect(prismaMock.rawMaterial.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.rawMaterial.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
    })

    it('should not create RawMaterialMovement for QUANTITY products', async () => {
      const mockProduct = createMockProduct({
        inventoryMethod: 'QUANTITY',
        trackInventory: true,
      })
      const mockInventory = createMockInventory({
        currentStock: new Decimal(50),
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)
      prismaMock.inventory.findUnique.mockResolvedValue(mockInventory as any)
      // Mock array-based $transaction
      prismaMock.$transaction.mockResolvedValue([mockInventory, { id: 'movement-123' }])

      await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 5, 'order-123')

      // CRITICAL: Should NOT create RawMaterialMovement for QUANTITY products
      // The rawMaterialMovement mock should NOT be called
      expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
    })

    it('should skip deduction for products without inventory tracking', async () => {
      const mockProduct = createMockProduct({
        trackInventory: false,
        inventoryMethod: null,
      })

      prismaMock.product.findUnique.mockResolvedValue(mockProduct as any)

      const result = await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 5, 'order-123')

      expect(result.inventoryMethod).toBeNull()
      expect(result.message).toContain('No inventory deduction needed')

      // Should not query any inventory tables
      expect(prismaMock.inventory.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.rawMaterial.findUnique).not.toHaveBeenCalled()
    })
  })

  // ── Guard de tenant en la clasificación en lote (fase 5, audit Codex) ──
  // El clasificador filtraba SÓLO por productId. Al conectar más caminos de
  // cobro al posting (varios aceptan un orderId externo sin verificar el venue),
  // eso permitiría crear una línea de deducción contra el producto de OTRO
  // negocio. El venueId es obligatorio en la consulta, no opcional en la lectura.
  describe('getProductInventoryMethods — aislamiento por venue', () => {
    beforeEach(() => jest.clearAllMocks())

    it('filtra por venueId cuando se le pasa', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'p1', trackInventory: true, inventoryMethod: 'QUANTITY', recipe: null }] as any)

      await productInventoryIntegrationService.getProductInventoryMethods(['p1'], undefined, 'venue-1')

      expect(prismaMock.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue-1' }) }),
      )
    })

    it('un producto de OTRO venue no queda clasificado (no genera línea de deducción)', async () => {
      // La consulta acotada por venue simplemente no lo devuelve.
      prismaMock.product.findMany.mockResolvedValue([] as any)

      const methods = await productInventoryIntegrationService.getProductInventoryMethods(['p-ajeno'], undefined, 'venue-1')

      expect(methods.get('p-ajeno')).toBeUndefined()
    })

    it('sin venueId se comporta como antes (compat con los callers legacy)', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'p1', trackInventory: true, inventoryMethod: 'QUANTITY', recipe: null }] as any)

      await productInventoryIntegrationService.getProductInventoryMethods(['p1'])

      const where = (prismaMock.product.findMany.mock.calls[0][0] as any).where
      expect(where.venueId).toBeUndefined()
    })
  })

  // ── El costo de lo vendido por pieza (hz:7dc9092c:D1) ──
  // La venta por pieza escribía su movimiento SALE sin `unitCost`, y el costo de ventas (|cantidad| × unitCost) sumaba $0.
  // El movimiento guarda el costo vigente del producto en ese momento; la prueba contra Postgres vive en
  // tests/integration/inventory/costoDeLoVendidoPorPieza.integration.test.ts.
  describe('deductInventoryForProduct — el movimiento de venta guarda el costo del producto (hz:7dc9092c:D1)', () => {
    const vender = async (cost: Decimal | null) => {
      const product = createMockProduct({ cost })
      const movementCreate = jest.fn().mockResolvedValue({})
      prismaMock.product.findUnique.mockResolvedValue(product as any)
      prismaMock.$transaction.mockImplementation(async (callback: any) =>
        callback({
          product: { findUnique: jest.fn().mockResolvedValue(product) },
          $queryRaw: jest.fn().mockResolvedValue([{ id: 'inv-1', currentStock: new Decimal(97), previousStock: new Decimal(100) }]),
          inventoryMovement: { create: movementCreate },
        }),
      )
      await productInventoryIntegrationService.deductInventoryForProduct('venue-123', 'product-123', 3, 'order-1', 'staff-1')
      return movementCreate.mock.calls[0][0].data
    }

    beforeEach(() => jest.clearAllMocks())

    it('con costo capturado, el movimiento SALE lleva ese costo por pieza', async () => {
      const data = await vender(new Decimal('40.00'))

      expect(data.type).toBe(MovementType.SALE)
      expect(data.unitCost?.toString()).toBe('40')
    })

    it('sin costo capturado, el movimiento queda sin costo (null) y no truena', async () => {
      const data = await vender(null)

      expect(data.unitCost).toBeNull()
    })

    // Regresión: el resto del movimiento no cambia.
    it('cantidad, saldos, motivo y referencia siguen como antes', async () => {
      const data = await vender(new Decimal('40.00'))

      expect(Number(data.quantity)).toBe(-3)
      expect(Number(data.previousStock)).toBe(100)
      expect(Number(data.newStock)).toBe(97)
      expect(data.reason).toBe('Sold 3x Test Product')
      expect(data.reference).toBe('order-1')
      expect(data.postingLineId).toBeNull()
    })
  })
})
