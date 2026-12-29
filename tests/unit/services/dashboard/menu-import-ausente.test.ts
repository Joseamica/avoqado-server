/**
 * Volver a importar el menú no borra lo que el archivo no trae (hz:274c81db:D1).
 * El archivo básico no lleva costo, etiquetas ni alérgenos: ausente = la columna no se toca, como la duración y la marca.
 */
import { prismaMock } from '../../../__helpers__/setup'
import * as menuService from '../../../../src/services/dashboard/menu.dashboard.service'

jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

jest.mock('../../../../src/utils/slugify', () => ({
  generateSlug: jest.fn((name: string) => name.toLowerCase().replace(/\s+/g, '-')),
}))

jest.mock('../../../../src/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceComputedForVenue: jest.fn(),
}))

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const VENUE = 'venue-1'
const ACTOR = { type: 'HUMAN' as const, staffId: 'staff-1' }

/** Arma el payload mínimo de import con UN producto. */
const importPayload = (product: Record<string, any>) => ({
  mode: 'merge' as const,
  categories: [{ name: 'Bebidas', slug: 'bebidas', products: [{ name: 'Latte', sku: 'SKU-1', price: 60, ...product }] }],
})

/** Cablea el mock de Prisma; `existing` = producto ya en la DB (o null). */
function wirePrisma(existing: Record<string, any> | null) {
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.menu.findFirst.mockResolvedValue({ id: 'menu-1', venueId: VENUE } as any)
  prismaMock.menuCategory.findFirst.mockResolvedValue(null as any)
  prismaMock.menuCategory.create.mockResolvedValue({ id: 'cat-1', venueId: VENUE } as any)
  prismaMock.menuCategoryAssignment.findFirst.mockResolvedValue(null as any)
  prismaMock.menuCategoryAssignment.create.mockResolvedValue({} as any)
  prismaMock.product.findMany.mockResolvedValue([] as any)
  prismaMock.product.findFirst.mockResolvedValue(existing as any)
  prismaMock.product.create.mockResolvedValue({ id: 'prod-1' } as any)
  prismaMock.product.update.mockResolvedValue({ id: 'prod-1' } as any)
  prismaMock.inventory.findFirst.mockResolvedValue(null as any)
}
const EXISTENTE = {
  id: 'prod-1',
  venueId: VENUE,
  sku: 'SKU-1',
  cost: 20,
  tags: ['popular'],
  allergens: ['dairy'],
  description: 'Con leche',
}
const datosDelUpdate = () => (prismaMock.product.update as jest.Mock).mock.calls[0][0].data

describe('importMenu — lo que el archivo no trae no se toca', () => {
  beforeEach(() => jest.clearAllMocks())

  it('un producto que ya existe conserva costo, etiquetas, alérgenos y descripción', async () => {
    wirePrisma(EXISTENTE)
    await menuService.importMenu(VENUE, importPayload({ price: 65 }) as any, ACTOR as any)

    const data = datosDelUpdate()
    expect(data.price).toBe(65)
    // Prisma no escribe una llave `undefined`; `null` o `[]` sí borran.
    for (const campo of ['cost', 'tags', 'allergens', 'description']) expect(data[campo]).toBeUndefined()
  })

  it('lo que el archivo sí trae se guarda, también un costo en 0', async () => {
    wirePrisma(EXISTENTE)
    const trae = { cost: 0, tags: ['nuevo'], allergens: ['nuts'], description: 'Con avena' }
    await menuService.importMenu(VENUE, importPayload(trae) as any, ACTOR as any)

    expect(datosDelUpdate()).toMatchObject(trae)
  })

  it('una pestaña vieja del panel manda la descripción vacía: se vacía, como siempre', async () => {
    wirePrisma(EXISTENTE)
    await menuService.importMenu(VENUE, importPayload({ description: '' }) as any, ACTOR as any)

    expect(datosDelUpdate().description).toBeNull()
  })

  it('una lista con puros valores vacíos (pestaña vieja, celda con espacios) tampoco borra; una lista vacía sí', async () => {
    wirePrisma(EXISTENTE)
    await menuService.importMenu(VENUE, importPayload({ tags: ['', ' '], allergens: [] }) as any, ACTOR as any)

    expect(datosDelUpdate().tags).toBeUndefined()
    expect(datosDelUpdate().allergens).toEqual([])
  })

  it('un producto nuevo sin esos datos nace vacío, como siempre', async () => {
    wirePrisma(null)
    await menuService.importMenu(VENUE, importPayload({}) as any, ACTOR as any)

    expect((prismaMock.product.create as jest.Mock).mock.calls[0][0].data).toMatchObject({
      cost: null,
      tags: [],
      allergens: [],
      description: null,
    })
  })
})
