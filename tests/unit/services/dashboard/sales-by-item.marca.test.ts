/**
 * «Ventas por artículo → Mostrar por: Marca» (hz:5fad4f26:D18).
 *
 * 🔴 Lo que este test protege:
 *  1. Con `groupBy = 'brand'` sale un renglón por marca y uno «Sin marca» (productos sin marca y renglones sin producto).
 *  2. Las formas de una misma marca («Coca-Cola», «coca-cola», «COCA-COLA ») cuentan juntas: se compara sin mayúsculas, sin acentos y
 *     sin espacios de sobra, y el renglón se enseña con la forma que más artículos vendió.
 *  3. Ningún número se pierde: el total es el de todas las filas del SQL, sumado con precisión decimal.
 *  4. Los demás agrupados no cambian: «Ninguno» y «Categoría» mandan el SQL de siempre y no leen la marca.
 */
import { Prisma } from '@prisma/client'
import { getSalesByItem, juntarPorMarca } from '@/services/dashboard/sales-by-item.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'

const VENUE = 'venue-1'
const RANGE = { startDate: '2026-11-01T06:00:00.000Z', endDate: '2026-12-01T05:59:59.999Z' }
const POR_MARCA = { ...RANGE, groupBy: 'brand' as const }
const sqlDelReporte = () => (prismaMock.$queryRawUnsafe as jest.Mock).mock.calls[0][0] as string

/** Un renglón del query principal agrupado por marca (así lo devuelve `buildGroupByClause('brand')`). */
const marcaRow = (marca: string | null, over: Record<string, unknown> = {}) => ({
  productId: null,
  product_name: marca,
  product_sku: null,
  category_name: null,
  channel: null,
  payment_method: null,
  source: null,
  terminal_id: null,
  product_group_id: null,
  product_group_name: null,
  items_sold: 4,
  units_sold: 6,
  gross_sales: 100,
  discounts: 0,
  ...over,
})

beforeEach(() => {
  prismaMock.$queryRawUnsafe = jest.fn()
})

describe('groupBy = brand', () => {
  it('agrupa por la marca del producto en el SQL (la de hoy), sin leer otra tabla', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([])
    await getSalesByItem(VENUE, POR_MARCA)

    expect(sqlDelReporte()).toMatch(/pb\.brand as product_name/)
    expect(sqlDelReporte()).toMatch(/GROUP BY pb\.brand\n/)
    expect(prismaMock.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  })

  it('🔴 la marca sólo se lee de un producto DEL MISMO negocio: el JOIN va por id y por sucursal (Codex D18 #1)', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([])
    await getSalesByItem(VENUE, POR_MARCA)

    expect(sqlDelReporte()).toMatch(/LEFT JOIN "Product" pb ON pb\.id = oi\."productId" AND pb\."venueId" = o\."venueId"/)
  })

  it('un renglón por marca, «Sin marca» para lo que no tiene, y los totales de siempre', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      marcaRow('Sabritas', { items_sold: 30, units_sold: 40, gross_sales: 800, discounts: 20 }),
      marcaRow('Peñafiel', { items_sold: 10, units_sold: 12, gross_sales: 300, discounts: 0 }),
      marcaRow(null, { items_sold: 5, units_sold: 5, gross_sales: 150, discounts: 10 }),
    ])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items.map(i => [i.productName, i.itemsSold, i.unitsSold, i.grossSales, i.discounts, i.netSales])).toEqual([
      ['Sabritas', 30, 40, 800, 20, 780],
      ['Peñafiel', 10, 12, 300, 0, 300],
      ['Sin marca', 5, 5, 150, 10, 140],
    ])
    for (const item of report.items) {
      expect(item.productId).toBeNull()
      expect(item.productSku).toBeNull()
      expect(item.categoryName).toBeNull()
    }
    expect(report.totals).toEqual({ itemsSold: 45, unitsSold: 57, grossSales: 1250, discounts: 30, netSales: 1220 })
  })

  it('🔴 «coca-cola», «Coca-Cola» y «COCA-COLA » cuentan como UNA marca, con la forma que más vendió', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      marcaRow('Coca-Cola', { items_sold: 20, units_sold: 20, gross_sales: 400 }),
      marcaRow('coca-cola', { items_sold: 3, units_sold: 3, gross_sales: 60 }),
      marcaRow('COCA-COLA ', { items_sold: 1, units_sold: 2, gross_sales: 40, discounts: 5 }),
      marcaRow('Pepsi', { items_sold: 9, units_sold: 9, gross_sales: 450 }),
    ])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items.map(i => [i.productName, i.itemsSold, i.unitsSold, i.grossSales, i.discounts])).toEqual([
      ['Coca-Cola', 24, 25, 500, 5],
      ['Pepsi', 9, 9, 450, 0],
    ])
    expect(report.totals.grossSales).toBe(950)
  })

  it('también sin acentos ni espacios de sobra: «Penafiel» y «Peñafiel» son la misma', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      marcaRow('Peñafiel', { items_sold: 2, gross_sales: 50 }),
      marcaRow('Penafiel', { items_sold: 5, gross_sales: 70 }),
      marcaRow('Agua  Ciel', { items_sold: 1, gross_sales: 10 }),
      marcaRow('agua ciel', { items_sold: 1, gross_sales: 10 }),
    ])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items.map(i => [i.productName, i.grossSales])).toEqual([
      ['Penafiel', 120],
      // Empate de artículos: gana la primera en orden alfabético (ya limpia).
      ['Agua Ciel', 20],
    ])
  })

  it('🔴 los productos sin marca salen en UN renglón marcado `noBrand`; una marca real llamada «Sin marca» va aparte (Codex D18 #9)', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      marcaRow('sin marca', { gross_sales: 30 }),
      marcaRow(null, { gross_sales: 70 }),
      marcaRow('   ', { gross_sales: 5 }),
    ])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items.map(i => [i.productName, i.grossSales, i.itemsSold, i.noBrand ?? false])).toEqual([
      ['Sin marca', 75, 8, true],
      ['sin marca', 30, 4, false],
    ])
  })

  it('🔴 el dinero se suma con precisión decimal: juntar dos formas no mueve el total ni el renglón', async () => {
    // 1.005 + 63.05: como flotantes da 64.05499999999999 ($64.05); el SQL en un renglón daba 64.055 ($64.06).
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      marcaRow('Bimbo', { items_sold: 1, gross_sales: new Prisma.Decimal('1.005'), discounts: new Prisma.Decimal('0') }),
      marcaRow('BIMBO', { items_sold: 2, gross_sales: new Prisma.Decimal('63.05'), discounts: new Prisma.Decimal('0') }),
    ])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items).toHaveLength(1)
    expect(report.items[0].productName).toBe('BIMBO')
    expect(report.items[0].grossSales).toBe(64.055)
    expect(report.totals.grossSales).toBe(64.055)
    expect(report.totals.netSales).toBe(64.055)
  })

  it('sin ventas: sin renglones y totales en cero', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([])
    const report = await getSalesByItem(VENUE, POR_MARCA)

    expect(report.items).toEqual([])
    expect(report.totals).toEqual({ itemsSold: 0, unitsSold: 0, grossSales: 0, discounts: 0, netSales: 0 })
  })

  it('juntarPorMarca ordena por venta bruta (mayor primero) y al empate por nombre', () => {
    const filas = juntarPorMarca([
      marcaRow('Zeta', { gross_sales: 10 }),
      marcaRow('Alfa', { gross_sales: 10 }),
      marcaRow('Beta', { gross_sales: 90 }),
    ])
    expect(filas.map(f => f.product_name)).toEqual(['Beta', 'Alfa', 'Zeta'])
  })
})

