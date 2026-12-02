/**
 * «Ventas por categoría» — el área de reportes de cada categoría (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * 🔴 Lo que este test protege:
 *  1. Un negocio SIN áreas recibe EXACTAMENTE la respuesta de siempre: los mismos renglones, las mismas llaves y los mismos
 *     totales, sin ningún campo nuevo.
 *  2. Con áreas, cada renglón trae `reportArea` y NINGÚN número se mueve (renglones, orden y totales iguales).
 *  3. Sólo aplica agrupando por categoría, y `/mobile` lo apaga: las apps de hoy no reciben el campo.
 */
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'

const VENUE = 'venue-1'
const RANGE = { startDate: '2026-11-01T06:00:00.000Z', endDate: '2026-12-01T05:59:59.999Z' }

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
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(report).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    // …y lo que viaja por la red (el JSON) es idéntico, byte por byte.
    expect(JSON.stringify(report)).toBe(JSON.stringify(RESPUESTA_DE_SIEMPRE))
    for (const item of report.items) expect(Object.keys(item)).not.toContain('reportArea')
  })

  it('no agrega consultas SQL: sólo la lectura acotada de categorías con área', async () => {
    await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({ venueId: VENUE })
  })

  it('con categorías pero ninguna con área (todas en null) también es la respuesta de siempre', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValue(CATEGORIAS_DEL_NEGOCIO.map(c => ({ ...c, reportArea: null })))

    expect(await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })).toStrictEqual(RESPUESTA_DE_SIEMPRE)
  })
})

describe('con áreas', () => {
  beforeEach(() => prismaMock.menuCategory.findMany.mockResolvedValue(CATEGORIAS_DEL_NEGOCIO))

  it('cada renglón trae el área de su categoría (null = sin área), ligada por su nombre exacto', async () => {
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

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
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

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
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(Object.fromEntries(report.items.map(i => [i.productName, i.reportArea]))).toMatchObject({
      BIZCOCHERO: null,
      FRANCESERO: 'Panadería',
    })
  })

  it('🔴 «Sin categorizar» nunca recibe área, aunque exista una categoría con ese nombre exacto y con área', async () => {
    // Ese renglón junta lo que no es de ninguna categoría (un «Otro importe» del POS): no se le puede atribuir un área.
    prismaMock.menuCategory.findMany.mockResolvedValue([
      ...CATEGORIAS_DEL_NEGOCIO,
      { name: 'Sin categorizar', reportArea: 'Panadería', deletedAt: null },
    ])
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(report.items.map(i => [i.productName, i.reportArea])).toEqual([
      ['BEBIDAS CALIENTES', 'Cafetería'],
      ['BIZCOCHERO', 'Panadería'],
      ['FRANCESERO', 'Panadería'],
      ['Sin categorizar', null],
    ])
  })

  it('NINGÚN número se mueve: quitando el área, la respuesta es la de siempre', async () => {
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    const sinArea = { ...report, items: report.items.map(({ reportArea: _area, ...resto }) => resto) }
    expect(sinArea).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    expect(report.totals).toStrictEqual(RESPUESTA_DE_SIEMPRE.totals)
  })

  it('el SQL del reporte no cambia: no agrupa ni separa renglones por área', async () => {
    await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    const sql = (prismaMock.$queryRawUnsafe as jest.Mock).mock.calls[0][0] as string
    expect(sql).not.toMatch(/reportArea/)
    expect(sql).toMatch(/GROUP BY COALESCE\(oi\."categoryName", mc\.name, 'Sin categorizar'\)/)
  })

  it.each(['none', 'channel', 'paymentMethod', 'device', 'source'] as const)(
    'agrupando por «%s» no se leen áreas ni se agrega el campo',
    async groupBy => {
      const report = await getSalesByItem(VENUE, { ...RANGE, groupBy, incluirDentroDePaquete: false })

      expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
      for (const item of report.items) expect(Object.keys(item)).not.toContain('reportArea')
    },
  )

  it('🔴 si la lectura de áreas falla, el reporte NO truena: sale como siempre, sin áreas, y queda el aviso en el log', async () => {
    prismaMock.menuCategory.findMany.mockRejectedValue(new Error('la base no contestó'))

    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(report).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('el reporte sale sin áreas'),
      expect.objectContaining({ venueId: VENUE, donde: 'ventas por categoría' }),
    )
  })

  it('con `incluirAreaDeReportes: false` (lo que pide /mobile) la respuesta es la de siempre y no se leen áreas', async () => {
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category', incluirAreaDeReportes: false })

    expect(report).toStrictEqual(RESPUESTA_DE_SIEMPRE)
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })
})
