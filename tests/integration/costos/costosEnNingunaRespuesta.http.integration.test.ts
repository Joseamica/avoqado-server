/**
 * hz:e255fb63:D1 · Se siembra un negocio cuyos costos son números que no salen en ningún otro lado y se piden TODAS las rutas GET del personal,
 * una por una, con quien tiene cada permiso MENOS «Ver costos y márgenes»: ninguna respuesta, tampoco un archivo CSV, los trae. Una ruta nueva
 * entra sola. La misma vuelta con el permiso prueba que la siembra sí llega a las pantallas.
 */
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { PERMISO_VER_COSTOS } from '@/lib/costosOcultos'
import { permisosConocidos } from '@/lib/permisosDelRol'
import prisma from '@/utils/prismaClient'

jest.unmock('@/services/dashboard/activity-log.service') // la bitácora también trae el costo en sus cambios
jest.setTimeout(900_000)

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
/** Precio de venta 100. Cada costo, y lo que sale de restarlo o multiplicarlo, es reconocible en cualquier cuerpo. */
const COSTOS: Record<string, string> = {
  insumo: '13.57',
  producto: '17.53',
  receta: '27.14',
  extra: '3.79',
  compra: '19.37',
  'compra × 10': '193.7',
  proveedor: '21.91',
  merma: '40.71',
  'margen del producto': '82.47',
  'margen de la receta': '72.86',
  'valor de los insumos': '1085.6',
  'valor de los productos': '701.2',
}
const APARECE = Object.entries(COSTOS).map(([n, v]) => [n, new RegExp(`(?<![\\d.])${v.replace('.', '\\.')}(0*)(?!\\d)`)] as const)
/** Con su propio permiso (founder, 30-dic). */
const EXENTAS = /\/accounting(\/|$)|\/organizations\/[^/]+\/master-catalog(\/|$)/

