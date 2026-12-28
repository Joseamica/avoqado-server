/**
 * Quitar un producto de una categoría (hz:5fad4f26:D11, founder 2-dic-2026). El DUEÑO abre «Hamburguesas», toca la ✕ de
 * «Hamburguesa BBQ» y guarda: antes le salía «guardada» y la BBQ seguía ahí, porque el guardado sólo MOVÍA a la categoría los
 * productos elegidos y nunca sacaba los que ya no venían.
 *
 * Como en Square y Toast, quitarlo no lo borra ni lo esconde: pasa a «Sin categoría» (se crea sola o se reusa) y se sigue
 * vendiendo. El panel manda la lista EXPLÍCITA de los que quitó (`removedProductIds`); el servidor sólo mueve los de esa lista que
 * SIGAN en la categoría. Contra Postgres REAL (base desechable), negocio NUEVO por caso.
 */
import { updateMenuCategory, getMenus } from '@/services/dashboard/menu.dashboard.service'
import * as bitacora from '@/services/dashboard/activity-log.service'
import { listMenus } from '@/services/mobile/menu.mobile.service'
import { visiblesDe } from '@/services/devices/deviceMenus.service'
import { loadCategoryVisibility } from '@/services/online-ordering/menu.service'
import socketManager from '@/communication/sockets'
import prisma from '@/utils/prismaClient'
import type { UpdateMenuCategoryDto } from '@/schemas/dashboard/menuCategory.schema'
import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SIN_CATEGORIA = 'Sin categoría'
const aviso = jest.fn()

beforeEach(() => {
  aviso.mockReset()
  jest.spyOn(socketManager, 'getBroadcastingService').mockReturnValue({ broadcastMenuCategoryUpdated: aviso } as never)
})

afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

/** «Hamburguesas» en el menú «Comida» (el de los aparatos), con la BBQ y la clásica. */
async function hamburguesas() {
  const x: Negocio = await nuevoNegocio({ contabilidad: false })
  const menu = await prisma.menu.create({ data: { venueId: x.venueId, name: 'Comida', isDefault: true } })
  const categoria = (name: string, parentId?: string) =>
    prisma.menuCategory.create({ data: { venueId: x.venueId, name, slug: name.toLowerCase().replace(/\s+/g, '-'), parentId } })
  const cat = await categoria('Hamburguesas')
  await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: cat.id } })
  const producto = (name: string, categoryId = cat.id) =>
    prisma.product.create({ data: { venueId: x.venueId, categoryId, sku: `${name}-${x.rfc}`, name, price: 120 } })
  const bbq = await producto('Hamburguesa BBQ')
  const clasica = await producto('Hamburguesa clásica')
  return { x, menu, cat, bbq, clasica, producto, categoria }
}

const categoriaDe = async (productId: string) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { category: { select: { name: true } } } })).category.name
const sinCategoria = (venueId: string) =>
  prisma.menuCategory.findMany({ where: { venueId, name: SIN_CATEGORIA }, select: { id: true, deletedAt: true, active: true } })
/** Lo que manda el panel al quitar: los productos que quedaron y la lista de los quitados. */
const quitar = (quedan: { id: string; name: string }[], quitados: string[]): UpdateMenuCategoryDto => ({
  avoqadoProducts: quedan.map(p => ({ value: p.id, label: p.name })),
  removedProductIds: quitados,
})

