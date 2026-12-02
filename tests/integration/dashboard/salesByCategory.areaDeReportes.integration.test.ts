/**
 * Área de reportes en «Ventas por categoría» (hz:5fad4f26:D1, founder 1-dic-2026) contra Postgres REAL: un mock devolvería lo que
 * se le diga y no probaría que la columna existe (la migración), que el reuso de áreas lee de la base, que el reporte no mueve
 * un centavo ni que dos guardados simultáneos esperan su turno (el candado por negocio) y terminan en UNA sola área.
 *
 * npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/salesByCategory.areaDeReportes.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import {
  MENSAJE_MENU_FUERA_DEL_NEGOCIO,
  createMenuCategory,
  deleteMenuCategory,
  updateMenuCategory,
} from '@/services/dashboard/menu.dashboard.service'
import { areasDelNegocio } from '@/services/menus/areaDeReportes'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

// 18:00 UTC = 12:00 en Ciudad de México: el mismo día local con TZ=UTC (producción) o TZ=America/Mexico_City.
const DAY = new Date('2025-03-11T18:00:00.000Z')
const RANGO = { startDate: '2025-03-09T00:00:00.000Z', endDate: '2025-03-12T23:59:59.999Z', groupBy: 'category' as const }

describe('área de reportes: guardar en la categoría y leer en «Ventas por categoría»', () => {
  let n: NegocioDePrueba
  let otro: NegocioDePrueba
  let bizcochero: string
  let francesero: string
  let bebidas: string
  let nombre: Record<string, string>
  let antes: Awaited<ReturnType<typeof getSalesByItem>>

  beforeAll(async () => {
    n = await crearNegocio('rpt-area')
    otro = await crearNegocio('rpt-area-otro')
    bizcochero = n.categoryId
    francesero = n.otraCategoriaId
    bebidas = (await createMenuCategory(n.venueId, { name: `Bebidas ${Date.now()}` })).id
    const categorias = await prisma.menuCategory.findMany({ where: { venueId: n.venueId }, select: { id: true, name: true }, take: 10 })
    nombre = Object.fromEntries(categorias.map(c => [c.id, c.name]))

    const producto = async (categoryId: string, name: string, price: number) =>
      (
        await prisma.product.create({
          data: {
            venueId: n.venueId,
            categoryId,
            sku: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name,
            price,
          } as any,
        })
      ).id
    const concha = await producto(bizcochero, 'Concha', 18.5)
    const baguette = await producto(francesero, 'Baguette', 32)
    const cafe = await producto(bebidas, 'Café', 45)

    const line = (productId: string, productName: string, quantity: number, unitPrice: number, discountAmount: number) => ({
      productId,
      productName,
      quantity,
      unitPrice,
      discountAmount,
      taxAmount: 0,
      total: Math.round((unitPrice * quantity - discountAmount) * 100) / 100,
    })
    const items = [line(concha, 'Concha', 6, 18.5, 1.11), line(baguette, 'Baguette', 2, 32, 0), line(cafe, 'Café', 3, 45, 0.5)]
    const total = items.reduce((s, i) => s + i.total, 0)
    await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `AREA-${Date.now()}`,
        createdAt: DAY,
        subtotal: total,
        taxAmount: 0,
        total,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        items: { create: items },
      },
    })

    // La foto de ANTES: el negocio todavía no usa áreas.
    antes = await getSalesByItem(n.venueId, RANGO)
  })

  afterAll(async () => {
    for (const negocio of [n, otro]) {
      if (!negocio?.venueId) continue
      await prisma.orderItem.deleteMany({ where: { order: { venueId: negocio.venueId } } })
      await prisma.order.deleteMany({ where: { venueId: negocio.venueId } })
      await negocio.limpiar()
    }
  })

  it('sin ninguna área, el reporte no trae el campo en ningún renglón', () => {
    expect(antes.items).toHaveLength(3)
    for (const item of antes.items) expect(Object.keys(item)).not.toContain('reportArea')
  })

  it('guardar el área la deja limpia y reusa la equivalente de otra categoría del MISMO negocio', async () => {
    // Otro negocio ya tiene «PANADERIA»: no cuenta para éste.
    await updateMenuCategory(otro.venueId, otro.categoryId, { reportArea: 'PANADERIA' })

    expect((await updateMenuCategory(n.venueId, bizcochero, { reportArea: '  Panadería ' })).reportArea).toBe('Panadería')
    expect((await updateMenuCategory(n.venueId, francesero, { reportArea: 'panaderia' })).reportArea).toBe('Panadería')
    expect((await updateMenuCategory(n.venueId, bebidas, { reportArea: 'Cafetería' })).reportArea).toBe('Cafetería')

    const guardadas = await prisma.menuCategory.findMany({
      where: { venueId: n.venueId },
      select: { id: true, reportArea: true },
      take: 10,
    })
    expect(Object.fromEntries(guardadas.map(c => [c.id, c.reportArea]))).toEqual({
      [bizcochero]: 'Panadería',
      [francesero]: 'Panadería',
      [bebidas]: 'Cafetería',
    })
  })

  it('🔴 con áreas cada renglón trae la suya y NINGÚN número se mueve respecto de la foto de antes', async () => {
    const despues = await getSalesByItem(n.venueId, RANGO)

    expect(Object.fromEntries(despues.items.map(i => [i.productName, i.reportArea]))).toEqual({
      [nombre[bizcochero]]: 'Panadería',
      [nombre[francesero]]: 'Panadería',
      [nombre[bebidas]]: 'Cafetería',
    })
    const sinArea = { ...despues, items: despues.items.map(({ reportArea: _area, ...resto }) => resto) }
    expect(sinArea).toStrictEqual(antes)
    // Concha 6 × 18.50 = 111.00 − 1.11 · Baguette 2 × 32 = 64.00 · Café 3 × 45 = 135.00 − 0.50
    expect(Math.round(despues.totals.grossSales * 100)).toBe(31000)
    expect(Math.round(despues.totals.discounts * 100)).toBe(161)
  })

  it('las apps (lo que pide /mobile) reciben lo de antes aunque el negocio use áreas', async () => {
    expect(await getSalesByItem(n.venueId, { ...RANGO, incluirAreaDeReportes: false })).toStrictEqual(antes)
  })

  it('un guardado que no manda el área no la borra; con null o vacío se quita', async () => {
    expect((await updateMenuCategory(n.venueId, bizcochero, { description: 'Pan dulce' })).reportArea).toBe('Panadería')
    expect((await updateMenuCategory(n.venueId, francesero, { reportArea: null })).reportArea).toBeNull()
    expect((await updateMenuCategory(n.venueId, bebidas, { reportArea: '   ' })).reportArea).toBeNull()

    const areas = await areasDelNegocio(n.venueId)
    expect([...areas.values()]).toEqual(['Panadería'])
  })

  it('al quitar todas las áreas el reporte vuelve a ser EXACTAMENTE el de antes', async () => {
    await updateMenuCategory(n.venueId, bizcochero, { reportArea: null })

    expect(await getSalesByItem(n.venueId, RANGO)).toStrictEqual(antes)
  })

  it('crear una categoría con área (API o MCP) reusa la equivalente', async () => {
    await updateMenuCategory(n.venueId, bizcochero, { reportArea: 'Panadería' })
    const nueva = await createMenuCategory(n.venueId, { name: `Pastelería ${Date.now()}`, reportArea: 'PANADERÍA' })

    expect(nueva.reportArea).toBe('Panadería')
  })

  it('🔴 el renglón se liga por el nombre EXACTO: una categoría vigente sin área le gana a una eliminada del mismo nombre', async () => {
    // La categoría «Bebidas …» (con ventas) se elimina con su área puesta y se crea otra con el MISMO nombre, sin área:
    // la eliminada se reusa (misma fila), y pedirla sin área (`null`) se la quita.
    await updateMenuCategory(n.venueId, bebidas, { reportArea: 'Cafetería' })
    expect(Object.fromEntries((await getSalesByItem(n.venueId, RANGO)).items.map(i => [i.productName, i.reportArea]))).toMatchObject({
      [nombre[bebidas]]: 'Cafetería',
    })
    await prisma.product.updateMany({ where: { venueId: n.venueId, categoryId: bebidas }, data: { deletedAt: new Date() } })
    await deleteMenuCategory(n.venueId, bebidas)
    // Eliminada, conserva su área: sus ventas de antes siguen saliendo bajo «Cafetería».
    expect(Object.fromEntries((await getSalesByItem(n.venueId, RANGO)).items.map(i => [i.productName, i.reportArea]))).toMatchObject({
      [nombre[bebidas]]: 'Cafetería',
    })

    // Restaurarla SIN mandar el área la conserva; con `null` explícito se la quita (antes volvía con el área vieja).
    const conservada = await createMenuCategory(n.venueId, { name: nombre[bebidas] })
    expect(conservada.id).toBe(bebidas)
    expect(conservada.reportArea).toBe('Cafetería')
    await deleteMenuCategory(n.venueId, bebidas)
    const limpia = await createMenuCategory(n.venueId, { name: nombre[bebidas], reportArea: null })
    expect(limpia.id).toBe(bebidas)
    expect(limpia.reportArea).toBeNull()
    expect((await prisma.menuCategory.findUnique({ where: { id: bebidas }, select: { reportArea: true } }))?.reportArea).toBeNull()

    const reporte = await getSalesByItem(n.venueId, RANGO)
    expect(Object.fromEntries(reporte.items.map(i => [i.productName, i.reportArea]))).toMatchObject({ [nombre[bebidas]]: null })
  })

  it('🔴 dos guardados simultáneos de la misma área escrita distinto terminan en UNA sola área (candado por negocio)', async () => {
    for (let ronda = 0; ronda < 8; ronda++) {
      await prisma.menuCategory.updateMany({ where: { venueId: n.venueId }, data: { reportArea: null } })

      const [a, b] = await Promise.all([
        updateMenuCategory(n.venueId, bizcochero, { reportArea: 'Panaderia' }),
        updateMenuCategory(n.venueId, francesero, { reportArea: 'Panadería' }),
      ])

      // Gana la que llegó primero, la que sea; lo que no puede pasar es que queden las dos.
      expect(['Panaderia', 'Panadería']).toContain(a.reportArea)
      expect(b.reportArea).toBe(a.reportArea)
      const areas = await prisma.menuCategory.findMany({
        where: { venueId: n.venueId, reportArea: { not: null } },
        select: { reportArea: true },
        distinct: ['reportArea'],
        take: 10,
      })
      expect(areas).toEqual([{ reportArea: a.reportArea }])
    }
  })

  it('🔴 un alta con área y una edición simultáneas también comparten el candado', async () => {
    for (let ronda = 0; ronda < 4; ronda++) {
      await prisma.menuCategory.updateMany({ where: { venueId: n.venueId }, data: { reportArea: null } })

      const [nueva, editada] = await Promise.all([
        createMenuCategory(n.venueId, { name: `Tés ${ronda} ${Date.now()}`, reportArea: 'CAFETERIA' }),
        updateMenuCategory(n.venueId, francesero, { reportArea: 'Cafetería' }),
      ])

      expect(['CAFETERIA', 'Cafetería']).toContain(nueva.reportArea)
      expect(editada.reportArea).toBe(nueva.reportArea)
    }
  })
})

describe('menús de la categoría al guardar la ficha (hz:5fad4f26:D1, auditoría)', () => {
  let n: NegocioDePrueba
  let otro: NegocioDePrueba
  const menu = (venueId: string, name: string) => prisma.menu.create({ data: { venueId, name: `${name} ${Date.now()}` } })
  const asignaciones = async (categoryId: string) =>
    prisma.menuCategoryAssignment.findMany({
      where: { categoryId },
      select: { id: true, menuId: true, displayOrder: true },
      orderBy: { menuId: 'asc' },
      take: 20,
    })

  beforeAll(async () => {
    n = await crearNegocio('rpt-area-menus')
    otro = await crearNegocio('rpt-area-menus-otro')
  })

  afterAll(async () => {
    for (const negocio of [n, otro]) if (negocio?.venueId) await negocio.limpiar()
  })

  it('🔴 guardar la ficha no mueve la categoría dentro de sus menús: sólo quita los que ya no vienen y agrega los nuevos', async () => {
    const [comida, cena, desayuno] = [await menu(n.venueId, 'Comida'), await menu(n.venueId, 'Cena'), await menu(n.venueId, 'Desayuno')]
    await prisma.menuCategoryAssignment.createMany({
      data: [
        { menuId: comida.id, categoryId: n.categoryId, displayOrder: 3 },
        { menuId: cena.id, categoryId: n.categoryId, displayOrder: 5 },
      ],
    })
    const antes = await asignaciones(n.categoryId)
    const deComida = antes.find(a => a.menuId === comida.id)!

    // La ficha reenvía TODOS sus menús en cada guardado, también al cambiar sólo el área.
    await updateMenuCategory(n.venueId, n.categoryId, {
      reportArea: 'Panadería',
      avoqadoMenus: [comida, cena].map(m => ({ value: m.id, label: m.name })),
    })
    expect(await asignaciones(n.categoryId)).toEqual(antes)

    // Quitar «Cena» y agregar «Desayuno»: «Comida» conserva su fila y su orden.
    await updateMenuCategory(n.venueId, n.categoryId, { avoqadoMenus: [comida, desayuno].map(m => ({ value: m.id, label: m.name })) })
    const despues = await asignaciones(n.categoryId)
    expect(despues).toHaveLength(2)
    expect(despues.find(a => a.menuId === comida.id)).toEqual(deComida)
    expect(despues.find(a => a.menuId === cena.id)).toBeUndefined()
    expect(despues.find(a => a.menuId === desayuno.id)).toMatchObject({ displayOrder: 0 })
  })

  it('🔴 un menú de OTRO negocio se rechaza en español y no se escribe nada (alta y edición)', async () => {
    const ajeno = await menu(otro.venueId, 'Ajeno')
    const antes = await asignaciones(n.categoryId)

    await expect(
      updateMenuCategory(n.venueId, n.categoryId, { name: 'No debe guardarse', avoqadoMenus: [{ value: ajeno.id, label: 'Ajeno' }] }),
    ).rejects.toMatchObject({ statusCode: 400, message: MENSAJE_MENU_FUERA_DEL_NEGOCIO })
    expect(await asignaciones(n.categoryId)).toEqual(antes)
    expect((await prisma.menuCategory.findUnique({ where: { id: n.categoryId }, select: { name: true } }))?.name).not.toBe(
      'No debe guardarse',
    )

    const nombreNuevo = `Con menú ajeno ${Date.now()}`
    await expect(
      createMenuCategory(n.venueId, { name: nombreNuevo, avoqadoMenus: [{ value: ajeno.id, label: 'Ajeno' }] }),
    ).rejects.toMatchObject({ statusCode: 400, message: MENSAJE_MENU_FUERA_DEL_NEGOCIO })
    expect(await prisma.menuCategory.count({ where: { venueId: n.venueId, name: nombreNuevo } })).toBe(0)
    expect(await prisma.menuCategoryAssignment.count({ where: { menuId: ajeno.id } })).toBe(0)
  })
})
