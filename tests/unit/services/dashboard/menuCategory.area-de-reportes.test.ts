/**
 * El área de reportes al crear y editar una categoría (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Verifica:
 *  - editar guarda el área en un paso propio (después de la escritura principal), la quita con vacío o null, y reusa la
 *    equivalente que ya existe en OTRA categoría; SIN mandarla no la toca (regresión: los guardados de hoy no la borran)
 *  - crear sin área no la escribe ni consulta nada (regresión: el alta del panel no la manda); al restaurar una eliminada,
 *    null o vacío explícitos la quitan y omitirla la conserva
 *  - los menús de la categoría: sólo los de ESTE negocio (400 antes de escribir) y, al editar, por diferencia (sin reordenar)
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

/** Lo que escribió el paso del área (el `update` de `guardarAreaDeReportes`): el último de la prueba. */
const areaEscrita = () => {
  const llamadas = prismaMock.menuCategory.update.mock.calls
  return llamadas[llamadas.length - 1][0]
}
/** Los datos de la escritura PRINCIPAL de la edición (la primera). */
const datosDelUpdate = () => prismaMock.menuCategory.update.mock.calls[0][0].data

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.menuCategory.findMany.mockReset().mockResolvedValue([])
  prismaMock.menuCategory.findUnique.mockReset()
  prismaMock.menuCategory.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.menuCategory.update.mockReset()
  prismaMock.menuCategory.create.mockReset()
  prismaMock.menuCategoryAssignment.deleteMany.mockReset()
  prismaMock.menuCategoryAssignment.createMany.mockReset()
  prismaMock.menu.count.mockReset()
  prismaMock.product.count.mockResolvedValue(0)
})

describe('updateMenuCategory — área de reportes', () => {
  it('guarda un área nueva, sin espacios de sobra, en su paso propio DESPUÉS de la escritura principal', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria() as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: '  Panadería ' })

    expect(prismaMock.menuCategory.update).toHaveBeenCalledTimes(2)
    expect(datosDelUpdate()).not.toHaveProperty('reportArea')
    expect(areaEscrita()).toEqual({ where: { id: 'cat-001', venueId: 'venue-xyz' }, data: { reportArea: 'Panadería' } })
    // La respuesta trae el área como quedó guardada (la ficha la toma de aquí).
    expect(r.reportArea).toBe('Panadería')
  })

  it('reusa la equivalente de otra categoría del negocio: «panaderia» guarda «Panadería»', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }] as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria() as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'panaderia' })

    expect(areaEscrita().data).toEqual({ reportArea: 'Panadería' })
    expect(r.reportArea).toBe('Panadería')
    // Las áreas se buscan en ESTE negocio y sin contar la categoría que se edita.
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-xyz',
      reportArea: { not: null },
      id: { not: 'cat-001' },
    })
  })

  it.each([[null], [''], ['   ']])('con %p la deja sin área', async valor => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: valor })

    expect(areaEscrita().data).toEqual({ reportArea: null })
    expect(r.reportArea).toBeNull()
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it('la bitácora dice de cuál área a cuál cambió', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Cafetería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Cafetería' }) as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'Panadería' })

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MENU_CATEGORY_UPDATED',
        data: { name: 'Bizcochero', reportArea: { from: 'Cafetería', to: 'Panadería' } },
      }),
    )
  })

  it('regresión: un guardado que NO manda el área no la toca, no la consulta y no toma el candado', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería', description: 'Pan dulce' }) as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { description: 'Pan dulce' })

    expect(prismaMock.menuCategory.update).toHaveBeenCalledTimes(1)
    expect(datosDelUpdate()).not.toHaveProperty('reportArea')
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(r.reportArea).toBe('Panadería')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'Bizcochero' } }))
  })
})