describe('🔴 los totales de dinero salen de la MISMA suma decimal en todas las vistas (Codex D18 #2)', () => {
  // $63.05 y 100 g a $10.05/kg (= 1.005): como flotantes 64.05499999999999 ($64.05); en decimal 64.055 ($64.06).
  const filas = (agrupado: 'none' | 'brand' | 'channel') => [
    {
      ...marcaRow(agrupado === 'brand' ? 'Lala' : 'Leche'),
      items_sold: 1,
      gross_sales: new Prisma.Decimal('63.05'),
      discounts: new Prisma.Decimal('0'),
    },
    {
      ...marcaRow(agrupado === 'brand' ? null : 'Queso'),
      items_sold: 1,
      gross_sales: new Prisma.Decimal('1.005'),
      discounts: new Prisma.Decimal('0'),
    },
  ]
  it.each(['none', 'brand', 'channel'] as const)('«%s» da 64.055', async agrupado => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue(filas(agrupado))
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: agrupado, incluirDentroDePaquete: false })

    expect(report.totals.grossSales).toBe(64.055)
    expect(report.totals.netSales).toBe(64.055)
    expect(report.totals.discounts).toBe(0)
  })
})

describe('regresión: los demás agrupados no leen la marca', () => {
  it('«Ninguno» manda el SQL de siempre (agrupa por producto) y no lee p.brand', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([])
    await getSalesByItem(VENUE, { ...RANGE, groupBy: 'none' })

    expect(sqlDelReporte()).not.toMatch(/brand/)
    expect(sqlDelReporte()).toMatch(/GROUP BY oi\."productId", oi\."productName"/)
  })

  it('«Categoría» tampoco, y su renglón «Sin categorizar» sigue igual', async () => {
    ;(prismaMock.$queryRawUnsafe as jest.Mock).mockResolvedValue([
      { ...marcaRow('Sin categorizar'), category_name: 'Sin categorizar', gross_sales: 35 },
    ])
    const report = await getSalesByItem(VENUE, { ...RANGE, groupBy: 'category' })

    expect(sqlDelReporte()).not.toMatch(/brand/)
    expect(report.items.map(i => i.productName)).toEqual(['Sin categorizar'])
    expect(report.totals.grossSales).toBe(35)
  })
})
