/**
 * «Ventas por categoría» — el área de reportes de cada categoría (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * 🔴 Lo que este test protege:
 *  1. Un negocio SIN áreas recibe EXACTAMENTE la respuesta de siempre: los mismos renglones, las mismas llaves y los mismos
 *     totales, sin ningún campo nuevo.
 *  2. Con áreas, cada renglón trae `reportArea` y NINGÚN número se mueve (renglones, orden y totales iguales).
 *  3. Sólo aplica agrupando por categoría y sólo si se PIDE (lo hace «Ventas por categoría»): «Ventas por artículo» y `/mobile`
 *     no leen áreas ni reciben el campo.
 *  4. Con áreas se agrupa por el DATO de la categoría: las ventas sin categoría no reciben área y una categoría real llamada
 *     «Sin categorizar» conserva la suya. Sin áreas el SQL es el de siempre.
 *  5. Si la lectura de áreas falla, las ventas salen igual y la respuesta lo dice (`reportAreasUnavailable`).
 *  6. Con áreas el total se suma con precisión decimal (partir un renglón en dos no mueve el total) y, si salen juntas una
 *     categoría real «Sin categorizar» y las ventas sin categoría, éstas se enseñan «Ventas sin categoría». Sin áreas, ni el
 *     total ni el texto cambian.
 */
import { Prisma } from '@prisma/client'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'

const VENUE = 'venue-1'
const RANGE = { startDate: '2026-11-01T06:00:00.000Z', endDate: '2026-12-01T05:59:59.999Z' }
/** Lo que pide «Ventas por categoría» del DASHBOARD (`groupBy=category&includeReportAreas=true`). */
const POR_CATEGORIA = { ...RANGE, groupBy: 'category' as const, incluirAreaDeReportes: true }
const sqlDelReporte = () => (prismaMock.$queryRawUnsafe as jest.Mock).mock.calls[0][0] as string
/** El `GROUP BY` del reporte cuando NO hay áreas: el de siempre, con su etiqueta en el SQL. */
const GROUP_BY_DE_SIEMPRE = /GROUP BY COALESCE\(oi\."categoryName", mc\.name, 'Sin categorizar'\)\n/

/** Un renglón del query principal agrupado por categoría (así lo devuelve `buildGroupByClause('category')`). */
const categoriaRow = (nombre: string, over: Record<string, unknown> = {}) => ({
  productId: null,
  product_name: nombre,
  product_sku: null,
  category_name: nombre,
  channel: null,
  payment_method: null,
  source: null,
  terminal_id: null,
  product_group_id: null,
  product_group_name: null,
  items_sold: 4,
  units_sold: 6,
  gross_sales: 180,
  discounts: 10,
  ...over,
})

const FILAS = [
  categoriaRow('BEBIDAS CALIENTES', { items_sold: 20, units_sold: 25, gross_sales: 900, discounts: 0 }),
  categoriaRow('BIZCOCHERO', { items_sold: 10, units_sold: 30, gross_sales: 600, discounts: 50 }),
  categoriaRow('FRANCESERO', { items_sold: 5, units_sold: 12, gross_sales: 240, discounts: 0 }),
  categoriaRow('Sin categorizar', { items_sold: 1, units_sold: 1, gross_sales: 35, discounts: 0 }),
]

/** La respuesta de SIEMPRE para `FILAS` (la de antes de que existieran las áreas), escrita a mano. */
const RESPUESTA_DE_SIEMPRE = {
  dateRange: { startDate: new Date(RANGE.startDate), endDate: new Date(RANGE.endDate) },
  reportType: 'summary',
  items: [
    {
      productId: null,
      productName: 'BEBIDAS CALIENTES',
      productSku: null,
      categoryName: null,
      productGroupId: null,
      productGroupName: null,
      unit: 'c/u',
      itemsSold: 20,
      unitsSold: 25,
      grossSales: 900,
      discounts: 0,
      netSales: 900,
    },
    {
      productId: null,
      productName: 'BIZCOCHERO',
      productSku: null,
      categoryName: null,
      productGroupId: null,
      productGroupName: null,
      unit: 'c/u',
      itemsSold: 10,
      unitsSold: 30,
      grossSales: 600,
      discounts: 50,
      netSales: 550,
    },
    {
      productId: null,
      productName: 'FRANCESERO',
      productSku: null,
      categoryName: null,
      productGroupId: null,
      productGroupName: null,
      unit: 'c/u',
      itemsSold: 5,
      unitsSold: 12,
      grossSales: 240,
      discounts: 0,
      netSales: 240,
    },
    {
      productId: null,
      productName: 'Sin categorizar',
      productSku: null,
      categoryName: null,
      productGroupId: null,
      productGroupName: null,
      unit: 'c/u',
      itemsSold: 1,
      unitsSold: 1,
      grossSales: 35,
      discounts: 0,
      netSales: 35,
    },
  ],
  byPeriod: undefined,
  totals: { itemsSold: 36, unitsSold: 68, grossSales: 1775, discounts: 50, netSales: 1725 },
}

