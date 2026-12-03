/**
 * El área de reportes al crear y editar una categoría (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Verifica:
 *  - con área, alta, restauración y edición escriben TODO en una transacción, bajo el candado del negocio (si falla, no queda
 *    nada a medias); el área se quita con vacío o null y reusa la equivalente que ya existe en OTRA categoría
 *  - SIN mandarla no se toca y se escribe como siempre, sin transacción ni candado (regresión)
 *  - al restaurar una eliminada, null o vacío explícitos la quitan y omitirla la conserva
 *  - los menús de la categoría: sólo los de ESTE negocio (400 antes de escribir) y, al editar, por diferencia (sin reordenar)
 *  - el esquema acepta el campo opcional, lo recorta y rechaza más de 40 caracteres, en español
 *  - la ficha de la categoría trae las áreas que ya tiene el negocio (también las de categorías eliminadas), para su selector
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

/**
 * La transacción del guardado CON área: un cliente aparte del de siempre, para poder afirmar que todo lo que se escribe sale por
 * ella. `orden` anota cada cosa cuando pasa (el candado, la lectura de áreas y cada escritura).
 */
function transaccion(guardada: Record<string, unknown>, areasQueYaExisten: string[] = []) {
  const orden: string[] = []
  const anota = <T>(que: string, valor: T) =>
    jest.fn(async (..._args: any[]) => {
      orden.push(que)
      return valor
    })
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      if (!strings.join('?').includes('pg_advisory_xact_lock')) return [{ previo: '0' }] // la espera acotada lee y restaura `lock_timeout`
      orden.push('candado')
      return []
    }),
    $executeRawUnsafe: jest.fn(async () => 0),
    menuCategory: {
      findMany: anota(
        'leer áreas',
        areasQueYaExisten.map(reportArea => ({ reportArea })),
      ),
      update: jest.fn(async ({ data }: any) => {
        orden.push('categoría')
        return { ...guardada, ...('reportArea' in data ? { reportArea: data.reportArea } : {}) }
      }),
      create: jest.fn(async ({ data }: any) => {
        orden.push('categoría')
        return { ...guardada, reportArea: data.reportArea ?? null }
      }),
    },
    menuCategoryAssignment: { deleteMany: anota('quitar menús', { count: 0 }), createMany: anota('agregar menús', { count: 0 }) },
    product: { updateMany: anota('productos', { count: 0 }) },
  }
  prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(tx))
  return { tx, orden }
}
const menu = (value: string) => ({ value, label: value })
const producto = (value: string) => ({ value, label: value })

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.menuCategory.findMany.mockReset().mockResolvedValue([])
  prismaMock.menuCategory.findUnique.mockReset()
  prismaMock.menuCategory.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.menuCategory.update.mockReset()
  prismaMock.menuCategory.create.mockReset()
  prismaMock.menuCategoryAssignment.deleteMany.mockReset()
  prismaMock.menuCategoryAssignment.createMany.mockReset()
  prismaMock.product.updateMany.mockReset().mockResolvedValue({ count: 0 })
  prismaMock.menu.count.mockReset()
  prismaMock.product.count.mockResolvedValue(0)
})

