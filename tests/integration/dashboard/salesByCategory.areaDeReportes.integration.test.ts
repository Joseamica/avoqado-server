/**
 * Área de reportes en «Ventas por categoría» (hz:5fad4f26:D1, founder 1-dic-2026) contra Postgres REAL: un mock devolvería lo que
 * se le diga y no probaría que la columna existe (la migración), que el reuso de áreas lee de la base, que el reporte no mueve
 * un centavo, que dos guardados simultáneos esperan su turno (el candado por negocio) y terminan en UNA sola área, ni que un
 * guardado que falla se deshace entero (la categoría, sus menús y su área van en una transacción), ni que el SQL que agrupa por el
 * dato de la categoría (con su null) corre y separa las ventas sin categoría de una categoría real que se llame como su etiqueta.
 *
 * npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/salesByCategory.areaDeReportes.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getCategoryMixConDato, getChartData } from '@/services/dashboard/generalStats.dashboard.service'
import {
  MENSAJE_MENU_FUERA_DEL_NEGOCIO,
  createMenuCategory,
  deleteMenuCategory,
  getMenuCategoryById,
  listMenuCategoriesForVenue,
  updateMenuCategory,
} from '@/services/dashboard/menu.dashboard.service'
import { areasDelNegocio } from '@/services/menus/areaDeReportes'
import { PresupuestoDeEspera } from '@/utils/esperaDeCandados'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

// 18:00 UTC = 12:00 en Ciudad de México: el mismo día local con TZ=UTC (producción) o TZ=America/Mexico_City.
const DAY = new Date('2025-03-11T18:00:00.000Z')
const FECHAS = { startDate: '2025-03-09T00:00:00.000Z', endDate: '2025-03-12T23:59:59.999Z' }
/** Lo que pide «Ventas por categoría» del DASHBOARD: agrupado por categoría y con las áreas. */
const RANGO = { ...FECHAS, groupBy: 'category' as const, incluirAreaDeReportes: true }
/** Lo que piden «Ventas por artículo → Categoría» y las apps: el mismo reporte, sin áreas. */
const SIN_PEDIR_AREAS = { ...FECHAS, groupBy: 'category' as const }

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

  it('🔴 quien no pide las áreas («Ventas por artículo → Categoría», las apps) recibe lo de antes aunque el negocio las use', async () => {
    expect(await getSalesByItem(n.venueId, SIN_PEDIR_AREAS)).toStrictEqual(antes)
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

  it('🔴 si el candado del negocio no se suelta a tiempo: 409 y NADA queda a medias (ni la categoría creada ni el nombre cambiado)', async () => {
    // La espera de candados de la transacción, corta para la prueba (en la vida real son 6 s de una transacción de 10 s).
    const espera = jest.spyOn(PresupuestoDeEspera, 'para').mockImplementation(() => new PresupuestoDeEspera(300, { timeoutMs: 10_000 }))
    // Otro guardado de área de ESTE negocio que no termina: tiene el candado hasta que la prueba lo suelte.
    let soltar!: () => void
    const hastaSoltar = new Promise<void>(resolve => (soltar = resolve))
    let avisar!: () => void
    const yaLoTiene = new Promise<void>(resolve => (avisar = resolve))
    const otroGuardado = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`area-de-reportes:${n.venueId}`}, 0))::text`
        avisar()
        await hastaSoltar
      },
      { timeout: 25_000 },
    )
    await yaLoTiene
    // Por si el código no acota la espera: a los 8 s se suelta de todos modos (la prueba falla en sus afirmaciones, no colgada).
    const seguro = setTimeout(soltar, 8_000)
    const nombreNuevo = `Con candado ${Date.now()}`
    const nombreDeAntes = nombre[francesero]

    try {
      const alta = await createMenuCategory(n.venueId, { name: nombreNuevo, reportArea: 'Panadería' }).then(
        () => 'se creó',
        (error: unknown) => error,
      )
      const edicion = await updateMenuCategory(n.venueId, francesero, {
        name: 'Nombre que no debe guardarse',
        reportArea: 'Panadería',
      }).then(
        () => 'se guardó',
        (error: unknown) => error,
      )

      expect(alta).toMatchObject({ statusCode: 409, code: 'AREA_DE_REPORTES_OCUPADA' })
      expect(edicion).toMatchObject({ statusCode: 409, code: 'AREA_DE_REPORTES_OCUPADA' })
      // Antes el alta creaba la categoría y el área iba aparte: el error llegaba con la categoría ya creada (y repetir daba «Ya existe»).
      expect(await prisma.menuCategory.count({ where: { venueId: n.venueId, name: nombreNuevo } })).toBe(0)
      expect((await prisma.menuCategory.findUnique({ where: { id: francesero }, select: { name: true } }))?.name).toBe(nombreDeAntes)
    } finally {
      clearTimeout(seguro)
      soltar()
      await otroGuardado
      espera.mockRestore()
    }

    // Ya libre, el mismo alta pasa completa.
    const creada = await createMenuCategory(n.venueId, { name: nombreNuevo, reportArea: 'Panadería' })
    expect(creada.reportArea).toBe('Panadería')
  }, 40_000)
})

describe('las ventas sin categoría y una categoría real que se llama como su etiqueta (hz:5fad4f26:D1, auditorías r2 y r3)', () => {
  let n: NegocioDePrueba
  let nombreDeLaCategoria: string
  const centavos = (x: number) => Math.round(x * 100)

  beforeAll(async () => {
    n = await crearNegocio('rpt-area-sin-cat')
    nombreDeLaCategoria = (await prisma.menuCategory.findUnique({ where: { id: n.categoryId }, select: { name: true } }))!.name
    // El dueño tiene dos categorías que se llaman igual que la etiqueta de «sin categoría» (la del reporte y la del mix), con área.
    const sinCategorizar = await createMenuCategory(n.venueId, { name: 'Sin categorizar', reportArea: 'Panadería' })
    const sinCategoria = await createMenuCategory(n.venueId, { name: 'Sin categoría', reportArea: 'Cafetería' })
    await updateMenuCategory(n.venueId, n.categoryId, { reportArea: 'Panadería' })
    const producto = async (categoryId: string, name: string, price: number) =>
      (await prisma.product.create({ data: { venueId: n.venueId, categoryId, sku: `${name}-${Date.now()}`, name, price } as any })).id
    const concha = await producto(n.categoryId, 'Concha', 20)
    const dona = await producto(sinCategorizar.id, 'Dona', 30)
    const galleta = await producto(sinCategoria.id, 'Galleta', 15)
    const renglon = (over: Record<string, unknown>) => ({ quantity: 1, discountAmount: 0, taxAmount: 0, ...over })
    await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `SINCAT-${Date.now()}`,
        createdAt: DAY,
        subtotal: 115,
        taxAmount: 0,
        total: 115,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        items: {
          create: [
            renglon({ productId: concha, productName: 'Concha', categoryName: nombreDeLaCategoria, unitPrice: 20, total: 20 }),
            renglon({ productId: dona, productName: 'Dona', categoryName: 'Sin categorizar', unitPrice: 30, total: 30 }),
            renglon({ productId: galleta, productName: 'Galleta', categoryName: 'Sin categoría', unitPrice: 15, total: 15 }),
            // Lo que cobra «Otro importe» en el POS: un renglón sin producto y sin categoría.
            renglon({ productName: 'Otro importe', unitPrice: 50, total: 50 }),
          ] as any,
        },
      },
    })
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it('🔴 «Ventas por categoría»: la categoría «Sin categorizar» conserva su área y el «Otro importe» queda sin área, en renglones aparte', async () => {
    const reporte = await getSalesByItem(n.venueId, RANGO)

    expect(reporte.items.map(i => [i.productName, i.reportArea, centavos(i.grossSales)])).toEqual([
      // El «Otro importe»: de ninguna categoría, de ningún área. Como el dueño tiene una categoría que se llama «Sin categorizar»,
      // se enseña con otro nombre para que no salgan dos renglones iguales (auditoría r4).
      ['Ventas sin categoría', null, 5000],
      ['Sin categorizar', 'Panadería', 3000], // la categoría real del dueño, con SU área
      [nombreDeLaCategoria, 'Panadería', 2000],
      ['Sin categoría', 'Cafetería', 1500],
    ])
    expect(centavos(reporte.totals.grossSales)).toBe(11500)
    expect(reporte).not.toHaveProperty('reportAreasUnavailable')
  })

  it('quien no pide las áreas recibe el reporte de siempre: un solo renglón «Sin categorizar», sin campos nuevos', async () => {
    const reporte = await getSalesByItem(n.venueId, SIN_PEDIR_AREAS)

    expect(reporte.items.map(i => [i.productName, centavos(i.grossSales)])).toEqual([
      ['Sin categorizar', 8000],
      [nombreDeLaCategoria, 2000],
      ['Sin categoría', 1500],
    ])
    for (const item of reporte.items) expect(Object.keys(item)).not.toContain('reportArea')
  })

  it('🔴 MCP `category_mix`: el mix por el dato separa la categoría real «Sin categoría» de las ventas sin categoría', async () => {
    const filtros = { fromDate: FECHAS.startDate, toDate: FECHAS.endDate }

    const porDato = await getCategoryMixConDato(n.venueId, filtros)
    expect(porDato.map(c => [c.category, centavos(c.revenue), c.quantity])).toEqual([
      [null, 5000, 1], // el «Otro importe»
      ['Sin categorizar', 3000, 1],
      [nombreDeLaCategoria, 2000, 1],
      ['Sin categoría', 1500, 1], // la categoría real: su área es la suya, no la de las ventas sin categoría
    ])
    expect(centavos(porDato.reduce((s, c) => s + c.percentage, 0))).toBe(10000)

    // La gráfica `category-mix` no cambió: junta bajo «Sin categoría» lo que no tiene categoría y lo que se llama así.
    const grafica = (await getChartData(n.venueId, 'category-mix', filtros)) as Array<{ category: string; revenue: number }>
    expect(grafica.map(c => [c.category, centavos(c.revenue)])).toEqual([
      ['Sin categoría', 6500],
      ['Sin categorizar', 3000],
      [nombreDeLaCategoria, 2000],
    ])
  })
})

describe('el Total no depende de cómo se parten los renglones (hz:5fad4f26:D1, auditoría r4)', () => {
  let n: NegocioDePrueba

  beforeAll(async () => {
    n = await crearNegocio('rpt-area-total')
    // 100 g a $10.05/kg en la categoría «Sin categorizar» del dueño (con área) y $63.05 de «Otro importe» (sin categoría).
    const sinCategorizar = await createMenuCategory(n.venueId, { name: 'Sin categorizar', reportArea: 'Panadería' })
    const granel = await prisma.product.create({
      data: { venueId: n.venueId, categoryId: sinCategorizar.id, sku: `GRANEL-${Date.now()}`, name: 'Pan a granel', price: 10.05 } as any,
    })
    await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `TOTAL-${Date.now()}`,
        createdAt: DAY,
        subtotal: 64.06,
        taxAmount: 0,
        total: 64.06,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        items: {
          create: [
            {
              productId: granel.id,
              productName: 'Pan a granel',
              categoryName: 'Sin categorizar',
              quantity: 1,
              weightQuantity: 0.1,
              unitPrice: 10.05,
              discountAmount: 0,
              taxAmount: 0,
              total: 1.01,
            },
            { productName: 'Otro importe', quantity: 1, unitPrice: 63.05, discountAmount: 0, taxAmount: 0, total: 63.05 },
          ] as any,
        },
      },
    })
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it('🔴 con áreas son dos renglones (1.005 y 63.05) y el Total sigue siendo 64.055 ($64.06), no 64.05499999999999', async () => {
    const reporte = await getSalesByItem(n.venueId, RANGO)

    expect(reporte.items.map(i => [i.reportArea, i.grossSales])).toEqual([
      [null, 63.05],
      ['Panadería', 1.005],
    ])
    expect(reporte.totals.grossSales).toBe(64.055)
    expect(reporte.totals.netSales).toBe(64.055)
    // Y no hay dos renglones con el mismo nombre: las ventas sin categoría se enseñan aparte.
    expect(reporte.items.map(i => i.productName)).toEqual(['Ventas sin categoría', 'Sin categorizar'])
  })

  it('quien no pide las áreas ve lo de siempre: un renglón «Sin categorizar» de 64.055 y el mismo Total', async () => {
    const reporte = await getSalesByItem(n.venueId, SIN_PEDIR_AREAS)

    expect(reporte.items.map(i => [i.productName, i.grossSales])).toEqual([['Sin categorizar', 64.055]])
    expect(reporte.totals.grossSales).toBe(64.055)
  })
})

describe('las áreas que ofrece la ficha de una categoría (hz:5fad4f26:D1, auditoría r3)', () => {
  let n: NegocioDePrueba

  beforeAll(async () => {
    n = await crearNegocio('rpt-area-selector')
  })

  afterAll(async () => {
    await n?.limpiar()
  })

  it('🔴 trae también el área que sólo vive en una categoría eliminada: es la misma que reusa el guardado', async () => {
    await updateMenuCategory(n.venueId, n.categoryId, { reportArea: 'Cafetería' })
    // La única categoría de «Panadería» se elimina; se conserva (con su área) porque tiene un producto archivado.
    const roscas = await createMenuCategory(n.venueId, { name: `Roscas ${Date.now()}`, reportArea: 'Panadería' })
    await prisma.product.create({
      data: {
        venueId: n.venueId,
        categoryId: roscas.id,
        sku: `ROSCA-${Date.now()}`,
        name: 'Rosca',
        price: 90,
        deletedAt: new Date(),
      } as any,
    })
    await deleteMenuCategory(n.venueId, roscas.id)
    expect(
      (await prisma.menuCategory.findUnique({ where: { id: roscas.id }, select: { reportArea: true, deletedAt: true } }))!,
    ).toMatchObject({
      reportArea: 'Panadería',
      deletedAt: expect.any(Date),
    })

    // La lista de categorías (de donde antes salían las áreas del selector) ya no la trae…
    expect((await listMenuCategoriesForVenue(n.venueId)).map(c => c.reportArea)).not.toContain('Panadería')
    // …la ficha sí.
    expect((await getMenuCategoryById(n.venueId, n.categoryId)).reportAreas).toEqual(['Cafetería', 'Panadería'])
    // Y es la que el guardado reusa: escribirla distinto no crea otra.
    expect((await updateMenuCategory(n.venueId, n.otraCategoriaId, { reportArea: 'panaderia' })).reportArea).toBe('Panadería')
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

  it('🔴 si un guardado CON área falla, se deshace entero: ni los menús, ni el nombre, ni el área quedan a medias', async () => {
    const postres = await menu(n.venueId, 'Postres')
    const foto = async () => ({
      ficha: await prisma.menuCategory.findUnique({
        where: { id: n.categoryId },
        select: { name: true, reportArea: true, printStationId: true },
      }),
      menus: await asignaciones(n.categoryId),
    })
    const antes = await foto()
    expect(antes.menus.length).toBeGreaterThan(0)

    // Cambia el nombre, el área y los menús, y trae una estación de impresión que no existe: la base rechaza la ficha.
    await expect(
      updateMenuCategory(n.venueId, n.categoryId, {
        name: 'Nombre que no debe guardarse',
        reportArea: 'Repostería',
        avoqadoMenus: [{ value: postres.id, label: postres.name }],
        printStationId: 'cmf0000000000000000000000',
      }),
    ).rejects.toBeDefined()

    // Antes los menús se escribían por fuera, antes que la ficha: el guardado fallaba y la categoría ya había cambiado de menú.
    expect(await foto()).toEqual(antes)
  })
})
