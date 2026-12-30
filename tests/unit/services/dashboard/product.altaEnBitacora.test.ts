/**
 * El alta de un producto desde el panel dice QUIÉN la hizo en la Bitácora (hz:00e03653:D8): el renglón salía sin persona en la
 * ficha y en el asistente sin piezas.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { createProduct, updateProduct } from '../../../../src/services/dashboard/product.dashboard.service'
import { createProductWithInventory } from '../../../../src/services/dashboard/productWizard.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

jest.mock('../../../../src/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const persona = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }
const servicio = { type: 'SERVICE' as const, serviceName: 'demo' } as any
const producto: any = {
  id: 'p1',
  venueId: 'v1',
  name: 'Vela aromática',
  sku: 'VEL-1',
  price: new Decimal(120),
  type: 'REGULAR',
  trackInventory: false,
  externalData: null,
  category: { id: 'cat-1', name: 'Regalos' },
  modifierGroups: [],
  inventory: null,
  recipe: null,
}
const datos: any = { name: 'Vela aromática', sku: 'VEL-1', price: 120, type: 'REGULAR', categoryId: 'cat-1' }
const altas = () => (logAction as jest.Mock).mock.calls.map(([fila]) => fila).filter(fila => fila.action === 'PRODUCT_CREATED')

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([] as any)
  prismaMock.menuCategory.findUnique.mockResolvedValue(producto.category)
  prismaMock.menuCategory.findFirst.mockResolvedValue(producto.category)
  prismaMock.product.findFirst.mockResolvedValue(null)
  prismaMock.product.findUnique.mockResolvedValue(producto)
  prismaMock.product.create.mockResolvedValue(producto)
  prismaMock.product.update.mockResolvedValue(producto)
})

describe('el alta desde el panel en la Bitácora', () => {
  it('la ficha: un renglón con la persona', async () => {
    await createProduct('v1', datos, persona)

    expect(altas()).toEqual([
      { venueId: 'v1', staffId: 'staff-1', action: 'PRODUCT_CREATED', entity: 'Product', entityId: 'p1', data: { name: 'Vela aromática' } },
    ])
  })

  it('el asistente sin piezas: un renglón con la persona', async () => {
    await createProductWithInventory('v1', { product: datos, inventory: { useInventory: false } as any }, persona)

    expect(altas()).toEqual([expect.objectContaining({ staffId: 'staff-1', entityId: 'p1' })])
  })

  it('un proceso del sistema no inventa una persona', async () => {
    await createProduct('v1', datos, servicio)

    expect(altas()).toHaveLength(1)
    expect(altas()[0].staffId).toBeUndefined()
  })
})

// La IA conectada (MCP) y las altas por lote no pasan por el esquema de la ficha: la regla vive en el servicio (hz:e8fc64b1:D6).
describe('un nombre de puros espacios', () => {
  it('no se da de alta', async () => {
    await expect(createProduct('v1', { ...datos, name: '   ' }, persona)).rejects.toMatchObject({
      statusCode: 400,
      message: 'El nombre del producto es obligatorio',
    })
    expect(prismaMock.product.create).not.toHaveBeenCalled()
  })

  it('no se guarda al editar', async () => {
    await expect(updateProduct('v1', 'p1', { name: ' \t' } as any, persona)).rejects.toMatchObject({
      statusCode: 400,
      message: 'El nombre del producto es obligatorio',
    })
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })
})