/** Las categorías del negocio, con y sin área. El nombre es el EXACTO con que salen en el reporte. */
const CATEGORIAS_DEL_NEGOCIO = [
  { name: 'BIZCOCHERO', reportArea: 'Panadería', deletedAt: null },
  { name: 'FRANCESERO', reportArea: 'Panadería', deletedAt: null },
  { name: 'BEBIDAS CALIENTES', reportArea: 'Cafetería', deletedAt: null },
  { name: 'SOUVENIRS', reportArea: null, deletedAt: null },
]

beforeEach(() => {
  prismaMock.$queryRawUnsafe = jest.fn().mockResolvedValue(FILAS)
  prismaMock.menuCategory.findMany.mockReset().mockResolvedValue([])
})

describe('sin ninguna área en el negocio', () => {
  it('la respuesta es EXACTAMENTE la de siempre, llave por llave', async () => {
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(report).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    // …y lo que viaja por la red (el JSON) es idéntico, byte por byte.
    expect(JSON.stringify(report)).toBe(JSON.stringify(RESPUESTA_DE_SIEMPRE))
    for (const item of report.items) expect(Object.keys(item)).not.toContain('reportArea')
  })

  it('no agrega consultas SQL: sólo la lectura acotada de categorías con área', async () => {
    await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({ venueId: VENUE })
  })

  it('con categorías pero ninguna con área (todas en null) también es la respuesta de siempre', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValue(CATEGORIAS_DEL_NEGOCIO.map(c => ({ ...c, reportArea: null })))

    expect(await getSalesByItem(VENUE, POR_CATEGORIA)).toStrictEqual(RESPUESTA_DE_SIEMPRE)
  })

  it('el SQL es el de siempre, letra por letra: un negocio sin áreas no agrupa por el dato', async () => {
    await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(sqlDelReporte()).toMatch(GROUP_BY_DE_SIEMPRE)
    expect(sqlDelReporte()).not.toMatch(/reportArea/)
  })
})

