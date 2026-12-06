/**
 * «Ventas por artículo → Mostrar por: Marca» (hz:5fad4f26:D18) contra Postgres REAL: un mock de `$queryRaw` devolvería lo que se
 * le diga y no probaría que el GROUP BY por la marca del producto no pierde ni duplica un centavo, ni que el alta y la edición
 * guardan la marca con la forma que ya usa el negocio.
 *
 * TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/salesByItem.marca.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { createProduct, updateProduct } from '@/services/dashboard/product.dashboard.service'
import { marcasDelNegocio } from '@/services/menus/marcaDelProducto'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

// 18:00 UTC = 12:00 en Ciudad de México: el mismo día local con TZ=UTC (producción) o TZ=America/Mexico_City.
const DAY = new Date('2025-03-11T18:00:00.000Z')
const FROM_ISO = '2025-03-09T00:00:00.000Z'
const TO_ISO = '2025-03-12T23:59:59.999Z'
const cents = (n: number): number => Math.round(n * 100)

describe('ventas por marca (Postgres real)', () => {
  let n: NegocioDePrueba
  let papas: string
  let chetos: string
  let refresco: string
  let pan: string

  beforeAll(async () => {
    n = await crearNegocio('rpt-marca')
    const alta = (name: string, sku: string, price: number, brand?: string) =>
      createProduct(
        n.venueId,
        { name, sku: `${sku}-${Date.now()}`, price, type: 'REGULAR' as any, categoryId: n.categoryId, brand },
        n.actor,
      )
    papas = (await alta('Papas 45 g', 'PAP', 20, '  Sabritas ')).id
    // Otra forma de la misma marca: el alta reusa la que ya existe («Sabritas»).
    chetos = (await alta('Chetos 50 g', 'CHE', 18, 'SABRITAS')).id
    refresco = (await alta('Refresco 600 ml', 'REF', 22, 'Coca-Cola')).id
    pan = (await alta('Pan dulce', 'PAN', 12.5)).id

    const line = (productId: string | null, productName: string, quantity: number, unitPrice: number, discountAmount: number) => ({
      productId,
      productName,
      quantity,
      unitPrice,
      discountAmount,
      taxAmount: 0,
      total: Math.round((unitPrice * quantity - discountAmount) * 100) / 100,
    })
    const order = (num: string, items: ReturnType<typeof line>[]) => {
      const total = items.reduce((s, i) => s + i.total, 0)
      return prisma.order.create({
        data: {
          venueId: n.venueId,
          orderNumber: `MAR-${num}-${Date.now()}`,
          createdAt: DAY,
          subtotal: total,
          taxAmount: 0,
          total,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          items: { create: items },
        },
      })
    }
    await order('1', [
      line(papas, 'Papas 45 g', 3, 20, 1.5),
      line(chetos, 'Chetos 50 g', 2, 18, 0),
      line(refresco, 'Refresco 600 ml', 1, 22, 0),
    ])
    // Un renglón sin producto (un POS externo) y un producto sin marca: los dos van a «Sin marca».
    await order('2', [line(pan, 'Pan dulce', 4, 12.5, 0.01), line(null, 'Otro importe', 1, 35, 0)])
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it('el alta guarda la marca limpia y con la forma que ya usa el negocio', async () => {
    const filas = await prisma.product.findMany({
      where: { id: { in: [papas, chetos, refresco, pan] } },
      select: { id: true, brand: true },
    })
    expect(Object.fromEntries(filas.map(f => [f.id, f.brand]))).toEqual({
      [papas]: 'Sabritas',
      [chetos]: 'Sabritas',
      [refresco]: 'Coca-Cola',
      [pan]: null,
    })
    expect(await marcasDelNegocio(n.venueId)).toEqual([
      { name: 'Coca-Cola', products: 1 },
      { name: 'Sabritas', products: 2 },
    ])
  })

  it('🔴 un renglón por marca y «Sin marca»; el total cuadra al centavo con «Ninguno» y con «Categoría»', async () => {
    const r = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'brand' })
    // Sabritas: 3 × 20 − 1.50 + 2 × 18 = 94.50 · Coca-Cola: 22 · Sin marca: 4 × 12.50 − 0.01 + 35 = 84.99
    expect(r.items.map(i => [i.productName, i.itemsSold, i.unitsSold, cents(i.grossSales), cents(i.discounts), cents(i.netSales)])).toEqual(
      [
        ['Sabritas', 2, 5, 9600, 150, 9450],
        ['Sin marca', 2, 5, 8500, 1, 8499],
        ['Coca-Cola', 1, 1, 2200, 0, 2200],
      ],
    )
    const ninguno = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO })
    const categoria = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'category' })
    for (const otro of [ninguno, categoria]) {
      expect([cents(r.totals.grossSales), cents(r.totals.discounts), cents(r.totals.netSales)]).toEqual([
        cents(otro.totals.grossSales),
        cents(otro.totals.discounts),
        cents(otro.totals.netSales),
      ])
      expect([r.totals.itemsSold, r.totals.unitsSold]).toEqual([otro.totals.itemsSold, otro.totals.unitsSold])
    }
  })

  it('cambiar la marca de un producto mueve también sus ventas de antes (es la de hoy) y queda en la bitácora', async () => {
    await updateProduct(n.venueId, chetos, { brand: 'Chetos' }, n.actor)
    const r = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'brand' })
    expect(r.items.map(i => [i.productName, cents(i.netSales)])).toEqual([
      ['Sin marca', 8499],
      ['Sabritas', 5850],
      ['Chetos', 3600],
      ['Coca-Cola', 2200],
    ])
    // La bitácora se escribe sin esperar (logAction): se busca su renglón cuando llegue.
    let log: { data: unknown } | null = null
    for (let i = 0; i < 50 && !log; i++) {
      log = await prisma.activityLog.findFirst({
        where: { venueId: n.venueId, action: 'PRODUCT_UPDATED', entityId: chetos },
        select: { data: true },
      })
      if (!log) await new Promise(res => setTimeout(res, 50))
    }
    expect(log?.data).toMatchObject({ brand: { from: 'Sabritas', to: 'Chetos' } })
    await updateProduct(n.venueId, chetos, { brand: 'sabritas' }, n.actor)
    expect((await prisma.product.findUnique({ where: { id: chetos }, select: { brand: true } }))?.brand).toBe('Sabritas')
  })
})
