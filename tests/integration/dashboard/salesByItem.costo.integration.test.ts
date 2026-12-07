/**
 * Costo, ganancia y lo estimado en «Ventas por categoría» (hz:5fad4f26:D19) contra Postgres REAL: el costo sale de los vales de
 * inventario de cada renglón (piezas SALE + insumos USAGE); sin vale, del costo de hoy de la receta o del producto («estimado»); sin
 * nada, el renglón cuenta como «sin costo» y un grupo entero sin costo da `null`, no $0 con 100 % de margen. La ganancia es la venta
 * neta de lo que SÍ tiene costo menos su costo. También: el costo real de un vale por área sale de su reserva, el estimado nunca
 * viene de un producto de otra sucursal, un extra con receta no tapa el costo del producto, y la receta se multiplica por los kilos
 * (Codex D19 #1, #2, #5, #6, #7, #9).
 *
 * TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/salesByItem.costo.integration.test.ts
 */
import {
  AreaTicketInventoryReservationStatus,
  AreaTicketInventoryTarget,
  AreaTicketStatus,
  FulfillmentMode,
  InventoryMethod,
  MovementType,
  Prisma,
  RawMaterialMovementType,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

const N = (v: string | number) => new Prisma.Decimal(v)
// 18:00 UTC = 12:00 en Ciudad de México: el mismo día local con TZ=UTC o TZ=America/Mexico_City.
const DAY = new Date('2025-03-11T18:00:00.000Z')
const FROM_ISO = '2025-03-09T00:00:00.000Z'
const TO_ISO = '2025-03-12T23:59:59.999Z'
const cents = (n: number | null | undefined): number | null => (n === null || n === undefined ? null : Math.round(n * 100))

describe('costo de lo vendido por categoría (Postgres real)', () => {
  let n: NegocioDePrueba
  let otra: NegocioDePrueba
  let extras: string
  let areaId: string
  let terminalId: string
  let pasteleria: string
  let rawMaterialId: string
  const s = Date.now()

  /** Una venta de un renglón; con `real` deja su vale de inventario aplicado con esos movimientos. */
  const venta = async (
    num: string,
    producto: { id: string | null; nombre: string; categoria: string },
    precio: number,
    opts: {
      cantidad?: number
      kilos?: number
      real?: { insumo?: number | null; piezas?: { cantidad: number; costo: number | null } }
      areaTicketLineId?: string
    } = {},
  ) => {
    const cantidad = opts.cantidad ?? 1
    const total = Math.round(precio * (opts.kilos ?? cantidad) * 100) / 100
    const o = await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `COS-${num}-${s}`,
        createdAt: DAY,
        source: 'TPV',
        subtotal: total,
        taxAmount: 0,
        total,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        items: {
          create: [
            {
              productId: producto.id,
              productName: producto.nombre,
              categoryName: producto.categoria,
              quantity: cantidad,
              unitPrice: precio,
              discountAmount: 0,
              taxAmount: 0,
              total,
              ...(opts.kilos !== undefined ? { weightQuantity: opts.kilos } : {}),
              ...(opts.areaTicketLineId ? { areaTicketLineId: opts.areaTicketLineId } : {}),
            },
          ],
        },
      },
      include: { items: true },
    })
    if (!opts.real) return
    const vale = await prisma.inventoryPosting.create({
      data: {
        venueId: n.venueId,
        sourceKind: 'ORDER',
        sourceId: o.id,
        effectKind: 'SALE',
        orderId: o.id,
        status: 'APPLIED',
        appliedAt: DAY,
      },
    })
    const linea = await prisma.inventoryPostingLine.create({
      data: {
        postingId: vale.id,
        effectKey: `l-${num}`,
        orderItemId: o.items[0].id,
        productId: producto.id,
        expectedQuantityBase: N(cantidad),
        appliedQuantityBase: N(cantidad),
        status: 'APPLIED',
      },
    })
    if (opts.real.insumo !== undefined) {
      await prisma.rawMaterialMovement.create({
        data: {
          rawMaterialId,
          venueId: n.venueId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-1),
          unit: Unit.KILOGRAM,
          previousStock: N(100),
          newStock: N(99),
          costImpact: opts.real.insumo === null ? null : N(-opts.real.insumo),
          postingLineId: linea.id,
          reference: o.id,
          createdAt: DAY,
        },
      })
    }
    if (opts.real.piezas) {
      const inventario = await prisma.inventory.upsert({
        where: { productId: producto.id! },
        create: { productId: producto.id!, venueId: n.venueId, currentStock: N(100) },
        update: {},
      })
      await prisma.inventoryMovement.create({
        data: {
          inventoryId: inventario.id,
          type: MovementType.SALE,
          quantity: N(-opts.real.piezas.cantidad),
          unitCost: opts.real.piezas.costo === null ? null : N(opts.real.piezas.costo),
          previousStock: N(100),
          newStock: N(100 - opts.real.piezas.cantidad),
          postingLineId: linea.id,
          reference: o.id,
          createdAt: DAY,
        },
      })
    }
  }

  const producto = async (
    nombre: string,
    categoryId: string,
    extra: { cost?: number; receta?: number; inventario?: InventoryMethod; venueId?: string } = {},
  ) => {
    const p = await prisma.product.create({
      data: {
        venueId: extra.venueId ?? n.venueId,
        categoryId,
        ...(extra.inventario ? { trackInventory: true, inventoryMethod: extra.inventario } : {}),
        name: nombre,
        sku: `SKU-${nombre}-${s}`,
        price: '10.00',
        ...(extra.cost !== undefined ? { cost: N(extra.cost) } : {}),
      },
      include: { category: true },
    })
    if (extra.receta !== undefined) await prisma.recipe.create({ data: { productId: p.id, totalCost: N(extra.receta) } })
    return { id: p.id, nombre, categoria: p.category.name }
  }

  beforeAll(async () => {
    n = await crearNegocio('rpt-costo')
    otra = await crearNegocio('rpt-costo-otra')
    areaId = (
      await prisma.fulfillmentArea.create({
        data: { venueId: n.venueId, name: `Mesa ${s}`, fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID },
      })
    ).id
    terminalId = (
      await prisma.terminal.create({
        data: {
          venueId: n.venueId,
          name: 'Emisión costo',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: `cos-${s}`,
          fulfillmentAreaId: areaId,
          canIssueAreaTickets: true,
        },
      })
    ).id
    pasteleria = (await prisma.menuCategory.create({ data: { venueId: n.venueId, name: `Pastelería ${s}`, slug: `pas-${s}` } as any })).id
    rawMaterialId = (
      await prisma.rawMaterial.create({
        data: {
          venueId: n.venueId,
          name: 'Harina',
          sku: `MP-H-${s}`,
          currentStock: N(100),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(20),
          avgCostPerUnit: N(20),
        },
      })
    ).id

    // Categoría A (n.categoryId): costo real por insumos y por piezas, y una receta sin vale (estimado).
    const concha = await producto('Concha', n.categoryId, { receta: 99, inventario: InventoryMethod.RECIPE }) // la receta de hoy NO cuenta
    const bolillo = await producto('Bolillo', n.categoryId, { cost: 3, inventario: InventoryMethod.QUANTITY })
    const dona = await producto('Dona', n.categoryId, { receta: 4 })
    await venta('concha', concha, 15, { cantidad: 2, real: { insumo: 9.5 } })
    await venta('bolillo', bolillo, 5, { cantidad: 4, real: { piezas: { cantidad: 4, costo: 2.25 } } })
    await venta('dona', dona, 12, { cantidad: 3 })

    // Categoría B (n.otraCategoriaId): costo del producto por peso, un movimiento sin costo (cae al estimado) y un artículo sin costo.
    const galleta = await producto('Galleta a granel', n.otraCategoriaId, { cost: 80 })
    const rol = await producto('Rol', n.otraCategoriaId, { cost: 7 })
    const especial = await producto('Especial', n.otraCategoriaId)
    await venta('galleta', galleta, 200, { kilos: 0.25 })
    await venta('rol', rol, 20, { real: { piezas: { cantidad: 1, costo: null } } })
    await venta('especial', especial, 30)

    // Pastelería: nada tiene costo (ni un costo real de $0).
    const pastel = await producto('Pastel', pasteleria)
    await venta('pastel', pastel, 300, { real: { insumo: 0 } })

    // Extras: los casos de la revisión de Codex. Neto 50 + 40 + 60 + 50 = 200.
    extras = (await prisma.menuCategory.create({ data: { venueId: n.venueId, name: `Extras ${s}`, slug: `ext-${s}` } as any })).id
    // a) Vale por área: 2 piezas a $6 (su reserva) + insumos de dos lotes, $3 + $4.50 (por la referencia de la reserva) = $19.50 real,
    //    aunque el producto cueste $100 hoy. Su cuenta cierra con un vale de inventario SIN líneas, como en producción.
    const pay = await producto('Pay del vale', extras, { cost: 100, inventario: InventoryMethod.QUANTITY })
    const vale = await prisma.areaTicket.create({
      data: {
        venueId: n.venueId,
        fulfillmentAreaId: areaId,
        fulfillmentModeSnapshot: FulfillmentMode.HOLD_UNTIL_PAID,
        code: `COS-${s}`,
        idempotencyKey: `cos-${s}`,
        status: AreaTicketStatus.PAID,
        sourceTerminalId: terminalId,
        subtotal: N(50),
        taxAmount: N(0),
        total: N(50),
        pricingSnapshotHash: '0'.repeat(64),
      },
    })
    const lineaDelVale = await prisma.areaTicketLine.create({
      data: {
        areaTicketId: vale.id,
        clientLineId: 'l1',
        productId: pay.id,
        productNameSnapshot: pay.nombre,
        quantity: N(2),
        unitPrice: N(25),
        taxAmount: N(0),
        total: N(50),
      },
    })
    await venta('pay', pay, 25, { cantidad: 2, areaTicketLineId: lineaDelVale.id })
    const inventarioPay = await prisma.inventory.create({ data: { productId: pay.id, venueId: n.venueId, currentStock: N(10) } })
    const salidaPiezas = await prisma.inventoryMovement.create({
      data: {
        inventoryId: inventarioPay.id,
        type: MovementType.SALE,
        quantity: N(-2),
        unitCost: N(6),
        previousStock: N(10),
        newStock: N(8),
        createdAt: DAY,
      },
    })
    const reservaBase = { venueId: n.venueId, areaTicketId: vale.id, areaTicketLineId: lineaDelVale.id, quantityBaseUnits: N(2) }
    await prisma.areaTicketInventoryReservation.create({
      data: {
        ...reservaBase,
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: inventarioPay.id,
        status: AreaTicketInventoryReservationStatus.CONSUMED,
        inventoryMovementId: salidaPiezas.id,
      },
    })
    const reservaInsumo = await prisma.areaTicketInventoryReservation.create({
      data: {
        ...reservaBase,
        inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
        inventoryId: rawMaterialId,
        status: AreaTicketInventoryReservationStatus.CONSUMED,
      },
    })
    for (const costo of [3, 4.5]) {
      await prisma.rawMaterialMovement.create({
        data: {
          rawMaterialId,
          venueId: n.venueId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-0.1),
          unit: Unit.KILOGRAM,
          previousStock: N(100),
          newStock: N(99.9),
          costImpact: N(-costo),
          reference: reservaInsumo.id,
          createdAt: DAY,
        },
      })
    }
    // b) Un renglón ligado a un producto de OTRA sucursal (con costo $50): sin costo, nunca el de la otra.
    const ajeno = await producto('Producto ajeno', otra.categoryId, { cost: 50, venueId: otra.venueId })
    await venta('ajeno', ajeno, 40)
    // c) Producto sin inventario ($20) con un extra que sí descontó $5: $5 real + $20 estimado.
    const conExtra = await producto('Café con extra', extras, { cost: 20 })
    await venta('extra', conExtra, 60, { real: { insumo: 5 } })
    // c2) Producto SIN costo con un extra que descontó $2: sin costo (no $28 de ganancia sobre $30 con sólo el extra).
    const teSinCosto = await producto('Té con extra', extras)
    await venta('te', teSinCosto, 30, { real: { insumo: 2 } })
    // d) Por peso con receta de $80 el kilo: 0.25 kg = $20 estimado, no $80.
    const granel = await producto('Pan a granel', extras, { receta: 80 })
    await venta('granel', granel, 200, { kilos: 0.25 })
  })

  afterAll(async () => {
    if (!n?.venueId) return
    const venueId = n.venueId
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.recipe.deleteMany({ where: { product: { venueId } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await n.limpiar()
    await otra?.limpiar()
  })

  const porCategoria = (incluirCosto: boolean) =>
    getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'category', incluirCosto })

  it('cada categoría trae su costo real + estimado, lo estimado aparte y los artículos sin costo', async () => {
    const r = await porCategoria(true)
    const fila = (prefijo: string) => r.items.find(i => i.productName.startsWith(prefijo))!
    // A: real 9.50 (insumo) + 9.00 (4 × 2.25) + estimado 12 (3 × receta 4). Neto 30 + 20 + 36 = 86.
    expect([
      cents(fila('Ropa').cost),
      cents(fila('Ropa').estimatedCost),
      fila('Ropa').itemsWithoutCost,
      cents(fila('Ropa').grossProfit),
    ]).toEqual([3050, 1200, 0, 5550])
    // B: estimado 20 (0.25 kg × 80) + 7 (movimiento sin costo → costo del producto); «Especial» sin costo. Neto 50 + 20 + 30 = 100.
    expect([
      cents(fila('Blusas').cost),
      cents(fila('Blusas').estimatedCost),
      fila('Blusas').itemsWithoutCost,
      cents(fila('Blusas').grossProfit),
    ]).toEqual([2700, 2700, 1, 4300])
    // B: la ganancia es sobre lo que SÍ tiene costo (50 + 20 = 70), no sobre las ventas de «Especial».
    expect(cents(fila('Blusas').netSalesWithCost)).toBe(7000)
    // Pastelería: nada con costo → null, no $0 con 100 % de margen.
    expect([fila('Pastelería').cost, fila('Pastelería').grossProfit, fila('Pastelería').itemsWithoutCost]).toEqual([null, null, 1])
    // Extras: real 19.50 (vale) + 5 (extra) y estimado 20 (producto del extra) + 20 (0.25 kg × 80). El ajeno cae en la categoría de
    // su producto y sale sin costo: es otro «sin costo» de los totales; el té, el de Extras.
    expect([
      cents(fila('Extras').cost),
      cents(fila('Extras').estimatedCost),
      fila('Extras').itemsWithoutCost,
      cents(fila('Extras').netSalesWithCost),
      cents(fila('Extras').grossProfit),
    ]).toEqual([6450, 4000, 1, 16000, 9550])
    expect(r.costIncluded).toBe(true)
    // Totales: costo 57.50 + 64.50; ventas con costo 156 + 160; la misma regla que cada renglón.
    expect([
      cents(r.totals.cost),
      cents(r.totals.estimatedCost),
      r.totals.itemsWithoutCost,
      cents(r.totals.netSalesWithCost),
      cents(r.totals.grossProfit),
    ]).toEqual([12200, 7900, 4, 31600, 19400])
  })

  it('por método de pago no trae costo: una cuenta pagada con dos métodos lo repetiría', async () => {
    const r = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'paymentMethod', incluirCosto: true })
    expect(r.costIncluded).toBeUndefined()
    expect(r.totals.cost).toBeUndefined()
  })

  it('sin pedirlo, el reporte es el de siempre: ni costo ni bandera', async () => {
    const r = await porCategoria(false)
    expect(r.costIncluded).toBeUndefined()
    expect(r.items.every(i => i.cost === undefined && i.grossProfit === undefined)).toBe(true)
    expect(r.totals.cost).toBeUndefined()
  })

  it('las ventas no cambian al pedir el costo, y el costo total es el mismo por producto y por marca', async () => {
    const [sin, con, producto, marca] = await Promise.all([
      porCategoria(false),
      porCategoria(true),
      getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, incluirCosto: true }),
      getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'brand', incluirCosto: true }),
    ])
    expect(con.items.map(i => [i.productName, cents(i.netSales), i.itemsSold])).toEqual(
      sin.items.map(i => [i.productName, cents(i.netSales), i.itemsSold]),
    )
    for (const otro of [producto, marca]) {
      expect([cents(otro.totals.cost), cents(otro.totals.estimatedCost), otro.totals.itemsWithoutCost]).toEqual([12200, 7900, 4])
    }
    // Por producto, la concha usa su costo real (9.50), no su receta de hoy (2 × 99).
    expect(cents(producto.items.find(i => i.productName === 'Concha')!.cost)).toBe(950)
  })
})