describe('updateMenuCategory — área de reportes', () => {
  it('🔴 con área, TODO el guardado va en una transacción: candado, áreas que ya existen, menús, productos y la ficha con su área', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    prismaMock.menu.count.mockResolvedValue(1)
    const { tx, orden } = transaccion(categoria({ name: 'Bizcochera' }), ['Cafetería', 'Panadería'])

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', {
      name: 'Bizcochera',
      reportArea: ' panaderia ',
      avoqadoMenus: [menu('m-comida')],
      avoqadoProducts: [producto('p-concha')],
    })

    expect(orden).toEqual(['candado', 'leer áreas', 'quitar menús', 'agregar menús', 'productos', 'categoría'])
    // Una sola escritura de la ficha, con el nombre y el área juntos (la equivalente que ya existía, como está escrita).
    expect(tx.menuCategory.update).toHaveBeenCalledTimes(1)
    expect(tx.menuCategory.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'cat-001', venueId: 'venue-xyz', deletedAt: null },
      data: { name: 'Bizcochera', reportArea: 'Panadería' },
    })
    // Las áreas se buscan en ESTE negocio y sin contar la categoría que se edita.
    expect(tx.menuCategory.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-xyz',
      reportArea: { not: null },
      id: { not: 'cat-001' },
    })
    // Nada se escribe por fuera de la transacción: si algo falla, no queda el nombre cambiado ni el menú movido.
    expect(prismaMock.menuCategory.update).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction.mock.calls[0][1]).toEqual({ timeout: 10_000 })
    // La respuesta trae el área como quedó guardada (la ficha la toma de aquí).
    expect(r.reportArea).toBe('Panadería')
  })

  it('🔴 si el guardado falla dentro de la transacción, el error sale tal cual y no se avisa ni se anota nada', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    const { tx } = transaccion(categoria())
    tx.menuCategory.update.mockRejectedValueOnce(new Error('la base rechazó la escritura'))

    await expect(menuService.updateMenuCategory('venue-xyz', 'cat-001', { name: 'Bizcochera', reportArea: 'Panadería' })).rejects.toThrow(
      'la base rechazó la escritura',
    )
    expect(logAction).not.toHaveBeenCalled()
  })

  it('guarda un área nueva, sin espacios de sobra', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria() as any)
    const { tx } = transaccion(categoria())

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: '  Panadería ' })

    expect(tx.menuCategory.update.mock.calls[0][0].data).toEqual({ reportArea: 'Panadería' })
    expect(r.reportArea).toBe('Panadería')
  })

  it.each([[null], [''], ['   ']])('con %p la deja sin área, bajo el mismo candado y sin buscar equivalentes', async valor => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    const { tx, orden } = transaccion(categoria({ reportArea: 'Panadería' }))

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: valor })

    expect(orden).toEqual(['candado', 'categoría'])
    expect(tx.menuCategory.update.mock.calls[0][0].data).toEqual({ reportArea: null })
    expect(r.reportArea).toBeNull()
  })

  it('la bitácora dice de cuál área a cuál cambió', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Cafetería' }) as any)
    transaccion(categoria({ reportArea: 'Cafetería' }))

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { reportArea: 'Panadería' })

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MENU_CATEGORY_UPDATED',
        data: { name: 'Bizcochero', reportArea: { from: 'Cafetería', to: 'Panadería' } },
      }),
    )
  })

  it('regresión: un guardado que NO manda el área escribe como siempre: sin transacción, sin candado y sin tocarla', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(categoria({ reportArea: 'Panadería' }) as any)
    prismaMock.menuCategory.update.mockResolvedValue(categoria({ reportArea: 'Panadería', description: 'Pan dulce' }) as any)

    const r = await menuService.updateMenuCategory('venue-xyz', 'cat-001', { description: 'Pan dulce' })

    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.update.mock.calls[0][0].data).toEqual({ description: 'Pan dulce' })
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(r.reportArea).toBe('Panadería')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'Bizcochero' } }))
  })
})