describe('quitar un producto de una categoría', () => {
  it('🔴 lo pasa a «Sin categoría», que se crea sola en los mismos menús: la caja lo sigue viendo', async () => {
    const { x, menu, cat, bbq, clasica } = await hamburguesas()

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await categoriaDe(bbq.id)).toBe(SIN_CATEGORIA)
    expect(await categoriaDe(clasica.id)).toBe('Hamburguesas') // lo que no se quitó no se toca
    const [sin] = await sinCategoria(x.venueId)
    expect(sin).toMatchObject({ active: true, deletedAt: null })
    // Se sigue vendiendo: activa y sin borrar.
    expect(await prisma.product.findUniqueOrThrow({ where: { id: bbq.id }, select: { active: true, deletedAt: true } })).toEqual({
      active: true,
      deletedAt: null,
    })

    // POS (Mesas, /mobile/menus): «Comida» trae «Sin categoría».
    const mesas = await listMenus(x.venueId)
    expect(mesas.menus.find(m => m.id === menu.id)?.categoryIds).toEqual(expect.arrayContaining([cat.id, sin.id]))
    // TPV (/tpv/menus): la BBQ sale dentro de «Sin categoría» en «Comida».
    const tpv = await getMenus(x.venueId)
    const enComida = tpv.find(m => m.id === menu.id)!.categories.find(c => c.categoryId === sin.id)
    expect(enComida?.category.products.map(p => p.id)).toEqual([bbq.id])
    // «Menú del aparato»: un aparato que eligió «Comida» también la ve.
    const asignaciones = await prisma.menuCategoryAssignment.findMany({
      where: { menuId: menu.id },
      select: { menuId: true, categoryId: true },
    })
    const activas = await prisma.menuCategory.findMany({
      where: { venueId: x.venueId, active: true },
      select: { id: true, parentId: true },
    })
    expect(visiblesDe([menu.id], asignaciones, activas).visibleCategoryIds).toEqual(expect.arrayContaining([sin.id]))
  })

  it('🔴 la «Sin categoría» nueva va AL FINAL: en la caja no sale antes que las que el dueño ya ordenó (hz:a9657299:D7)', async () => {
    const { x, menu, cat, bbq, clasica, categoria } = await hamburguesas()
    // El dueño ordenó su menú desde 1: Bebidas y luego Hamburguesas. Con orden 0, «Sin categoría» salía hasta arriba.
    const bebidas = await categoria('Bebidas')
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: bebidas.id, displayOrder: 1 } })
    await prisma.menuCategory.update({ where: { id: bebidas.id }, data: { displayOrder: 1 } })
    await prisma.menuCategoryAssignment.updateMany({ where: { menuId: menu.id, categoryId: cat.id }, data: { displayOrder: 2 } })
    await prisma.menuCategory.update({ where: { id: cat.id }, data: { displayOrder: 2 } })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    const [sin] = await sinCategoria(x.venueId)
    const enOrden = [bebidas.id, cat.id, sin.id]
    expect((await listMenus(x.venueId)).menus.find(m => m.id === menu.id)?.categoryIds).toEqual(enOrden) // Mesas
    expect((await getMenus(x.venueId)).find(m => m.id === menu.id)!.categories.map(c => c.categoryId)).toEqual(enOrden) // la terminal
    const todas = await prisma.menuCategory.findMany({
      where: { venueId: x.venueId },
      orderBy: { displayOrder: 'asc' },
      select: { id: true },
    })
    expect(todas.map(c => c.id)).toEqual(enOrden) // «Cobrar» y el panel ordenan por la categoría
  })

  it('🔴 queda en la bitácora y los aparatos se enteran de las dos categorías', async () => {
    const { x, cat, bbq, clasica } = await hamburguesas()
    const escrito = jest.spyOn(bitacora, 'logAction')

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    const [sin] = await sinCategoria(x.venueId)
    expect(escrito).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: x.venueId,
        action: 'MENU_CATEGORY_UPDATED',
        entityId: cat.id,
        data: expect.objectContaining({
          productosQuitados: { a: { id: sin.id, name: SIN_CATEGORIA }, productos: [{ id: bbq.id, name: 'Hamburguesa BBQ' }] },
        }),
      }),
    )
    expect(escrito).toHaveBeenCalledWith(expect.objectContaining({ venueId: x.venueId, action: 'MENU_CATEGORY_CREATED', entityId: sin.id }))
    expect(aviso).toHaveBeenCalledWith(x.venueId, expect.objectContaining({ categoryId: cat.id, affectedItemCount: 1 }))
    expect(aviso).toHaveBeenCalledWith(
      x.venueId,
      expect.objectContaining({ categoryId: sin.id, categoryName: SIN_CATEGORIA, action: 'CREATED', affectedItemCount: 1 }),
    )
    escrito.mockRestore()
  })

  it('🔴 reusa la «Sin categoría» que ya tiene el negocio (también con otras mayúsculas): nunca dos', async () => {
    const { x, cat, bbq, clasica, categoria } = await hamburguesas()
    const ya = await categoria('Sin Categoría')

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await prisma.product.findUniqueOrThrow({ where: { id: bbq.id } })).categoryId).toBe(ya.id)
    expect(await prisma.menuCategory.count({ where: { venueId: x.venueId } })).toBe(2)
    expect(aviso).toHaveBeenCalledWith(x.venueId, expect.objectContaining({ categoryId: ya.id, action: 'UPDATED' }))
  })

  it('🔴 una «Sin categoría» que el dueño eliminó se vuelve a mostrar, prendida (como al crearla a mano)', async () => {
    const { x, cat, bbq, clasica, categoria } = await hamburguesas()
    const vieja = await categoria(SIN_CATEGORIA)
    await prisma.menuCategory.update({ where: { id: vieja.id }, data: { active: false, deletedAt: new Date() } })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await prisma.product.findUniqueOrThrow({ where: { id: bbq.id } })).categoryId).toBe(vieja.id)
    expect(await sinCategoria(x.venueId)).toEqual([{ id: vieja.id, active: true, deletedAt: null }])
  })

  it('🔴 una ficha abierta desde antes no saca lo que otra persona agregó mientras tanto', async () => {
    const { x, cat, bbq, clasica, producto } = await hamburguesas()
    // Mientras el dueño tiene la ficha abierta, otro gerente agrega la doble a «Hamburguesas».
    const doble = await producto('Hamburguesa doble')

    // La ficha del dueño no conoce la doble: manda lo que ve (la clásica) y quita la BBQ.
    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await categoriaDe(doble.id)).toBe('Hamburguesas')
    expect(await categoriaDe(bbq.id)).toBe(SIN_CATEGORIA)
  })

  it('un producto de la lista que ya no está en esta categoría no se toca, y si ninguno sigue no se crea «Sin categoría»', async () => {
    const { x, cat, bbq, clasica, categoria } = await hamburguesas()
    const bebidas = await categoria('Bebidas')
    // Otro gerente ya movió la BBQ a «Bebidas».
    await prisma.product.update({ where: { id: bbq.id }, data: { categoryId: bebidas.id } })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await categoriaDe(bbq.id)).toBe('Bebidas')
    expect(await sinCategoria(x.venueId)).toEqual([])
  })

  it('REGRESIÓN: sin lista de quitados, nada cambia (un panel viejo que sólo manda los que quedan)', async () => {
    const { x, cat, bbq, clasica } = await hamburguesas()

    await updateMenuCategory(x.venueId, cat.id, { avoqadoProducts: [{ value: clasica.id, label: clasica.name }] } as never)

    expect(await categoriaDe(bbq.id)).toBe('Hamburguesas')
    expect(await sinCategoria(x.venueId)).toEqual([])
  })

  it('en la ficha de la propia «Sin categoría», quitar no mueve nada (no hay a dónde mandarlo)', async () => {
    const { x, bbq, categoria } = await hamburguesas()
    const sin = await categoria(SIN_CATEGORIA)
    await prisma.product.update({ where: { id: bbq.id }, data: { categoryId: sin.id } })

    await updateMenuCategory(x.venueId, sin.id, quitar([], [bbq.id]))

    expect((await prisma.product.findUniqueOrThrow({ where: { id: bbq.id } })).categoryId).toBe(sin.id)
    expect(await prisma.menuCategory.count({ where: { venueId: x.venueId, name: SIN_CATEGORIA } })).toBe(1)
  })

  it('🔴 de una SUBcategoría (su menú lo pone el padre): «Sin categoría» queda en el menú del padre', async () => {
    const { x, menu, cat, producto, categoria } = await hamburguesas()
    const res = await categoria('Res', cat.id) // hija de «Hamburguesas», sin menú propio: la caja la ve por su padre
    const arrachera = await producto('Arrachera', res.id)
    const sirloin = await producto('Sirloin', res.id)

    await updateMenuCategory(x.venueId, res.id, quitar([sirloin], [arrachera.id]))

    const [sin] = await sinCategoria(x.venueId)
    const mesas = await listMenus(x.venueId)
    expect(mesas.menus.find(m => m.id === menu.id)?.categoryIds).toEqual(expect.arrayContaining([res.id, sin.id]))
    expect(await categoriaDe(arrachera.id)).toBe(SIN_CATEGORIA)
  })

  it('todo va en la transacción del guardado: si la ficha no se puede guardar, no se mueve nada ni se crea «Sin categoría»', async () => {
    const { x, cat, bbq, clasica } = await hamburguesas()

    // Una impresora que ya no existe hace fallar la escritura de la ficha, DESPUÉS de mover los productos.
    await expect(
      updateMenuCategory(x.venueId, cat.id, { ...quitar([clasica], [bbq.id]), printStationId: 'cnoexiste0000000000000000' } as never),
    ).rejects.toBeDefined()

    expect(await categoriaDe(bbq.id)).toBe('Hamburguesas')
    expect(await sinCategoria(x.venueId)).toEqual([])
  })

  it('CARRERA: dos guardados a la vez en un negocio sin «Sin categoría» crean UNA sola', async () => {
    const { x, cat, bbq, clasica, producto, categoria } = await hamburguesas()
    const bebidas = await categoria('Bebidas')
    const agua = await producto('Agua', bebidas.id)
    const refresco = await producto('Refresco', bebidas.id)

    await Promise.all([
      updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id])),
      updateMenuCategory(x.venueId, bebidas.id, quitar([refresco], [agua.id])),
    ])

    const sin = await sinCategoria(x.venueId)
    expect(sin).toHaveLength(1)
    expect(await categoriaDe(bbq.id)).toBe(SIN_CATEGORIA)
    expect(await categoriaDe(agua.id)).toBe(SIN_CATEGORIA)
  })
})

