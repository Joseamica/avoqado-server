/**
 * Lo que más se vende en los negocios del panel (REAL PostgreSQL): un renglón por producto aunque se venda en varias sucursales, con las
 * piezas y el dinero de «Ventas por artículo» (`getSalesByItem`) de cada sucursal.
 *
 * Cada caso va en sus propias sucursales. `esperado` está escrito a mano: sin él, dos ceros iguales pasarían por una comparación.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern productosDelPanel --ci
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import { DateTime } from 'luxon'

import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { periodoDelPanel, type RangoDeZona } from '@/services/negocios/periodoDelPanel'
import { topProductos } from '@/services/negocios/productosDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60000)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'
const DIA = '2025-06-10'
const suffix = `top-${Date.now()}`
const cents = (n: number) => Math.round(n * 100)

let orgA: { id: string; name: string }
let orgB: { id: string; name: string }
let staffId: string
let seq = 0

const negocio = (nombre: string) =>
  prisma.organization.create({
    data: { name: `${nombre}-${suffix}`, email: `${nombre}-${suffix}@example.test`, phone: '0000000000' },
    select: { id: true, name: true },
  })

type Sucursal = SucursalDelPanel & { categoryId: string }
async function sucursal(datos: { org?: typeof orgA; timezone?: string; currency?: string } = {}): Promise<Sucursal> {
  const { org = orgA, timezone = MX, currency = 'MXN' } = datos
  const nombre = `v${++seq}-${suffix}`
  const venue = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: nombre,
      slug: nombre,
      timezone,
      currency,
      menuCategories: { create: { name: 'Todo', slug: `todo-${nombre}` } },
    },
    select: { id: true, name: true, slug: true, menuCategories: { select: { id: true } } },
  })
  const { menuCategories, ...datosDelVenue } = venue
  return {
    ...datosDelVenue,
    organizationId: org.id,
    organizationName: org.name,
    timezone,
    currency,
    status: 'ACTIVE',
    categoryId: menuCategories[0].id,
  }
}

async function producto(s: Sucursal, name: string): Promise<string> {
  const { id } = await prisma.product.create({
    data: { venueId: s.id, categoryId: s.categoryId, sku: `T-${++seq}-${suffix}`, name, price: 1 },
    select: { id: true },
  })
  return id
}

type Renglon = Partial<Omit<Prisma.OrderItemUncheckedCreateInput, 'orderId'>> & { unitPrice: number; extra?: number }
type Cuenta = Partial<Prisma.OrderUncheckedCreateInput>
/** Una cuenta cobrada a las 12:00 del día (hora de la sucursal), con sus renglones de una pieza y su precio, salvo lo que se diga. */
async function venta(s: Sucursal, renglones: Renglon[], cuenta: Cuenta = {}) {
  return prisma.order.create({
    data: {
      venueId: s.id,
      orderNumber: `TOP-${++seq}-${suffix}`,
      createdAt: a(s, '12:00'),
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      ...cuenta,
      items: {
        create: renglones.map(({ extra, unitPrice, quantity = 1, discountAmount = 0, ...resto }) => ({
          productName: 'Lo vendido',
          unitPrice,
          quantity,
          discountAmount,
          taxAmount: 0,
          total: unitPrice * quantity - Number(discountAmount),
          ...resto,
          ...(extra && { modifiers: { create: { name: 'Extra', price: extra } } }),
        })) as never,
      },
    },
    select: { id: true, items: { select: { id: true, productId: true } } },
  })
}

/** Una hora del 10 de junio (o del día que se diga) en el reloj de la sucursal. */
const a = (s: Sucursal, hora: string, dia = DIA) => DateTime.fromISO(`${dia}T${hora}`, { zone: s.timezone }).toJSDate()