describe('createMenuCategory — área de reportes', () => {
  it('regresión: el alta de siempre (sin área) crea como siempre: sin transacción, sin candado y sin escribir área', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menuCategory.create.mockResolvedValue(categoria() as any)

    await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero' })

    expect(prismaMock.menuCategory.create.mock.calls[0][0].data).not.toHaveProperty('reportArea')
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.update).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it('🔴 con área (API o MCP): la categoría, sus menús, sus productos y su área se crean en UNA transacción, bajo el candado', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue(null)
    prismaMock.menu.count.mockResolvedValue(1)
    const { tx, orden } = transaccion(categoria(), ['Panadería'])

    const r = await menuService.createMenuCategory('venue-xyz', {
      name: 'Bizcochero',
      reportArea: 'PANADERIA',
      avoqadoMenus: [menu('m-comida')],
      avoqadoProducts: [producto('p-concha')],
    })

    expect(orden).toEqual(['candado', 'leer áreas', 'categoría', 'agregar menús', 'productos'])
    expect(tx.menuCategory.create.mock.calls[0][0].data).toMatchObject({ name: 'Bizcochero', reportArea: 'Panadería' })
    // Antes se creaba primero y el área iba en otro paso: si ese paso fallaba, la categoría ya existía y el alta contestaba error.
    expect(prismaMock.menuCategory.create).not.toHaveBeenCalled()
    expect(prismaMock.menuCategoryAssignment.createMany).not.toHaveBeenCalled()
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction.mock.calls[0][1]).toEqual({ timeout: 10_000 })
    expect(r.reportArea).toBe('Panadería')
  })

  describe('al restaurar una eliminada con el mismo nombre', () => {
    const eliminada = () => categoria({ deletedAt: new Date('2026-11-19'), active: false, reportArea: 'Panadería' })
    beforeEach(() => {
      prismaMock.menuCategory.findUnique.mockResolvedValue(eliminada() as any)
    })

    it('sin mandar el área conserva la que tenía (como su clave SAT o su horario) y no toma el candado', async () => {
      const { tx, orden } = transaccion(categoria({ reportArea: 'Panadería' }))

      const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero' })

      expect(orden).toEqual(['categoría', 'quitar menús'])
      expect(tx.menuCategory.update.mock.calls[0][0].data).not.toHaveProperty('reportArea')
      expect(r.reportArea).toBe('Panadería')
    })

    it.each([[null], ['']])('🔴 con %p explícito la QUITA, en la misma transacción que la restaura', async valor => {
      const { tx, orden } = transaccion(categoria({ reportArea: 'Panadería' }))

      const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', reportArea: valor })

      expect(orden).toEqual(['candado', 'categoría', 'quitar menús'])
      expect(tx.menuCategory.update).toHaveBeenCalledTimes(1)
      expect(tx.menuCategory.update.mock.calls[0][0].data).toMatchObject({ deletedAt: null, reportArea: null })
      expect(r.reportArea).toBeNull()
    })

    it('con texto reusa la equivalente de OTRA categoría (la propia no cuenta)', async () => {
      const { tx } = transaccion(categoria({ reportArea: 'Panadería' }), ['Cafetería'])

      const r = await menuService.createMenuCategory('venue-xyz', { name: 'Bizcochero', reportArea: 'cafeteria' })

      expect(tx.menuCategory.findMany.mock.calls[0][0].where).toMatchObject({ id: { not: 'cat-001' } })
      expect(r.reportArea).toBe('Cafetería')
    })
  })
})

describe('menús de la categoría — sólo los de ESTE negocio y sin reordenar los que siguen', () => {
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

    await menuService.updateMenuCategory('venue-xyz', 'cat-001', { description: 'Pan dulce' })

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

describe('getMenuCategoryById — las áreas del negocio para el selector de la ficha', () => {
  it('🔴 trae `reportAreas`: las que reconoce el guardado, también las que sólo viven en una categoría eliminada (auditoría r3)', async () => {
    prismaMock.menuCategory.findUnique.mockResolvedValue({ ...categoria(), products: [], menus: [] } as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }] as any)

    const ficha = await menuService.getMenuCategoryById('venue-xyz', 'cat-001')

    expect(ficha.reportAreas).toEqual(['Cafetería', 'Panadería'])
    // La misma lectura que usa el guardado para reusar una equivalente: todas las del negocio, sin filtrar las eliminadas.
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0]).toMatchObject({
      where: { venueId: 'venue-xyz', reportArea: { not: null } },
      distinct: ['reportArea'],
    })
    expect(ficha.name).toBe('Bizcochero')
  })

  it('si esa lectura falla, la ficha se entrega igual, sin el campo', async () => {
    const guardada = { ...categoria(), products: [], menus: [] }
    prismaMock.menuCategory.findUnique.mockResolvedValue(guardada as any)
    prismaMock.menuCategory.findMany.mockRejectedValue(new Error('la base no contestó'))

    expect(await menuService.getMenuCategoryById('venue-xyz', 'cat-001')).toEqual(guardada)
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