type Capa = {
  regexp: RegExp & { fast_slash?: boolean }
  keys: { name: string }[]
  handle: { stack?: Capa[] }
  route?: { path: string | string[]; methods: Record<string, boolean> }
}
/** Todas las rutas GET de la app, con sus `:parámetros`. */
function rutasGet(pila: Capa[], base = ''): string[] {
  return pila.flatMap(capa => {
    if (capa.route) return capa.route.methods.get ? [capa.route.path].flat().map(p => base + p) : []
    if (!capa.handle.stack) return []
    let i = 0
    const montado = capa.regexp.fast_slash
      ? ''
      : capa.regexp.source
          .replace('\\/?(?=\\/|$)', '')
          .replace(/^\^/, '')
          .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${capa.keys[i++].name}`)
          .replace(/\\\//g, '/')
          .replace(/\\(.)/g, '$1')
    return rutasGet(capa.handle.stack, base + montado)
  })
}

let server: Server
let token: string
let venueId: string
let staffId: string
const ids: Record<string, string> = {}
const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
const en = (dias: number) => new Date(Date.now() + dias * 86_400_000)

beforeAll(async () => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))

  const org = await prisma.organization.create({ data: { name: RUN, email: `o-${RUN}@x.test`, phone: '5500000000', seatCapExempt: true } })
  const venue = await prisma.venue.create({
    data: {
      ...{ organizationId: org.id, name: RUN, slug: `co-${RUN}`, seatCapExempt: true, timezone: 'America/Mexico_City' },
      ...{ status: 'TRIAL' as const }, // con todas las funciones
    },
  })
  venueId = venue.id
  const persona = await prisma.staff.create({
    data: {
      email: `s-${RUN}@x.test`,
      firstName: 'Gerente',
      lastName: 'Prueba',
      emailVerified: true,
      organizations: { create: { organizationId: org.id, role: 'MEMBER', isPrimary: true, isActive: true } },
      venues: { create: { venueId, role: StaffRole.MANAGER, active: true, pin: '481516' } },
    },
    include: { venues: true },
  })
  staffId = persona.id
  token = generateAccessToken(staffId, org.id, venueId, StaffRole.MANAGER)

  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `b-${RUN}` } })
  const menu = await prisma.menu.create({ data: { venueId, name: 'Carta', categories: { create: { categoryId: categoria.id } } } })
  const insumo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Leche', sku: `LE-${RUN}`, category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ currentStock: 80, minimumStock: 5, reorderPoint: 90, costPerUnit: COSTOS.insumo, avgCostPerUnit: COSTOS.insumo },
    },
  })
  const lote = await prisma.stockBatch.create({
    data: {
      ...{ rawMaterialId: insumo.id, venueId, batchNumber: `L-${RUN}`, initialQuantity: 80, remainingQuantity: 80, unit: 'LITER' },
      ...{ costPerUnit: COSTOS.insumo, receivedDate: new Date(), expirationDate: en(3) },
    },
  })
  const comun = { venueId, categoryId: categoria.id, price: 100, active: true }
  const pieza = await prisma.product.create({
    data: {
      ...{ ...comun, name: 'Agua', sku: `AG-${RUN}`, gtin: '7501031311309', cost: COSTOS.producto, trackInventory: true },
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: 40, minimumStock: 50 } },
    },
    include: { inventory: true },
  })
  const grupo = await prisma.modifierGroup.create({
    data: {
      venueId,
      name: 'Leches',
      modifiers: { create: { name: 'Avena', price: 10, cost: COSTOS.extra, rawMaterialId: insumo.id, quantityPerUnit: 1, unit: 'LITER' } },
    },
    include: { modifiers: true },
  })
  const platillo = await prisma.product.create({
    data: {
      ...{ ...comun, name: 'Latte', sku: `LA-${RUN}`, trackInventory: true, inventoryMethod: 'RECIPE' },
      modifierGroups: { create: { groupId: grupo.id } },
      recipe: {
        create: {
          portionYield: 1,
          totalCost: COSTOS.receta,
          lines: { create: { rawMaterialId: insumo.id, quantity: 2, unit: 'LITER', costPerServing: COSTOS.receta } },
        },
      },
      pricingPolicy: {
        create: {
          venueId,
          pricingStrategy: 'AUTO_MARKUP',
          targetMarkupPercentage: 200,
          calculatedCost: COSTOS.receta,
          currentPrice: 100,
          foodCostPercentage: 27.14,
        },
      },
    },
    include: { recipe: { include: { lines: true } } },
  })
  const proveedor = await prisma.supplier.create({ data: { venueId, name: 'Lechería' } })
  await prisma.supplierPricing.create({
    data: { supplierId: proveedor.id, rawMaterialId: insumo.id, pricePerUnit: COSTOS.proveedor, unit: 'LITER', effectiveFrom: en(-5) },
  })
  const orden = await prisma.purchaseOrder.create({
    data: {
      ...{ venueId, supplierId: proveedor.id, orderNumber: `OC-${RUN}`, orderDate: new Date(), status: 'SENT', createdBy: staffId },
      ...{ subtotal: COSTOS['compra × 10'], total: COSTOS['compra × 10'], taxAmount: 0 },
      items: {
        create: { rawMaterialId: insumo.id, quantityOrdered: 10, unit: 'LITER', unitPrice: COSTOS.compra, total: COSTOS['compra × 10'] },
      },
    },
  })
  const merma = await prisma.inventoryWasteReport.create({
    data: {
      ...{ venueId, idempotencyKey: `w-${RUN}`, status: 'APPLIED', costState: 'KNOWN', reportedByStaffId: staffId, source: 'DASHBOARD' },
      ...{
        itemType: 'RAW_MATERIAL',
        rawMaterialId: insumo.id,
        reasonCode: 'SPOILED',
        declaredQuantity: 3,
        deductedQuantity: 3,
        unit: 'LITER',
      },
      ...{ costImpact: COSTOS.merma, payloadHash: 'a'.repeat(64) },
    },
  })
  await prisma.rawMaterialMovement.createMany({
    data: [
      {
        rawMaterialId: insumo.id,
        venueId,
        batchId: lote.id,
        type: 'PURCHASE',
        quantity: 80,
        unit: 'LITER',
        previousStock: 0,
        newStock: 80,
        costImpact: '1085.6',
      },
      {
        rawMaterialId: insumo.id,
        venueId,
        batchId: lote.id,
        type: 'SPOILAGE',
        quantity: -3,
        unit: 'LITER',
        previousStock: 83,
        newStock: 80,
        costImpact: `-${COSTOS.merma}`,
        wasteReportId: merma.id,
      },
    ],
  })
  const venta = await prisma.order.create({
    data: {
      ...{
        venueId,
        orderNumber: `V-${RUN}`,
        subtotal: 200,
        taxAmount: 0,
        total: 200,
        paidAmount: 200,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
      },
      ...{ completedAt: new Date(), createdById: staffId, servedById: staffId },
      items: {
        create: [
          { productId: pieza.id, productName: 'Agua', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 },
          {
            ...{ productId: platillo.id, productName: 'Latte', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 },
            modifiers: { create: { modifierId: grupo.modifiers[0].id, name: 'Avena', quantity: 1, price: 10 } },
          },
        ],
      },
    },
    include: { items: true },
  })
  await prisma.inventoryMovement.createMany({
    data: [
      { inventoryId: pieza.inventory!.id, type: 'PURCHASE', quantity: 41, previousStock: 0, newStock: 41, unitCost: COSTOS.producto },
      {
        inventoryId: pieza.inventory!.id,
        type: 'SALE',
        quantity: -1,
        previousStock: 41,
        newStock: 40,
        unitCost: COSTOS.producto,
        reference: venta.id,
      },
    ],
  })
  const pago = await prisma.payment.create({
    data: {
      ...{ venueId, orderId: venta.id, amount: 200, method: 'CASH', status: 'COMPLETED', processedById: staffId },
      ...{ feePercentage: 0, feeAmount: 0, netAmount: 200 },
    },
  })
  const bitacora = await prisma.activityLog.create({
    data: {
      venueId,
      staffId,
      action: 'PRODUCT_UPDATED',
      entity: 'Product',
      entityId: pieza.id,
      data: { cost: { from: 1, to: Number(COSTOS.producto) } },
    },
  })
  const alerta = await prisma.lowStockAlert.create({
    data: { venueId, rawMaterialId: insumo.id, alertType: 'LOW_STOCK', threshold: 90, currentLevel: 80 },
  })
  Object.assign(ids, {
    ...{
      venueId,
      orgId: org.id,
      organizationId: org.id,
      slug: venue.slug,
      venueSlug: venue.slug,
      staffId,
      teamMemberId: persona.venues[0].id,
    },
    ...{ productId: platillo.id, menuId: menu.id, categoryId: categoria.id, modifierGroupId: grupo.id, modifierId: grupo.modifiers[0].id },
    ...{
      rawMaterialId: insumo.id,
      batchId: lote.id,
      supplierId: proveedor.id,
      purchaseOrderId: orden.id,
      poId: orden.id,
      alertId: alerta.id,
    },
    ...{ orderId: venta.id, paymentId: pago.id, logId: bitacora.id, barcode: '7501031311309', code: '7501031311309', pieza: pieza.id },
  })
})

afterAll(async () => {
  if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
  await new Promise<void>(listo => server.close(() => listo()))
})

/** `:id` a secas: el de la cosa que nombra el tramo de antes. */
const POR_TRAMO: Record<string, string> = {
  ...{ orders: 'orderId', payments: 'paymentId', products: 'productId', menus: 'menuId', menucategories: 'categoryId', venues: 'venueId' },
  ...{
    'modifier-groups': 'modifierGroupId',
    suppliers: 'supplierId',
    'purchase-orders': 'purchaseOrderId',
    'raw-materials': 'rawMaterialId',
  },
}
const direccion = (ruta: string, cambios: Record<string, string> = {}) => {
  const tramos = ruta.split('/')
  return tramos
    .map((t, i) => {
      const nombre = t.match(/^:([A-Za-z0-9_]+)/)?.[1]
      return nombre ? (cambios[nombre] ?? ids[nombre] ?? ids[POR_TRAMO[tramos[i - 1]]] ?? 'x') : t
    })
    .join('/')
}
const rango = `startDate=${en(-2).toISOString().slice(0, 10)}&endDate=${en(2).toISOString().slice(0, 10)}`
const FILTROS = [
  '',
  `?page=1&pageSize=20&limit=20&${rango}&from=${en(-2).toISOString().slice(0, 10)}&to=${en(2).toISOString().slice(0, 10)}`,
  `?${rango}&includeCost=true&reportType=summary&groupBy=item&includeRecipe=true&includePricingPolicy=true&format=csv`,
]

async function ponerPermisos(conCostos: boolean) {
  const exactPermissions = [...permisosConocidos().filter(p => p !== PERMISO_VER_COSTOS), ...(conCostos ? [PERMISO_VER_COSTOS] : [])]
  await prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId, role: 'MANAGER' } },
    create: { venueId, role: 'MANAGER', exactPermissions, modifiedBy: staffId },
    update: { exactPermissions },
  })
}

type Cambio = [camino: string, antes: unknown, ahora: unknown]
/** En qué difieren dos respuestas, dato por dato. */
function cambios(a: unknown, b: unknown, camino = ''): Cambio[] {
  if (a === b) return []
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return [[camino, a, b]]
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => cambios((a as any)[k], (b as any)[k], `${camino}.${k}`))
}

async function lasQueLosEnsenan(rutas: string[]) {
  const ensenan = new Set<string>()
  const estados: Record<string, number> = {}
  const cuerpos: Record<string, string> = {}
  const datos: Record<string, unknown> = {}
  for (const ruta of rutas)
    for (const filtro of FILTROS)
      for (const productId of ruta.includes(':productId') ? [ids.productId, ids.pieza] : [ids.productId]) {
        const r = await request(server)
          .get(direccion(ruta, { productId }) + filtro)
          .set({
            Authorization: `Bearer ${token}`,
            'X-Forwarded-For': `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.9`,
          })
          .timeout(15_000)
          .catch(error => ({ status: 0, text: String(error) }) as request.Response)
        const clave = `${ruta}${filtro ? `?${FILTROS.indexOf(filtro)}` : ''}${productId === ids.pieza ? ' (pieza)' : ''}`
        estados[clave] = r.status
        datos[clave] = r.type === 'application/json' ? r.body : (r.text ?? '').split('\n')
        if (r.status === 403) cuerpos[clave] = r.body?.code
        for (const [nombre, patron] of APARECE) if (patron.test(r.text ?? '')) ensenan.add(`${clave} · ${nombre}`)
      }
  return { ensenan: [...ensenan].sort(), estados, cuerpos, datos }
}

/** Lo que puede salir vacío. Una cantidad, un nombre o un precio de venta que salga vacío no está aquí y truena (Codex r1 #5). */
const SALE_VACIO =
  /\.(cost|costImpact|avgCostPerUnit|costPerUnit|costPerServing|totalCost|pricePerUnit|foodCostPercentage|calculatedCost|targetMarkupPercentage|recipeCost|unitCost|margin|marginPercentage|totalCostImpact|totalCostImpactPeriod)$/
/** Y en una compra, sus importes. */
const EN_UNA_COMPRA = /\.(taxAmount|commission|subtotal|total|unitPrice|totalSpent|averageOrderValue|base|importe)$/
const DE_COMPRA = /purchase-orders|\/suppliers|supplier/
/** Lo que cambia solo de una vuelta a la otra, y los permisos de quien pide, que es lo que se cambió. */
const DEL_MOMENTO =
  /(At|Time|correlationId|asOf|\.to|\.date|\.version)$|costosOcultos$|(permisosAbiertos|permisosDeLaSesion|corePermissions|permissions)(\.\d+)?$/
/** Archivos: las mismas filas sin las columnas de costo; los prueba `exportesSinCostos.test.ts`. La bitácora crece con cada negativa. */
const APARTE = /\/export(\?|$)|\/activity-log/
/** Sin importes no queda nada que contestar. */
const SOLO_DINERO = [
  ...['auto-reorder', 'pricing-analysis', 'profitability', 'recipe-cost-variances', 'stale-recipes'],
  ...['products/:productId/calculate-price', 'products/:productId/market-benchmark'],
  ...['purchase-orders/:purchaseOrderId/invoices', 'purchase-orders/:purchaseOrderId/pdf'],
  ...['raw-materials/:rawMaterialId/preview-cost-change', 'raw-materials/:rawMaterialId/supplier-pricing'],
  ...['raw-materials/:rawMaterialId/supplier-recommendations', 'suppliers/:supplierId/performance'],
  ...['reports/cost-variance', 'reports/profitability', 'reports/valuation'],
  ...['supplier-invoices', 'supplier-invoices/:invoiceId/inventory', 'supplier-invoices/catalog', 'supplier-invoices/inbox'],
].map(r => `/api/v1/dashboard/venues/:venueId/inventory/${r}`)

it('🔴 sin la casilla ninguna respuesta del personal trae un costo; con ella, todo exactamente como hoy', async () => {
  const rutas = [...new Set(rutasGet((app as any)._router.stack))].filter(
    r => /^\/api\/v1\/(dashboard|mobile|tpv|organizations|me)\//.test(r) && !/superadmin|stream|\/auth\//.test(r),
  )
  expect(rutas.length).toBeGreaterThan(500)

  await ponerPermisos(true)
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '0'
  const apagado = await lasQueLosEnsenan(rutas)
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  const con = await lasQueLosEnsenan(rutas)
  await ponerPermisos(false)
  const sin = await lasQueLosEnsenan(rutas)
  if (process.env.VER_RUTAS)
    require('fs').writeFileSync(process.env.VER_RUTAS, JSON.stringify({ total: rutas.length, apagado, con, sin }, null, 1))

  expect(sin.ensenan.filter(r => !EXENTAS.test(r))).toEqual([])
  expect(con.ensenan).toEqual(apagado.ensenan)
  expect(con.estados).toEqual(apagado.estados)
  // Lo único que cambia de resultado es lo que es sólo dinero: 403 con su clave.
  const distintas = Object.keys(apagado.estados).filter(p => apagado.estados[p] !== sin.estados[p])
  expect(distintas.filter(p => sin.cuerpos[p] !== 'COSTOS_OCULTOS')).toEqual([])
  expect(Object.keys(sin.estados).filter(p => sin.estados[p] === 0)).toEqual([])
  const negadas = [
    ...new Set(
      Object.keys(sin.cuerpos)
        .filter(p => sin.cuerpos[p] === 'COSTOS_OCULTOS')
        .map(p => p.split(/[?(]/)[0].trim()),
    ),
  ]
  expect(negadas.sort()).toEqual([...SOLO_DINERO, '/api/v1/mobile/venues/:venueId/purchase-orders/costos-sugeridos'].sort())

  // Y en todo lo demás, dato por dato, lo único distinto es un costo que ahora viene vacío.
  const contestan = Object.keys(con.estados).filter(p => con.estados[p] === 200)
  expect(contestan.length).toBeGreaterThan(1_300)
  const deMas = contestan
    .filter(p => sin.cuerpos[p] !== 'COSTOS_OCULTOS' && !APARTE.test(p))
    .flatMap(p =>
      cambios(con.datos[p], sin.datos[p])
        .filter(
          ([camino, , ahora]) =>
            !DEL_MOMENTO.test(camino) &&
            !(ahora === null && (SALE_VACIO.test(camino) || (DE_COMPRA.test(p + camino) && EN_UNA_COMPRA.test(camino)))),
        )
        .map(([camino, a, b]) => `${p} ${camino}: ${JSON.stringify(a)?.slice(0, 60)} → ${JSON.stringify(b)?.slice(0, 60)}`),
    )
  expect(deMas).toEqual([])
}, 800_000)