describe('createMenuCategory — área de reportes', () => {
  it('regresión: el alta de siempre (sin área) no la escribe, no consulta áreas y no toma el candado', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.create.mockResolvedValue(categoria() as any)

    await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero' })

    expect(prismaMock.menuCategory.create.mock.calls[0][0].data).not.toHaveProperty('reportArea')
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.update).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('con área (API o MCP) la guarda después de crear, reusando la equivalente que ya existe', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ reportArea: 'Panadería' }] as any)
    prismaMock.menuCategory.create.mockResolvedValue(categoria() as any)

    const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', reportArea: 'PANADERIA' })

    expect(prismaMock.menuCategory.create.mock.calls[0][0].data).not.toHaveProperty('reportArea')
    expect(areaEscrita()).toEqual({ where: { id: 'cat-001', venueId: 'venue-xyz' }, data: { reportArea: 'Panadería' } })
    expect(r.reportArea).toBe('Panadería')
  })

  describe('al restaurar una eliminada con el mismo nombre', () => {
    const eliminada = () => categoria({ deletedAt: new Date('2026-11-19'), active: false, reportArea: 'Panadería' })
    beforeEach(() => {
      prismaMock.menuCategory.findUnique.mockResolvedValue(eliminada() as any)
      // La restauración (primera escritura) devuelve la fila como estaba, con su área.
      prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    })

    it('sin mandar el área conserva la que tenía (como su clave SAT o su horario)', async () => {
      const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero' })

      expect(prismaMock.menuCategory.update).toHaveBeenCalledTimes(1)
      expect(datosDelUpdate()).not.toHaveProperty('reportArea')
      expect(r.reportArea).toBe('Panadería')
    })

    it.each([[null], ['']])('🔴 con %p explícito la QUITA (antes se restauraba con su área vieja)', async valor => {
      const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', reportArea: valor })

      expect(prismaMock.menuCategory.update).toHaveBeenCalledTimes(2)
      expect(areaEscrita()).toEqual({ where: { id: 'cat-001', venueId: 'venue-xyz' }, data: { reportArea: null } })
      expect(r.reportArea).toBeNull()
    })
  })
})

describe('menús de la categoría — sólo los de ESTE negocio y sin reordenar los que siguen', () => {
  const menu = (value: string) => ({ value, label: value })

  it('🔴 editar: quita sólo los menús que ya no vienen y crea sólo los nuevos; los que siguen conservan su orden', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria() as any)
    prismaMock.menu.count.mockResolvedValue(2)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { avoqadoMenus: [menu('m-comida'), menu('m-cena')] })

    // Nunca se borran TODAS: sólo las de menús que ya no vienen (antes se borraban todas y se recreaban con orden 0).
    expect(prismaMock.menuCategoryAssignment.deleteMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategoryAssignment.deleteMany).toHaveBeenCalledWith({
      where: { categoryId: 'cat-001', menuId: { notIn: ['m-comida', 'm-cena'] } },
    })
    expect(prismaMock.menuCategoryAssignment.createMany).toHaveBeenCalledWith({
      data: [
        { menuId: 'm-comida', categoryId: 'cat-001' },
        { menuId: 'm-cena', categoryId: 'cat-001' },
      ],
      skipDuplicates: true,
    })
  })

  it('editar sin menús los quita todos y no crea ninguno', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria() as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { avoqadoMenus: [] })

    expect(prismaMock.menuCategoryAssignment.deleteMany).toHaveBeenCalledWith({ where: { categoryId: 'cat-001', menuId: { notIn: [] } } })
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
    expect(prismaMock.menu.count).not.toHaveBeenCalled()
  })

  it('regresión: un guardado que no manda menús no toca las asignaciones', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria() as any)

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'Panadería' })

    expect(prismaMock.menuCategoryAssignment.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
  })

  it('🔴 editar con un menú de OTRO negocio: 400 en español y no escribe nada', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menu.count.mockResolvedValue(1) // de los dos, sólo uno es de este negocio

    await expect(
      menuService.updateMenuCategory('venue-xyz', 'cat-001', { name: 'Otro nombre', avoqadoMenus: [menu('m-propio'), menu('m-ajeno')] }),
    ).rejects.toMatchObject({ statusCode: 400, message: menuService.MENSAJE_MENU_FUERA_DEL_NEGOCIO })

    expect(prismaMock.menu.count).toHaveBeenCalledWith({ where: { id: { in: ['m-propio', 'm-ajeno'] }, venueId: 'venue-xyz' } })
    expect(prismaMock.menuCategoryAssignment.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.update).not.toHaveBeenCalled()
  })

  it('🔴 alta con un menú de OTRO negocio: 400 en español y no crea la categoría', async () => {
    prismaMock.menu.count.mockResolvedValue(0)

    await expect(
      menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', avoqadoMenus: [menu('m-ajeno')] }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: menuService.MENSAJE_MENU_FUERA_DEL_NEGOCIO,
    })

    expect(prismaMock.menuCategory.create).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
  })

  it('alta con menús del negocio: los asigna (el mismo menú repetido cuenta una vez)', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.create.mockResolvedValue(categoria() as any)
    prismaMock.menu.count.mockResolvedValue(1)

    await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', avoqadoMenus: [menu('m-comida'), menu('m-comida')] })

    expect(prismaMock.menu.count).toHaveBeenCalledWith({ where: { id: { in: ['m-comida'] }, venueId: 'venue-xyz' } })
    expect(prismaMock.menuCategoryAssignment.createMany).toHaveBeenCalledWith({ data: [{ menuId: 'm-comida', categoryId: 'cat-001' }] })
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
