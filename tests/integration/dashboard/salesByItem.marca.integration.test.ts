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
import { marcasDelNegocio, resolverMarca } from '@/services/menus/marcaDelProducto'
import { logAction } from '@/services/dashboard/activity-log.service'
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
    // En la integración la bitácora es un simulacro (tests/__helpers__/integration-setup.ts): se revisa lo que le llegó.
    const llamada = (logAction as jest.Mock).mock.calls.map(([a]) => a).find(a => a.action === 'PRODUCT_UPDATED' && a.entityId === chetos)
    expect(llamada?.data).toMatchObject({ brand: { from: 'Sabritas', to: 'Chetos' } })
    await updateProduct(n.venueId, chetos, { brand: 'sabritas' }, n.actor)
    expect((await prisma.product.findUnique({ where: { id: chetos }, select: { brand: true } }))?.brand).toBe('Sabritas')
  })
})

/** Una orden pagada del negocio, con sus renglones tal cual (para casos que el alta normal no arma: peso, producto ajeno). */
const ordenCon = (venueId: string, num: string, items: Array<Record<string, unknown>>) => {
  const total = items.reduce((s, i) => s + Number(i.total), 0)
  return prisma.order.create({
    data: {
      venueId,
      orderNumber: `MAR-${num}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: DAY,
      subtotal: total,
      taxAmount: 0,
      total,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      items: { create: items as any },
    },
  })
}

const borrarVentas = async (venueId: string) => {
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
}

describe('🔴 Codex D18: sucursales, peso y sugerencias (Postgres real)', () => {
  let a: NegocioDePrueba
  let b: NegocioDePrueba

  beforeAll(async () => {
    a = await crearNegocio('rpt-marca-a')
    b = await crearNegocio('rpt-marca-b')
  })

  afterAll(async () => {
    for (const n of [a, b]) {
      if (!n?.venueId) continue
      await borrarVentas(n.venueId)
      await n.limpiar()
    }
  })

  it('#1 un renglón ligado a un producto de OTRA sucursal no enseña la marca de esa sucursal: queda en «Sin marca»', async () => {
    const ajeno = await createProduct(
      b.venueId,
      { name: 'Galletas', sku: `GAL-${Date.now()}`, price: 15, type: 'REGULAR' as any, categoryId: b.categoryId, brand: 'Marca Ajena' },
      b.actor,
    )
    await ordenCon(a.venueId, 'AJ', [
      { productId: ajeno.id, productName: 'Galletas', quantity: 2, unitPrice: 15, discountAmount: 0, taxAmount: 0, total: 30 },
    ])

    const r = await getSalesByItem(a.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'brand' })
    expect(r.items.map(i => [i.productName, i.noBrand ?? false, cents(i.grossSales)])).toEqual([['Sin marca', true, 3000]])
    await borrarVentas(a.venueId)
  })

  it('#2 $63.05 y 100 g a $10.05/kg: el total es el MISMO (64.055 → $64.06) en «Ninguno», «Marca» y «Categoría»', async () => {
    const alta = (name: string, price: number, brand?: string) =>
      createProduct(
        a.venueId,
        { name, sku: `${name}-${Date.now()}`, price, type: 'REGULAR' as any, categoryId: a.categoryId, brand },
        a.actor,
      )
    const leche = await alta('Leche', 63.05, 'Lala')
    const queso = await alta('Queso a granel', 10.05)
    await ordenCon(a.venueId, 'PESO', [
      { productId: leche.id, productName: 'Leche', quantity: 1, unitPrice: 63.05, discountAmount: 0, taxAmount: 0, total: 63.05 },
      {
        productId: queso.id,
        productName: 'Queso a granel',
        quantity: 1,
        weightQuantity: 0.1,
        unitPrice: 10.05,
        discountAmount: 0,
        taxAmount: 0,
        total: 1.01,
      },
    ])

    const vistas = await Promise.all(
      (['none', 'brand', 'category'] as const).map(groupBy => getSalesByItem(a.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy })),
    )
    for (const v of vistas) {
      expect(v.totals.grossSales).toBe(64.055)
      expect(v.totals.netSales).toBe(64.055)
      expect(v.totals.discounts).toBe(0)
    }
    await borrarVentas(a.venueId)
  })

  it('#5 el selector junta las formas EN LA BASE, cuenta sólo vivos y el tope cuenta marcas (no formas ni archivados)', async () => {
    const alta = async (brand: string, archivar = false) => {
      const id = (
        await prisma.product.create({
          data: {
            venueId: b.venueId,
            name: `P ${brand} ${Math.random()}`,
            sku: `S-${Math.random()}`,
            price: 1,
            categoryId: b.categoryId,
            brand,
          },
        })
      ).id
      if (archivar) await prisma.product.update({ where: { id }, data: { deletedAt: new Date() } })
    }
    // Formas escritas a mano (como una importación vieja): el alta normal ya las habría juntado.
    await alta('sabritas', true)
    await alta('SABRÍTAS', true)
    await alta('Sabritas')
    await alta('Sabritas')
    await alta('Bimbo')

    // «Marca Ajena» (1 viva, de la prueba #1) + Bimbo + Sabritas = 3 marcas, aunque haya 5 formas/archivados distintos.
    expect(await marcasDelNegocio(b.venueId, { tope: 3 })).toEqual([
      { name: 'Bimbo', products: 1 },
      { name: 'Marca Ajena', products: 1 },
      { name: 'Sabritas', products: 2 },
    ])
  })

  it('#5 al guardar busca EXACTO por clave y reusa la forma más usada por productos vivos', async () => {
    await prisma.$transaction(async tx => {
      expect(await resolverMarca(tx, b.venueId, '  sabritas ')).toBe('Sabritas')
      expect(await resolverMarca(tx, b.venueId, 'Sabrítas')).toBe('Sabritas')
      expect(await resolverMarca(tx, b.venueId, 'Barcel')).toBe('Barcel')
      expect(await resolverMarca(tx, b.venueId, '   ')).toBeNull()
    })
  })
})