function rangosDe(sucursales: Sucursal[]): Map<string, RangoDeZona> {
  const zonas = new Set(sucursales.map(s => s.timezone))
  return new Map([...zonas].map(zona => [zona, periodoDelPanel({ period: 'custom', from: DIA, to: DIA }, zona, new Date())!]))
}
const top = (sucursales: Sucursal[]) => topProductos(sucursales, rangosDe(sucursales))

/** `{ producto: [piezas, centavos] }` */
type Cifras = Record<string, [number, number]>
const cifras = (filas: Array<{ name: string; quantity: number; revenue: number }>): Cifras =>
  Object.fromEntries(filas.map(f => [f.name, [f.quantity, cents(f.revenue)]]))

/** Lo mismo según «Ventas por artículo» de esa sucursal, con el nombre de hoy de cada producto. */
async function enElReporte(s: Sucursal): Promise<Cifras> {
  const { actual } = rangosDe([s]).get(s.timezone)!
  const { items } = await getSalesByItem(s.id, {
    startDate: actual.desde.toISOString(),
    endDate: actual.hasta.toISOString(),
    timezone: s.timezone,
  })
  const productos = await prisma.product.findMany({ where: { venueId: s.id }, select: { id: true, name: true }, take: 50 })
  return cifras(
    items.map(i => ({
      name: productos.find(p => p.id === i.productId)?.name ?? '(sin producto)',
      quantity: i.unitsSold,
      revenue: i.netSales,
    })),
  )
}

/** Un artículo del catálogo maestro del negocio de esas sucursales, ligado a esos productos. */
async function articuloDelCatalogo(ligados: Array<{ s: Sucursal; productId: string }>): Promise<string> {
  const n = `${++seq}-${suffix}`.toUpperCase()
  const base = { organizationId: ligados[0].s.organizationId, createdById: staffId, updatedById: staffId }
  const ref = (nombre: string) => ({ ...base, name: nombre, normalizedName: `${nombre}-${n}`, status: 'ACTIVE' as const })
  const marca = await prisma.catalogBrand.create({ data: ref('MARCA') })
  const fabricante = await prisma.catalogManufacturer.create({ data: ref('FABRICANTE') })
  const raiz = await prisma.catalogFamily.create({ data: ref('RAIZ') })
  const familia = await prisma.catalogFamily.create({ data: { ...ref('HOJA'), parentId: raiz.id } })
  const precio = { currency: 'MXN', active: true, createdById: staffId, updatedById: staffId }
  const articulo = await prisma.catalogItem.create({
    data: {
      ...base,
      sku: n,
      normalizedSku: n,
      kind: 'RETAIL_PRODUCT',
      name: 'Refresco de cola',
      description: 'De cola',
      imageUrl: 'https://cdn.example.test/cola.jpg',
      brandId: marca.id,
      manufacturerId: fabricante.id,
      familyId: familia.id,
      presentationLabel: 'Pieza',
      unit: 'PIECE',
      taxRate: '0.1600',
      satProductKey: '50192100',
      satUnitKey: 'H87',
      objetoImp: '02',
      productType: 'REGULAR',
      iepsMode: 'NONE',
      status: 'ACTIVE',
      businessTypes: { create: { businessType: 'RESTAURANT' } },
      identifiers: { create: { code: n, normalizedCode: n, type: 'CORPORATE_SKU', status: 'ACTIVE', createdById: staffId } },
      prices: {
        create: [
          { kind: 'SALE_PRICE', amount: '25.00', ...precio },
          { kind: 'PURCHASE_COST', amount: '12.00', ...precio },
        ],
      },
    },
  })
  for (const { s, productId } of ligados) {
    await prisma.catalogVenueBinding.create({
      data: { ...base, catalogItemId: articulo.id, venueId: s.id, productId, status: 'LINKED' },
    })
  }
  return articulo.id
}

/** Vende una pieza de un producto con ese nombre; `ligado` = con su propio artículo del catálogo, cuyo id contesta. */
async function vendeUno(s: Sucursal, nombre: string, unitPrice: number, ligado?: 'ligado'): Promise<string | null> {
  const productId = await producto(s, nombre)
  await venta(s, [{ productId, unitPrice }])
  return ligado ? articuloDelCatalogo([{ s, productId }]) : null
}

