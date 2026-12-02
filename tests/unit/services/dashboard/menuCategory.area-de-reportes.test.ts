/**
 * El área de reportes al crear y editar una categoría (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Verifica:
 *  - editar guarda el área, la quita con vacío o null, y reusa la equivalente que ya existe en OTRA categoría
 *  - editar SIN mandar el área no la toca (regresión: los guardados de hoy no la borran)
 *  - crear sin área no la escribe ni consulta nada (regresión: el alta del panel no la manda)
 *  - el esquema acepta el campo opcional, lo recorta y rechaza más de 40 caracteres, en español
 */
import { prismaMock } from '../../../__helpers__/setup'
import * as menuService from '../../../../src/services/dashboard/menu.dashboard.service'
import { CreateMenuCategorySchema, UpdateMenuCategorySchema } from '../../../../src/schemas/dashboard/menuCategory.schema'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

jest.mock('../../../../src/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))
jest.mock('../../../../src/utils/slugify', () => ({
  generateSlug: jest.fn((name: string) => name.toLowerCase().replace(/\s+/g, '-')),
}))

const categoria = (over: Record<string, unknown> = {}) => ({
  id: 'cat-001',
  venueId: 'venue-xyz',
  name: 'Bizcochero',
  slug: 'bizcochero',
  description: null,
  displayOrder: 0,
  imageUrl: null,
  color: null,
  icon: null,
  parentId: null,
  active: true,
  deletedAt: null,
  availableFrom: null,
  availableUntil: null,
  availableDays: [],
  defaultSatProductKey: null,
  defaultSatUnitKey: null,
  reportArea: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  ...over,
})

const datosDelUpdate = () => prismaMock.menuCategory.update.mock.calls[0][0].data

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.menuCategory.findMany.mockReset().mockResolvedValue([])
  prismaMock.menuCategory.findUnique.mockReset()
  prismaMock.menuCategory.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.menuCategory.update.mockReset()
  prismaMock.menuCategory.create.mockReset()
  prismaMock.product.count.mockResolvedValue(0)
})

describe('updateMenuCategory — área de reportes', () => {
  it('guarda un área nueva, sin espacios de sobra', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: '  Panadería ' })

    expect(datosDelUpdate().reportArea).toBe('Panadería')
    expect(r.reportArea).toBe('Panadería')
  })

  it('reusa la equivalente de otra categoría del negocio: «panaderia» guarda «Panadería»', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }] as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'panaderia' })

    expect(datosDelUpdate().reportArea).toBe('Panadería')
    // Las áreas se buscan en ESTE negocio y sin contar la categoría que se edita.
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-xyz',
      reportArea: { not: null },
      id: { not: 'cat-001' },
    })
  })

  it.each([[null], [''], ['   ']])('con %p la deja sin área', async valor => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: null }) as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: valor })

    expect(datosDelUpdate()).toHaveProperty('reportArea', null)
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it('la bitácora dice de cuál área a cuál cambió', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Cafetería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'Panadería' })

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MENU_CATEGORY_UPDATED',
        data: { name: 'Bizcochero', reportArea: { from: 'Cafetería', to: 'Panadería' } },
      }),
    )
  })

  it('regresión: un guardado que NO manda el área no la toca ni la consulta', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería', description: 'Pan dulce' }) as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { description: 'Pan dulce' })

    expect(datosDelUpdate()).not.toHaveProperty('reportArea')
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'Bizcochero' } }))
  })
})

describe('createMenuCategory — área de reportes', () => {
  it('regresión: el alta de siempre (sin área) no la escribe ni consulta áreas', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.create.mockResolvedValue(categoria() as any)

    await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero' })

    expect(prismaMock.menuCategory.create.mock.calls[0][0].data).not.toHaveProperty('reportArea')
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it('con área (API o MCP) la guarda, reusando la equivalente que ya existe', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ reportArea: 'Panadería' }] as any)
    prismaMock.menuCategory.create.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)

    await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', reportArea: 'PANADERIA' })

    expect(prismaMock.menuCategory.create.mock.calls[0][0].data.reportArea).toBe('Panadería')
  })
})

describe('esquema de la categoría — reportArea', () => {
  const params = { venueId: 'cmf0000000000000000000001', categoryId: 'cmf0000000000000000000002' }

  it('es opcional: un cuerpo sin el campo pasa y no lo inventa', () => {
    const r = UpdateMenuCategorySchema.parse({ body: { name: 'Bizcochero' }, params })
    expect(r.body).not.toHaveProperty('reportArea')
    expect(CreateMenuCategorySchema.parse({ body: { name: 'Bizcochero' }, params: { venueId: params.venueId } }).body).not.toHaveProperty(
      'reportArea',
    )
  })

  it('acepta texto (recortado) y null', () => {
    expect(UpdateMenuCategorySchema.parse({ body: { reportArea: '  Panadería ' }, params }).body.reportArea).toBe('Panadería')
    expect(UpdateMenuCategorySchema.parse({ body: { reportArea: null }, params }).body.reportArea).toBeNull()
  })

  it('rechaza más de 40 caracteres, con mensaje en español', () => {
    const r = UpdateMenuCategorySchema.safeParse({ body: { reportArea: 'x'.repeat(41) }, params })
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0].message).toBe('El área no puede tener más de 40 caracteres')
    expect(UpdateMenuCategorySchema.safeParse({ body: { reportArea: 'x'.repeat(40) }, params }).success).toBe(true)
  })
})