/** Auditoría r1 (hz:a9657299:D7): el negocio ya tenía una «Sin categoría», con lo suyo. */
describe('quitar un producto cuando «Sin categoría» ya existe', () => {
  const MANANA = { availableFrom: '08:00', availableUntil: '12:00' }
  /** ¿La tienda en línea vende esta categoría a las 8 de la noche (México)? */
  const enLineaALas20 = async (venueId: string, categoryId: string) => {
    const categoria = await prisma.menuCategory.findUniqueOrThrow({ where: { id: categoryId } })
    return (await loadCategoryVisibility(venueId, new Date('2026-12-22T02:00:00Z'), [categoria]))(categoryId)
  }
  const menusDe = async (categoryId: string) =>
    (await prisma.menuCategoryAssignment.findMany({ where: { categoryId }, select: { menuId: true } })).map(a => a.menuId)
  /** «Hamburguesas» en «Comida», y una «Sin categoría» sin menú con «Huevos», que ya se vende en la tienda en línea. */
  async function conHuevosEnLinea() {
    const h = await hamburguesas()
    const sin = await h.categoria(SIN_CATEGORIA)
    const huevos = await h.producto('Huevos', sin.id)
    await prisma.product.update({ where: { id: huevos.id }, data: { availableOnline: true } })
    return { ...h, sin, huevos }
  }

  it('🔴 lo que ya vendía en línea todo el día no queda con el horario del menú de origen; a un menú sólo de aparatos sí entra', async () => {
    const { x, menu, cat, bbq, clasica, sin } = await conHuevosEnLinea()
    await prisma.menu.update({ where: { id: menu.id }, data: MANANA })
    const barra = await prisma.menu.create({ data: { venueId: x.venueId, name: 'Barra', appliesToOnline: false, ...MANANA } })
    await prisma.menuCategoryAssignment.create({ data: { menuId: barra.id, categoryId: cat.id } })
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(true)

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await categoriaDe(bbq.id)).toBe(SIN_CATEGORIA)
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(true)
    expect(await menusDe(sin.id)).toEqual([barra.id])
  })

  it('🔴 lo que sólo vendía en la mañana no se empieza a vender en la noche', async () => {
    const { x, cat, bbq, clasica, sin } = await conHuevosEnLinea()
    const desayunos = await prisma.menu.create({ data: { venueId: x.venueId, name: 'Desayunos', ...MANANA } })
    await prisma.menuCategoryAssignment.create({ data: { menuId: desayunos.id, categoryId: sin.id } })
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(false)

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id])) // «Comida» no tiene horario

    expect(await enLineaALas20(x.venueId, sin.id)).toBe(false)
    expect(await menusDe(sin.id)).toEqual([desayunos.id])
  })

  it('si en línea no cambia nada (el menú de origen no tiene horario), entra a ese menú y la caja lo ve', async () => {
    const { x, menu, cat, bbq, clasica, sin } = await conHuevosEnLinea()

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await menusDe(sin.id)).toEqual([menu.id])
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(true)
  })

  /** Como lo guarda el panel: siempre con días. «Todo el día» = los 7 y sin horas. */
  const TODOS = { availableDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] }
  const menuCon = async (venueId: string, categoryId: string, data: { name: string; availableFrom?: string; availableUntil?: string }) => {
    const menu = await prisma.menu.create({ data: { venueId, ...TODOS, ...data } })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId } })
    return menu.id
  }

  it('🔴 dos menús «todo el día» hechos en el panel (los 7 días, sin horas): entra también al segundo, en línea no cambia nada', async () => {
    const { x, menu, cat, bbq, clasica, sin } = await conHuevosEnLinea()
    await prisma.menu.update({ where: { id: menu.id }, data: TODOS })
    const bebidas = await menuCon(x.venueId, sin.id, { name: 'Bebidas' })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await menusDe(sin.id)).sort()).toEqual([menu.id, bebidas].sort())
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(true)
  })

  it('🔴 un menú con el mismo horario que uno que ya tiene sí se suma; uno con otro horario, no', async () => {
    const { x, menu, cat, bbq, clasica, sin } = await conHuevosEnLinea()
    await prisma.menu.update({ where: { id: menu.id }, data: { ...TODOS, ...MANANA } })
    await menuCon(x.venueId, cat.id, { name: 'Cenas', availableFrom: '19:00', availableUntil: '23:00' })
    const desayunos = await menuCon(x.venueId, sin.id, { name: 'Desayunos', ...MANANA })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await menusDe(sin.id)).sort()).toEqual([menu.id, desayunos].sort())
    expect(await enLineaALas20(x.venueId, sin.id)).toBe(false)
  })

  it('🔴 lo que la tienda no puede vender (por peso) no cuenta; lo que está pausado sí, porque puede volver', async () => {
    const { x, menu, cat, bbq, clasica, sin, huevos } = await conHuevosEnLinea()
    await prisma.menu.update({ where: { id: menu.id }, data: MANANA })
    await prisma.product.update({ where: { id: huevos.id }, data: { active: false } })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))
    expect(await menusDe(sin.id)).toEqual([])

    await prisma.product.update({ where: { id: huevos.id }, data: { active: true, soldByWeight: true } })
    await updateMenuCategory(x.venueId, cat.id, quitar([], [clasica.id]))
    expect(await menusDe(sin.id)).toEqual([menu.id])
  })

  it('si no vende nada en línea, entra al menú de origen aunque tenga horario', async () => {
    const { x, menu, cat, bbq, clasica, sin, huevos } = await conHuevosEnLinea()
    await prisma.product.update({ where: { id: huevos.id }, data: { availableOnline: false } })
    await prisma.menu.update({ where: { id: menu.id }, data: MANANA })

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await menusDe(sin.id)).toEqual([menu.id])
  })

  it('🔴 pausada y sin productos (la «eliminó» desde la app): se prende, para que lo que llega se siga vendiendo', async () => {
    const { x, cat, bbq, clasica, categoria } = await hamburguesas()
    const sin = await categoria(SIN_CATEGORIA)
    await prisma.menuCategory.update({ where: { id: sin.id }, data: { active: false } })
    const escrito = jest.spyOn(bitacora, 'logAction')

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect(await categoriaDe(bbq.id)).toBe(SIN_CATEGORIA)
    expect(await sinCategoria(x.venueId)).toEqual([{ id: sin.id, active: true, deletedAt: null }])
    expect(aviso).toHaveBeenCalledWith(x.venueId, expect.objectContaining({ categoryId: sin.id, action: 'ENABLED', active: true }))
    expect(escrito).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'MENU_CATEGORY_UPDATED', entityId: sin.id, data: expect.objectContaining({ active: true }) }),
    )
    escrito.mockRestore()
  })

  it('🔴 pausada y con productos: se rechaza con su porqué y no se mueve nada (prenderla vendería lo que el dueño escondió)', async () => {
    const { x, cat, bbq, clasica, sin } = await conHuevosEnLinea()
    await prisma.menuCategory.update({ where: { id: sin.id }, data: { active: false } })

    await expect(updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('está pausada'),
    })

    expect(await categoriaDe(bbq.id)).toBe('Hamburguesas')
    expect(await sinCategoria(x.venueId)).toEqual([{ id: sin.id, active: false, deletedAt: null }])
    expect(await menusDe(sin.id)).toEqual([])
  })

  it('🔴 «Sin categoria», sin acento, es la misma: no se crea otra', async () => {
    const { x, cat, bbq, clasica, categoria } = await hamburguesas()
    const ya = await categoria('Sin categoria')

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await prisma.product.findUniqueOrThrow({ where: { id: bbq.id } })).categoryId).toBe(ya.id)
    expect(await prisma.menuCategory.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it('si hay dos, usa la que está a la venta', async () => {
    const { x, cat, bbq, clasica, categoria, sin } = await conHuevosEnLinea()
    await prisma.menuCategory.update({ where: { id: sin.id }, data: { active: false } })
    const aLaVenta = await categoria('Sin categoria') // la app deja crearla: busca repetidas sin acento

    await updateMenuCategory(x.venueId, cat.id, quitar([clasica], [bbq.id]))

    expect((await prisma.product.findUniqueOrThrow({ where: { id: bbq.id } })).categoryId).toBe(aLaVenta.id)
  })
})