describe('con áreas', () => {
  beforeEach(() => prismaMock.menuCategory.findMany.mockResolvedValue(CATEGORIAS_DEL_NEGOCIO))

  it('cada renglón trae el área de su categoría (null = sin área), ligada por su nombre exacto', async () => {
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(report.items.map(i => [i.productName, i.reportArea])).toEqual([
      ['BEBIDAS CALIENTES', 'Cafetería'],
      ['BIZCOCHERO', 'Panadería'],
      ['FRANCESERO', 'Panadería'],
      ['Sin categorizar', null],
    ])
  })

  it('🔴 el nombre se liga EXACTO: con otras mayúsculas o acentos es otro renglón y no hereda el área', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValue([
      { name: 'Bizcochero', reportArea: 'Panadería', deletedAt: null },
      { name: 'Francesero', reportArea: 'Panadería', deletedAt: null },
      { name: 'BEBIDAS CALIENTES', reportArea: 'Cafetería', deletedAt: null },
    ])
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(report.items.map(i => [i.productName, i.reportArea])).toEqual([
      ['BEBIDAS CALIENTES', 'Cafetería'],
      ['BIZCOCHERO', null],
      ['FRANCESERO', null],
      ['Sin categorizar', null],
    ])
  })

  it('🔴 una categoría vigente SIN área le gana a una eliminada del mismo nombre que sí tenía', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValue([
      { name: 'BIZCOCHERO', reportArea: 'Panadería', deletedAt: new Date('2026-11-19') },
      { name: 'BIZCOCHERO', reportArea: null, deletedAt: null },
      { name: 'FRANCESERO', reportArea: 'Panadería', deletedAt: null },
    ])
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(Object.fromEntries(report.items.map(i => [i.productName, i.reportArea]))).toMatchObject({
      BIZCOCHERO: null,
      FRANCESERO: 'Panadería',
    })
  })

  it('🔴 las ventas SIN categoría no reciben área, y una categoría real llamada «Sin categorizar» conserva la suya (auditoría r3)', async () => {
    // Con áreas el SQL agrupa por el DATO: la categoría real llega con su nombre y lo que no es de ninguna (un «Otro importe» del
    // POS), en `null`. Sólo el renglón de la categoría lleva su área, y el otro se enseña «Ventas sin categoría» (auditoría r4:
    // antes salían dos renglones «Sin categorizar»).
    prismaMock.menuCategory.findMany.mockResolvedValue([
      ...CATEGORIAS_DEL_NEGOCIO,
      { name: 'Sin categorizar', reportArea: 'Panadería', deletedAt: null },
    ])
    prismaMock.$queryRawUnsafe = jest
      .fn()
      .mockResolvedValue([
        categoriaRow('BIZCOCHERO', { gross_sales: 600 }),
        categoriaRow('Sin categorizar', { gross_sales: 90 }),
        { ...categoriaRow('x', { gross_sales: 35 }), product_name: null, category_name: null },
      ])
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(report.items.map(i => [i.productName, i.grossSales, i.reportArea])).toEqual([
      ['BIZCOCHERO', 600, 'Panadería'],
      ['Sin categorizar', 90, 'Panadería'],
      ['Ventas sin categoría', 35, null],
    ])
    expect(report.totals.grossSales).toBe(725)
  })

  it('sin esa colisión el texto es el de siempre: las ventas sin categoría se enseñan «Sin categorizar»', async () => {
    prismaMock.$queryRawUnsafe = jest
      .fn()
      .mockResolvedValue([
        categoriaRow('BIZCOCHERO', { gross_sales: 600 }),
        { ...categoriaRow('x', { gross_sales: 35 }), product_name: null, category_name: null },
      ])
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(report.items.map(i => [i.productName, i.reportArea])).toEqual([
      ['BIZCOCHERO', 'Panadería'],
      ['Sin categorizar', null],
    ])
  })

  describe('🔴 el total con áreas se suma con precisión decimal (auditoría r4)', () => {
    // 100 g a $10.05/kg en la categoría real «Sin categorizar» (con área) y $63.05 de «Otro importe». Sin áreas el SQL los suma en
    // UN renglón: 64.055, que se ve $64.06. Con áreas son dos renglones, y sumarlos como flotantes daba 64.05499999999999 ($64.05).
    const partidos = [
      {
        ...categoriaRow('x', { items_sold: 1, units_sold: 1, discounts: new Prisma.Decimal('0.1') }),
        product_name: null,
        category_name: null,
      },
      categoriaRow('Sin categorizar', { items_sold: 1, units_sold: 1, discounts: new Prisma.Decimal('0.2') }),
    ]
    const conImportes = (otroImporte: unknown, porPeso: unknown) => [
      { ...partidos[0], gross_sales: otroImporte },
      { ...partidos[1], gross_sales: porPeso },
    ]
    beforeEach(() => {
      prismaMock.menuCategory.findMany.mockResolvedValue([{ name: 'Sin categorizar', reportArea: 'Panadería', deletedAt: null }])
    })

    it.each([
      ['como los devuelve la base (Decimal)', conImportes(new Prisma.Decimal('63.05'), new Prisma.Decimal('1.005'))],
      ['como números', conImportes(63.05, 1.005)],
    ])('el caso exacto, %s: el Total es 64.055 ($64.06), el mismo que cuando era un solo renglón', async (_como, filas) => {
      expect(63.05 + 1.005).not.toBe(64.055) // lo que daba la suma de antes
      prismaMock.$queryRawUnsafe = jest.fn().mockResolvedValue(filas)

      const report = await getSalesByItem(VENUE, POR_CATEGORIA)

      // Los dos renglones, cada uno con lo suyo…
      expect(report.items.map(i => [i.grossSales, i.reportArea])).toEqual([
        [63.05, null],
        [1.005, 'Panadería'],
      ])
      // …y el Total, exacto.
      expect(report.totals.grossSales).toBe(64.055)
      // Descuentos (0.1 + 0.2) y neto, igual: sin el centésimo de más del flotante.
      expect(report.totals.discounts).toBe(0.3)
      expect(report.totals.netSales).toBe(63.755)
      expect(report.totals).toMatchObject({ itemsSold: 2, unitsSold: 2 })
    })

    it('un negocio SIN áreas también suma en decimal: el total es el mismo en todas las vistas (Codex D18 #2)', async () => {
      prismaMock.menuCategory.findMany.mockResolvedValue([])
      prismaMock.$queryRawUnsafe = jest.fn().mockResolvedValue(conImportes(0.1, 0.2))

      for (const filtros of [POR_CATEGORIA, { ...RANGE, groupBy: 'category' as const }]) {
        const report = await getSalesByItem(VENUE, filtros)
        // Antes 0.30000000000000004 (suma de flotantes) sólo aquí: el mismo periodo daba otro total al cambiar «Mostrar por».
        expect(report.totals.grossSales).toBe(0.3)
        expect(report.totals.discounts).toBe(0.3)
      }
    })
  })

  it('🔴 con áreas el SQL agrupa por el DATO de la categoría (con su null), sin la etiqueta; el área no entra al SQL', async () => {
    await getSalesByItem(VENUE, POR_CATEGORIA)

    expect(sqlDelReporte()).toMatch(/GROUP BY COALESCE\(oi\."categoryName", mc\.name\)\n/)
    expect(sqlDelReporte()).not.toContain("'Sin categorizar'")
    expect(sqlDelReporte()).not.toMatch(/reportArea/)
  })

  it('NINGÚN número se mueve: quitando el área, la respuesta es la de siempre', async () => {
    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    const sinArea = { ...report, items: report.items.map(({ reportArea: _area, ...resto }) => resto) }
    expect(sinArea).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    expect(report.totals).toStrictEqual(RESPUESTA_DE_SIEMPRE.totals)
  })

  it.each(['none', 'channel', 'paymentMethod', 'device', 'source'] as const)(
    'agrupando por «%s» no se leen áreas ni se agrega el campo',
    async groupBy => {
      const report = await getSalesByItem(VENUE, { ...RANGE, groupBy, incluirDentroDePaquete: false, incluirAreaDeReportes: true })

      expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
      for (const item of report.items) expect(Object.keys(item)).not.toContain('reportArea')
    },
  )

  it('🔴 si la lectura de áreas falla, el reporte NO truena: las ventas de siempre, y la respuesta DICE que faltan las áreas', async () => {
    prismaMock.menuCategory.findMany.mockRejectedValue(new Error('la base no contestó'))

    const report = await getSalesByItem(VENUE, POR_CATEGORIA)

    // Lo de siempre más el aviso, para que la pantalla no enseñe la tabla sin agrupar como si el negocio no tuviera áreas.
    expect(report).toStrictEqual({ ...RESPUESTA_DE_SIEMPRE, reportAreasUnavailable: true })
    expect(sqlDelReporte()).toMatch(GROUP_BY_DE_SIEMPRE)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('el reporte sale sin áreas'),
      expect.objectContaining({ venueId: VENUE, donde: 'ventas por categoría' }),
    )
  })

  it('🔴 sin pedirlas (por omisión: «Ventas por artículo → Categoría» y /mobile) no se leen áreas y la respuesta es la de siempre', async () => {
    for (const filtros of [
      { ...RANGE, groupBy: 'category' as const },
      { ...RANGE, groupBy: 'category' as const, incluirAreaDeReportes: false },
    ]) {
      expect(await getSalesByItem(VENUE, filtros)).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    }

    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(sqlDelReporte()).toMatch(GROUP_BY_DE_SIEMPRE)
  })
})