beforeAll(async () => {
  orgA = await negocio('norte')
  orgB = await negocio('sur')
  staffId = (await prisma.staff.create({ data: { email: `${suffix}@example.test`, firstName: 'Top', lastName: 'Prueba' } })).id
})

afterAll(async () => {
  const organizationId = { in: [orgA?.id, orgB?.id].filter(Boolean) }
  if (organizationId.in.length === 0) return
  const venue = { organizationId }
  await prisma.order.deleteMany({ where: { venue } })
  await prisma.promotion.deleteMany({ where: { venue } })
  await prisma.catalogVenueBinding.deleteMany({ where: { organizationId } })
  await prisma.catalogItem.deleteMany({ where: { organizationId } })
  await prisma.catalogFamily.deleteMany({ where: { organizationId, parentId: { not: null } } })
  await prisma.catalogFamily.deleteMany({ where: { organizationId } })
  await prisma.catalogBrand.deleteMany({ where: { organizationId } })
  await prisma.catalogManufacturer.deleteMany({ where: { organizationId } })
  await prisma.product.deleteMany({ where: { venue } })
  await prisma.menuCategory.deleteMany({ where: { venue } })
  await prisma.venue.deleteMany({ where: { organizationId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.$disconnect()
})

describe('un renglón por producto', () => {
  it('el mismo nombre en 8 sucursales es un renglón con venues: 8 («Café  Latte» = «cafe latte»)', async () => {
    const nombres = [
      'Café  Latte',
      'cafe latte',
      'CAFÉ LATTE',
      ' Café Latte ',
      'Cafe latte',
      'café latte',
      'Café Latte',
      'Café Latte'.normalize('NFD'), // la tilde como letra aparte: así llega de algunos archivos
    ]
    const sucursales: Sucursal[] = []
    for (const [i, nombre] of nombres.entries()) {
      const s = await sucursal({ timezone: [MX, TIJUANA, CANCUN][i % 3] })
      sucursales.push(s)
      await venta(s, [{ productId: await producto(s, nombre), unitPrice: 50, quantity: i === 1 ? 5 : 1 }])
    }
    // Repetido en el menú de una misma sucursal: sigue siendo una sucursal.
    await venta(sucursales[0], [{ productId: await producto(sucursales[0], 'CAFE LATTE'), unitPrice: 50 }])

    expect(await top(sucursales)).toEqual([
      { organizationId: orgA.id, name: 'cafe latte', venues: 8, quantity: 13, revenue: 650, currency: 'MXN' },
    ])
  })

  it('ligados al mismo artículo del catálogo maestro se juntan aunque se llamen distinto', async () => {
    const [uno, dos] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    const refresco = await producto(uno, 'Refresco de cola')
    const cola = await producto(dos, 'Cola 600 ml')
    await articuloDelCatalogo([
      { s: uno, productId: refresco },
      { s: dos, productId: cola },
    ])
    await venta(uno, [{ productId: refresco, unitPrice: 30 }])
    await venta(dos, [{ productId: cola, unitPrice: 25, quantity: 4 }])

    expect(await top([uno, dos])).toEqual([
      { organizationId: orgA.id, name: 'Cola 600 ml', venues: 2, quantity: 5, revenue: 130, currency: 'MXN' },
    ])
  })

  it('ligado en una sucursal y sin ligar, con el mismo nombre, en otra: un renglón', async () => {
    const [ligada, suelta] = [await sucursal(), await sucursal()]
    await vendeUno(ligada, 'Refresco de cola', 30, 'ligado')
    await vendeUno(suelta, ' REFRESCO  de cola', 25)

    expect(await top([ligada, suelta])).toEqual([
      { organizationId: orgA.id, name: 'REFRESCO  de cola', venues: 2, quantity: 2, revenue: 55, currency: 'MXN' },
    ])
  })

  it('también si el ligado y los que no lo están son de zonas distintas, y con cualquiera de los nombres ligados', async () => {
    const [mx, tj, cancun, otraDeCancun] = [
      await sucursal(),
      await sucursal({ timezone: TIJUANA }),
      await sucursal({ timezone: CANCUN }),
      await sucursal({ timezone: CANCUN }),
    ]
    const [refresco, cola] = [await producto(tj, 'Refresco de cola'), await producto(mx, 'Cola 600 ml')]
    await articuloDelCatalogo([
      { s: tj, productId: refresco },
      { s: mx, productId: cola },
    ])
    await venta(tj, [{ productId: refresco, unitPrice: 30, quantity: 3 }])
    await venta(mx, [{ productId: cola, unitPrice: 25 }])
    await vendeUno(cancun, 'refresco de cola', 20)
    await vendeUno(otraDeCancun, 'COLA 600 ML', 20)

    expect(await top([mx, tj, cancun, otraDeCancun])).toEqual([
      { organizationId: orgA.id, name: 'Refresco de cola', venues: 4, quantity: 6, revenue: 155, currency: 'MXN' },
    ])
  })

  it('dos artículos del catálogo que se llaman igual siguen separados, y el que no está ligado va siempre con el mismo', async () => {
    const [una, dos, suelta] = [await sucursal(), await sucursal({ timezone: TIJUANA }), await sucursal()]
    const primero = (await vendeUno(una, 'Agua', 10, 'ligado'))!
    const segundo = (await vendeUno(dos, 'Agua', 100, 'ligado'))!
    await vendeUno(suelta, 'agua', 1)
    expect(primero < segundo).toBe(true) // si no, lo de abajo no prueba que se elige por artículo y no por venta

    for (const sucursales of [
      [una, dos, suelta],
      [suelta, dos, una],
    ]) {
      expect((await top(sucursales)).map(p => [p.venues, p.quantity, p.revenue])).toEqual([
        [1, 1, 100],
        [2, 2, 11],
      ])
    }
  })

  it('el que no está ligado no se va con el de otro negocio del mismo dueño ni con el de otra moneda', async () => {
    const ajeno = await sucursal()
    const [sur, surSuelta] = [await sucursal({ org: orgB }), await sucursal({ org: orgB })]
    const [dolares, dolaresSuelta] = [await sucursal({ currency: 'USD' }), await sucursal({ currency: 'USD' })]
    await vendeUno(ajeno, 'Agua', 10, 'ligado')
    await vendeUno(sur, 'Agua', 20, 'ligado')
    await vendeUno(surSuelta, 'agua', 20)
    await vendeUno(dolares, 'Agua', 3, 'ligado')
    await vendeUno(dolaresSuelta, 'agua', 3)

    const filas = await top([ajeno, sur, surSuelta, dolares, dolaresSuelta])
    expect(filas.map(p => [p.organizationId, p.currency, p.venues, p.revenue])).toEqual([
      [orgB.id, 'MXN', 2, 40],
      [orgA.id, 'MXN', 1, 10],
      [orgA.id, 'USD', 2, 6],
    ])
  })

  it('el mismo nombre en dos negocios son dos renglones', async () => {
    const [norte, sur] = [await sucursal(), await sucursal({ org: orgB })]
    await venta(norte, [{ productId: await producto(norte, 'Agua'), unitPrice: 20 }])
    await venta(sur, [{ productId: await producto(sur, 'Agua'), unitPrice: 25 }])

    expect(await top([norte, sur])).toEqual([
      { organizationId: orgB.id, name: 'Agua', venues: 1, quantity: 1, revenue: 25, currency: 'MXN' },
      { organizationId: orgA.id, name: 'Agua', venues: 1, quantity: 1, revenue: 20, currency: 'MXN' },
    ])
  })

  it('dos monedas nunca se suman: un renglón por moneda, por importe', async () => {
    const [pesos, dolares] = [await sucursal(), await sucursal({ timezone: TIJUANA, currency: 'USD' })]
    await venta(pesos, [{ productId: await producto(pesos, 'Agua'), unitPrice: 20 }])
    await venta(dolares, [{ productId: await producto(dolares, 'Agua'), unitPrice: 3, quantity: 2 }])

    expect(await top([pesos, dolares])).toEqual([
      { organizationId: orgA.id, name: 'Agua', venues: 1, quantity: 1, revenue: 20, currency: 'MXN' },
      { organizationId: orgA.id, name: 'Agua', venues: 1, quantity: 2, revenue: 6, currency: 'USD' },
    ])
  })

  it('el nombre: el que más piezas vendió, sin espacios de sobra; al empate, siempre el mismo', async () => {
    const [uno, dos] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    await venta(uno, [
      { productId: await producto(uno, 'Té'), unitPrice: 10 },
      { productId: await producto(uno, ' Pan '), unitPrice: 50 },
    ])
    await venta(dos, [
      { productId: await producto(dos, 'Te'), unitPrice: 10 },
      { productId: await producto(dos, 'pan'), unitPrice: 1 },
      { productId: await producto(dos, 'Pan'), unitPrice: 1 },
    ])

    const nombres = async (sucursales: Sucursal[]) => (await top(sucursales)).map(p => p.name)
    expect(await nombres([uno, dos])).toEqual(['Pan', 'Te'])
    expect(await nombres([dos, uno])).toEqual(['Pan', 'Te'])
  })
})

describe('cuáles salen', () => {
  it('los 5 de todas las sucursales juntas: el sexto de cada zona puede ser el primero de todos', async () => {
    const [mx, tj] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    for (const [i, unitPrice] of [105, 104, 103, 102, 101].entries()) {
      await venta(mx, [{ productId: await producto(mx, `Centro ${i + 1}`), unitPrice }])
      await venta(tj, [{ productId: await producto(tj, `Frontera ${i + 1}`), unitPrice: unitPrice - 10 }])
    }
    for (const s of [mx, tj]) await venta(s, [{ productId: await producto(s, 'De todas'), unitPrice: 80 }])

    const filas = await top([mx, tj])
    expect(filas.map(p => p.name)).toEqual(['De todas', 'Centro 1', 'Centro 2', 'Centro 3', 'Centro 4'])
    expect(filas[0]).toMatchObject({ venues: 2, quantity: 2, revenue: 160 })
  })

  it('una cuenta abierta o cancelada no cuenta; un importe libre sin producto no sale', async () => {
    const s = await sucursal()
    const productId = await producto(s, 'Pastel')
    const otro = await producto(s, 'Nunca cobrado')
    await venta(s, [{ productId, unitPrice: 100 }])
    await venta(s, [{ productId, unitPrice: 100 }], { status: 'CONFIRMED', paymentStatus: 'PENDING' })
    await venta(s, [{ productId, unitPrice: 100 }], { status: 'CONFIRMED', paymentStatus: 'PARTIAL' })
    await venta(s, [{ productId: otro, unitPrice: 100 }], { status: 'CONFIRMED', paymentStatus: 'PENDING' })
    await venta(s, [{ productId, unitPrice: 100 }], { status: 'CANCELLED' })
    await venta(s, [{ productId, unitPrice: 100 }], { status: 'DELETED' })
    await venta(s, [{ productId, unitPrice: 100 }], { paymentStatus: 'REFUNDED' })
    await venta(s, [{ unitPrice: 900 }])

    expect(cifras(await top([s]))).toEqual({ Pastel: [1, 10000] })
    // «Ventas por artículo» ya cuenta las abiertas y las borradas, y enseña el importe libre: aquí no.
    expect(await enElReporte(s)).toEqual({ Pastel: [4, 40000], 'Nunca cobrado': [1, 10000], '(sin producto)': [1, 90000] })
  })

  it('un paquete de clases no sale: en la caja es un importe libre, y en la tienda trae su paquete y no un producto', async () => {
    const s = await sucursal()
    const paquete = await prisma.creditPack.create({ data: { venueId: s.id, name: '10 clases', price: 1500 }, select: { id: true } })
    await venta(s, [
      { productName: '10 clases', unitPrice: 1500 },
      { productName: '10 clases', unitPrice: 1500, creditPackId: paquete.id },
      { productId: await producto(s, 'Agua'), unitPrice: 20 },
    ])

    expect(cifras(await top([s]))).toEqual({ Agua: [1, 2000] })
  })

  it('una sucursal donde el periodo no ha empezado no se lee; sin ventas, lista vacía', async () => {
    const [mx, tj] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    await venta(tj, [{ productId: await producto(tj, 'Agua'), unitPrice: 20 }])

    expect(await topProductos([mx, tj], rangosDe([mx]))).toEqual([])
    expect(await topProductos([mx, tj], new Map())).toEqual([])
    expect(await topProductos([], rangosDe([mx]))).toEqual([])
    expect(cifras(await top([mx, tj]))).toEqual({ Agua: [1, 2000] })
  })

  it('si la base falla, truena: nunca una lista vacía', async () => {
    const s = await sucursal()
    const espia = jest.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Error('conexión perdida'))
    try {
      await expect(top([s])).rejects.toThrow('conexión perdida')
    } finally {
      espia.mockRestore()
    }
  })
})

describe('las piezas y el dinero de «Ventas por artículo»', () => {
  it('una cortesía cuenta piezas y no dinero', async () => {
    const s = await sucursal()
    const productId = await producto(s, 'Flan')
    const regalado = { productId, isCortesia: true }
    await venta(s, [
      { productId, unitPrice: 50 },
      { ...regalado, unitPrice: 50, discountAmount: 50, total: 0 }, // en una mesa
      { ...regalado, unitPrice: 50, discountAmount: 50, total: 50 }, // en «Cobrar»
    ])
    expect(cifras(await top([s]))).toEqual({ Flan: [3, 5000] })
    expect(await enElReporte(s)).toEqual({ Flan: [3, 5000] })

    // Dos piezas con un extra de $20 regaladas en una mesa: el reporte les resta $20 de más a las vendidas. Aquí no quitan dinero.
    await venta(s, [{ ...regalado, unitPrice: 50, quantity: 2, extra: 20, discountAmount: 140, total: 0 }])
    expect(cifras(await top([s]))).toEqual({ Flan: [5, 5000] })
    expect(await enElReporte(s)).toEqual({ Flan: [5, 3000] })
  })

  const CASOS: Array<{ caso: string; vender: (s: Sucursal, p: Record<'A' | 'B', string>) => Promise<unknown>; esperado: Cifras }> = [
    {
      caso: 'extras cobrados por pieza, y uno que el total del renglón no trae',
      vender: (s, { A, B }) =>
        venta(s, [
          { productId: A, unitPrice: 50, quantity: 2, extra: 20, total: 140 },
          { productId: B, unitPrice: 169, extra: 40, total: 169 },
        ]),
      esperado: { A: [2, 14000], B: [1, 20900] },
    },
    {
      caso: 'por peso: 435 g a $240 el kilo es una pieza de $104.40',
      vender: (s, { A }) => venta(s, [{ productId: A, unitPrice: 240, weightQuantity: 0.435, total: 104.4 }]),
      esperado: { A: [1, 10440] },
    },
    {
      caso: 'con descuento en el producto',
      vender: (s, { A }) => venta(s, [{ productId: A, unitPrice: 100, quantity: 2, discountAmount: 20 }]),
      esperado: { A: [2, 18000] },
    },
    {
      caso: 'un descuento de toda la cuenta le quita a cada producto su parte',
      vender: async (s, { A, B }) => {
        const { id: orderId, items } = await venta(s, [
          { productId: A, unitPrice: 600 },
          { productId: B, unitPrice: 400 },
        ])
        const deCada = (productId: string) => items.find(i => i.productId === productId)!.id
        const reparto = {
          v: 1,
          alcance: 'CUENTA',
          conPromociones: true,
          espejo: false,
          renglones: { [deCada(A)]: 9000, [deCada(B)]: 6000 },
        }
        await prisma.orderDiscount.create({ data: { orderId, type: 'FIXED_AMOUNT', name: 'Descuento', value: 150, amount: 150, reparto } })
      },
      esperado: { A: [1, 51000], B: [1, 34000] },
    },
    {
      caso: 'un combo sale como lo que trae, cada parte con su descuento',
      vender: async (s, { A, B }) => {
        const { id: orderId } = await venta(s, [
          { productId: A, unitPrice: 89, discountAmount: 11.71 },
          { productId: B, unitPrice: 40, discountAmount: 5.29 },
        ])
        const combo = await prisma.promotion.create({
          data: { venueId: s.id, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' },
          select: { id: true },
        })
        await prisma.orderPromotion.create({
          data: {
            orderId,
            promotionId: combo.id,
            instanceId: randomUUID(),
            snapshotJson: { name: 'Combo' },
            grossCents: 12900,
            discountCents: 1700,
            netCents: 11200,
            items: { connect: await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 2 }) },
          },
        })
      },
      esperado: { A: [1, 7729], B: [1, 3471] },
    },
    {
      caso: 'lo que retiró la app de reparto no se vendió',
      vender: (s, { A, B }) =>
        venta(s, [
          { productId: A, unitPrice: 100 },
          { productId: B, unitPrice: 60, removedAt: a(s, '13:00') },
        ]),
      esperado: { A: [1, 10000] },
    },
    {
      caso: 'una devolución parcial no le quita nada al producto',
      vender: async (s, { A }) => {
        const { id: orderId } = await venta(s, [{ productId: A, unitPrice: 100, quantity: 2 }])
        const pago = { venueId: s.id, orderId, method: 'CASH' as const, status: 'COMPLETED' as const, feePercentage: 0, feeAmount: 0 }
        await prisma.payment.createMany({
          data: [
            { ...pago, type: 'REGULAR', amount: 200, netAmount: 200 },
            { ...pago, type: 'REFUND', amount: -100, netAmount: -100 },
          ],
        })
      },
      esperado: { A: [2, 20000] },
    },
    {
      caso: 'el día va de 4:00 a 4:00, por la hora en que se vendió en el aparato',
      vender: async (s, { A, B }) => {
        await venta(s, [{ productId: A, unitPrice: 1 }], { createdAt: a(s, '03:59') })
        await venta(s, [{ productId: A, unitPrice: 10 }], { createdAt: a(s, '04:00') })
        await venta(s, [{ productId: A, unitPrice: 100 }], { createdAt: a(s, '03:59', '2025-06-11') })
        await venta(s, [{ productId: A, unitPrice: 1000 }], { createdAt: a(s, '04:00', '2025-06-11') })
        // Sin internet: llegó al día siguiente, pero se vendió hoy; y al revés.
        await venta(s, [{ productId: B, unitPrice: 5 }], { createdAt: a(s, '09:00', '2025-06-11'), clientCreatedAt: a(s, '22:00') })
        await venta(s, [{ productId: B, unitPrice: 50 }], { createdAt: a(s, '09:00'), clientCreatedAt: a(s, '22:00', '2025-06-09') })
      },
      esperado: { A: [2, 11000], B: [1, 500] },
    },
  ]
  it.each(CASOS)('$caso', async ({ vender, esperado }) => {
    for (const timezone of [TIJUANA, CANCUN]) {
      const s = await sucursal({ timezone })
      await vender(s, { A: await producto(s, 'A'), B: await producto(s, 'B') })
      expect(await enElReporte(s)).toEqual(esperado)
      expect(cifras(await top([s]))).toEqual(esperado)
    }
  })
})
