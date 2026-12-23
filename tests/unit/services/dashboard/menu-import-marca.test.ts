/**
 * importMenu y la marca del producto (hz:5fad4f26:D18): la columna «Marca» del archivo se guarda limpia y con la forma que ya usa el
 * negocio, al crear y al actualizar. Ausente o vacía = la columna no se toca (re-importar sin la columna no borra marcas).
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

import { assertLegacyCatalogGovernanceComputedForVenue } from '../../../../src/services/master-catalog/catalogGovernance.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const VENUE = 'venue-tienda'
const ACTOR = { type: 'HUMAN' as const, staffId: 'staff-1' }

/** Arma el payload mínimo de import con UN producto. */
const importPayload = (product: Record<string, any>) => ({
  mode: 'merge' as const,
  categories: [{ name: 'Botanas', slug: 'botanas', products: [{ name: 'Papas 45 g', sku: 'SKU-1', price: 20, ...product }] }],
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
  // Las formas que ya guarda el negocio, por clave (`formasGuardadas`): ninguna, salvo que la prueba diga otra cosa.
  prismaMock.$queryRaw.mockResolvedValue([] as any)
}

/** Las marcas que el negocio ya guarda, como las devuelve la base: por cada marca pedida (limpia), su forma guardada. */
const guardadas = (pares: Record<string, string>) =>
  prismaMock.$queryRaw.mockResolvedValue(Object.entries(pares).map(([pedida, marca]) => ({ pedida, marca })) as any)

const bitacoraDeProducto = () => (logAction as jest.Mock).mock.calls.map(([a]) => a).filter(a => a.action === 'PRODUCT_UPDATED')

describe('importMenu — marca del producto', () => {
  beforeEach(() => jest.clearAllMocks())

  it('CREA con la marca, reusando la forma que ya usa el negocio', async () => {
    wirePrisma(null)
    guardadas({ sabritas: 'Sabritas' })

    await menuService.importMenu(VENUE, importPayload({ brand: ' sabritas ' }) as any, ACTOR as any)

    expect(prismaMock.product.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ brand: 'Sabritas' }) }),
    )
  })

  it('ACTUALIZA la marca de un producto que ya existía', async () => {
    wirePrisma({ id: 'prod-1', venueId: VENUE, sku: 'SKU-1', brand: null })

    await menuService.importMenu(VENUE, importPayload({ brand: 'Bimbo' }) as any, ACTOR as any)

    expect(prismaMock.product.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ brand: 'Bimbo' }) }))
  })

  it('REGRESIÓN: sin la columna (o vacía) no toca la marca ni lee las del negocio', async () => {
    wirePrisma({ id: 'prod-1', venueId: VENUE, sku: 'SKU-1', brand: 'Sabritas' })

    await menuService.importMenu(VENUE, importPayload({}) as any, ACTOR as any)
    await menuService.importMenu(VENUE, importPayload({ brand: '  ' }) as any, ACTOR as any)

    for (const [args] of (prismaMock.product.update as jest.Mock).mock.calls) expect(args.data).not.toHaveProperty('brand')
    const leyoMarcas = (prismaMock.product.findMany as jest.Mock).mock.calls.some(([a]) => a?.where?.brand)
    expect(leyoMarcas).toBe(false)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(bitacoraDeProducto()).toEqual([])
  })

  it('🔴 lee las marcas del negocio DENTRO de la transacción y DESPUÉS de la guardia que bloquea el negocio (Codex D18 #4)', async () => {
    wirePrisma(null)
    const orden: string[] = []
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      orden.push('transacción')
      return cb(prismaMock)
    })
    ;(assertLegacyCatalogGovernanceComputedForVenue as jest.Mock).mockImplementation(async () => {
      orden.push('guardia')
    })
    prismaMock.$queryRaw.mockImplementation((async () => {
      orden.push('marcas')
      return [{ pedida: 'sabritas', marca: 'Sabritas' }]
    }) as any)

    await menuService.importMenu(VENUE, importPayload({ brand: 'sabritas' }) as any, ACTOR as any)

    expect(orden).toEqual(['transacción', 'guardia', 'marcas'])
    expect(prismaMock.product.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ brand: 'Sabritas' }) }),
    )
  })

  it('🔴 re-importar con OTRA marca deja PRODUCT_UPDATED con la de antes y la nueva; con la misma, nada (Codex D18 #4)', async () => {
    wirePrisma({ id: 'prod-1', venueId: VENUE, sku: 'SKU-1', brand: 'Sabritas' })
    await menuService.importMenu(VENUE, importPayload({ brand: 'Barcel' }) as any, ACTOR as any)

    expect(bitacoraDeProducto()).toEqual([
      expect.objectContaining({
        venueId: VENUE,
        staffId: 'staff-1',
        entity: 'Product',
        entityId: 'prod-1',
        data: expect.objectContaining({ brand: { from: 'Sabritas', to: 'Barcel' }, reason: 'MENU_IMPORT' }),
      }),
    ])

    jest.clearAllMocks()
    wirePrisma({ id: 'prod-1', venueId: VENUE, sku: 'SKU-1', brand: 'Sabritas' })
    guardadas({ sabritas: 'Sabritas' })
    await menuService.importMenu(VENUE, importPayload({ brand: 'sabritas' }) as any, ACTOR as any)
    expect(bitacoraDeProducto()).toEqual([])
  })
})
