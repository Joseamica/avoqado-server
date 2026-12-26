/**
 * 🔴 El costo de lo vendido sin existencia se corrige al reponerlo (hz:77bc0e80:D41, v6), contra PostgreSQL real y con los servicios de
 * verdad: la venta por receta que resta sin lotes, y cada camino por el que después entra ese insumo.
 *
 * En todos se revisa la misma igualdad, al centavo: costo de ventas + lo que valen los lotes − lo que se debe = lo que valió lo que entró.
 * Sin la corrección, vender 2 kg a $10 y reponerlos a $15 dejaba $10 fuera de los dos lados.
 */
import { randomUUID } from 'node:crypto'
import {
  AreaSettlementRoute,
  AreaTicketInventoryReservationMode,
  BatchStatus,
  FeatureCategory,
  FulfillmentMode,
  InterVenueTransferMode,
  InventoryMethod,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialMovementType,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { restockOrderItems } from '@/services/dashboard/inventoryRestock.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import { receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { adjustStock, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { deudaViva } from '@/services/inventory/deudaConValor'
import { applyCustomerReturnPosting, applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { deshacerProduccion, registrarProduccion } from '@/services/inventory/produccion.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { cancelAreaTicket, issueAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import { confirmStockCount, createStockCount, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'
import { closeShiftForVenue } from '@/services/tpv/shift.tpv.service'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const HORA = 3_600_000

describe('el costo de lo vendido sin existencia, al reponerlo (D41 v6)', () => {
  let orgId: string, staffId: string, featureId: string
  const venueIds: string[] = []
  let venueId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org D41 ${tag()}`, email: `d41-${tag()}@t.mx`, phone: '5555555555' } })).id
    staffId = (await prisma.staff.create({ data: { email: `d41-${tag()}@example.test`, firstName: 'Prueba', lastName: 'D41' } })).id
    featureId = (
      await prisma.feature.upsert({
        where: { code: 'INVENTORY_TRACKING' },
        update: {},
        create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
      })
    ).id
  })

  beforeEach(async () => {
    await ponerModoDeLotes(new Date(Date.now() - HORA))
    venueId = await negocio()
  })
  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !staffId || venueIds.length === 0) return
    const de = { venueId: { in: venueIds } }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: de })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: de } })
    await prisma.inventoryPosting.deleteMany({ where: de })
    await prisma.payment.deleteMany({ where: de })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: de })
    await prisma.areaTicketExternalSettlement.deleteMany({ where: de })
    await prisma.areaTicket.deleteMany({ where: de })
    await prisma.terminal.deleteMany({ where: de })
    await prisma.fulfillmentArea.deleteMany({ where: de })
    await prisma.venueAreaTicketSettings.deleteMany({ where: de })
    await prisma.stockCount.deleteMany({ where: de })
    await prisma.orderItem.deleteMany({ where: { order: de } })
    await prisma.order.deleteMany({ where: de })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: de } } })
    await prisma.recipe.deleteMany({ where: { product: de } })
    await prisma.lowStockAlert.deleteMany({ where: de })
    await prisma.stockBatch.deleteMany({ where: de })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: de } })
    await prisma.purchaseOrder.deleteMany({ where: de })
    await prisma.supplier.deleteMany({ where: de })
    await prisma.inventoryProductionRun.deleteMany({ where: de })
    await prisma.rawMaterial.deleteMany({ where: de })
    await prisma.product.deleteMany({ where: de })
    await prisma.menuCategory.deleteMany({ where: de })
    await prisma.activityLog.deleteMany({ where: de })
    await prisma.shift.deleteMany({ where: de })
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venueFeature.deleteMany({ where: de })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  async function negocio() {
    const v = await prisma.venue.create({
      data: { organizationId: orgId, name: `D41 ${tag()}`, slug: `d41-${tag()}`, status: 'ACTIVE', seatCapExempt: true },
    })
    venueIds.push(v.id)
    await encenderIvaPorProducto(v.id)
    await prisma.staffVenue.create({ data: { staffId, venueId: v.id, role: 'MANAGER', active: true } })
    await prisma.venueFeature.create({ data: { venueId: v.id, featureId, monthlyPrice: 0 } })
    return v.id
  }

  async function insumo(costo: string, o: { unidad?: Unit; saldo?: string; hechoAqui?: boolean; en?: string } = {}) {
    const unidad = o.unidad ?? Unit.KILOGRAM
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId: o.en ?? venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-${tag()}`,
          currentStock: N(o.saldo ?? 0),
          unit: unidad,
          unitType: unidad === Unit.KILOGRAM ? UnitType.WEIGHT : UnitType.VOLUME,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(costo),
          avgCostPerUnit: N(costo),
          producedInHouse: o.hechoAqui ?? false,
        },
      })
    ).id
  }
  /** El DUEÑO captura otro costo por unidad. */
  const costoNuevo = (rm: string, costo: string) =>
    prisma.rawMaterial.update({ where: { id: rm }, data: { costPerUnit: N(costo), avgCostPerUnit: N(costo) } })

  /** Igual, por el panel: además le pone el costo nuevo a lo que hay en existencia. */
  const corregirCosto = (rm: string, costo: string) => updateRawMaterial(venueId, rm, { costPerUnit: Number(costo) } as any, staffId)

  /** Lo que se hace en la cocina: una producción de un solo insumo. */
  async function producir(rm: string, quantity: number) {
    const { lastProductionRunId } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { lastProductionRunId: true } })
    const { runId } = await registrarProduccion(venueId, staffId, {
      idempotencyKey: randomUUID(),
      items: [{ rawMaterialId: rm, quantity, lastSeenProductionRunId: lastProductionRunId }],
    })
    const { batchId } = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { reference: `produccion:${runId}` } })
    return { runId, batchId: batchId! }
  }
  const caducar = async (batchId: string) => {
    await prisma.stockBatch.update({ where: { id: batchId }, data: { expirationDate: new Date(Date.now() - 60_000) } })
    await markExpiredBatches(venueId)
  }

  /** Vende un platillo que gasta `cantidad` del insumo, por el camino real de la venta. */
  async function vender(rm: string, cantidad: string, unidad: Unit = Unit.KILOGRAM) {
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `c-${tag()}`, availableDays: [] } })).id
    const producto = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Platillo ${tag()}`,
        sku: `SKU-${tag()}`,
        price: '100.00',
        taxRate: N(0),
        trackInventory: true,
        inventoryMethod: InventoryMethod.RECIPE,
        unit: Unit.PIECE,
      },
    })
    await prisma.recipe.create({
      data: {
        productId: producto.id,
        portionYield: 1,
        totalCost: N(1),
        lines: { create: [{ rawMaterialId: rm, quantity: N(cantidad), unit: unidad, isOptional: false }] },
      },
    })
    const orden = await prisma.order.create({
      data: { venueId, orderNumber: `D41-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const renglon = await prisma.orderItem.create({
      data: { orderId: orden.id, productId: producto.id, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const vale = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId,
        orderId: orden.id,
        items: [{ id: renglon.id, productId: producto.id, quantity: 1, modifiers: [] }],
      }),
    )
    return { orderId: orden.id, itemId: renglon.id, productId: producto.id, aplicar: () => applySalePosting(vale.id) }
  }
  async function vendida(rm: string, cantidad: string, unidad?: Unit) {
    const venta = await vender(rm, cantidad, unidad)
    await venta.aplicar()
    return venta
  }
  const cancelar = async (orderId: string) =>
    expect((await reverseSalePosting({ venueId, orderId, reason: 'prueba D41' })).outcome).toBe('REVERSED')

  /** Reembolso con «Reabastecer»: el vale del regreso y la reposición, como el panel. */
  async function reembolsar(venta: { orderId: string; itemId: string; productId: string }) {
    const pago = await prisma.payment.create({
      data: {
        venueId,
        orderId: venta.orderId,
        amount: N(-100),
        tipAmount: 0,
        netAmount: N(-100),
        feePercentage: 0,
        feeAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
      },
    })
    const regreso = await prisma.$transaction(tx =>
      anotarRegresoEnTx(tx, {
        venueId,
        orderId: venta.orderId,
        refundPaymentId: pago.id,
        motivo: 'Devolución: regresa al inventario',
        reponer: [{ orderItemId: venta.itemId, productId: venta.productId, cantidad: 1 }],
        noReponer: [],
      }),
    )
    await applyCustomerReturnPosting(regreso.postingId!, staffId)
    await restockOrderItems({ venueId, orderId: venta.orderId, items: regreso.recetas, refundPaymentId: pago.id, staffId })
  }

  /** Entra por un ajuste, al costo de hoy del insumo. */
  const ajustar = (rm: string, quantity: number) =>
    adjustStock(venueId, rm, { quantity, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba' } as any, staffId)

  async function compra(rm: string, pedido: string, precio: string, unidad: Unit = Unit.KILOGRAM) {
    const proveedor = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
    const total = N(pedido).mul(precio)
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId,
        supplierId: proveedor.id,
        orderNumber: `OC-${tag()}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: total,
        taxAmount: N(0),
        total,
        items: {
          create: [{ rawMaterialId: rm, quantityOrdered: N(pedido), quantityReceived: N(0), unit: unidad, unitPrice: N(precio), total }],
        },
      },
      select: { id: true, items: { select: { id: true } } },
    })
    return { id: oc.id, itemId: oc.items[0].id }
  }

  /** Otra sucursal manda `cantidad`, que valía `valor`: regresa con qué recibirla, junta o en partes. */
  async function traslado(rm: string, cantidad: string, valor: string) {
    const origen = await negocio()
    const costPerUnit = N(valor).div(cantidad).toDecimalPlaces(8)
    const deOrigen = await insumo(costPerUnit.toFixed(4), { en: origen, saldo: cantidad })
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: deOrigen,
        venueId: origen,
        batchNumber: `L-${tag()}`,
        initialQuantity: N(cantidad),
        remainingQuantity: N(cantidad),
        remainingValue: N(valor),
        unit: Unit.KILOGRAM,
        costPerUnit,
        receivedDate: new Date(),
        status: BatchStatus.ACTIVE,
      },
    })
    const items = [{ sourceRawMaterialId: deOrigen, destinationRawMaterialId: rm, quantity: cantidad }]
    const mode = InterVenueTransferMode.PUSH
    const t = await createInterVenueTransfer(origen, { mode, sourceVenueId: origen, destinationVenueId: venueId, items }, staffId)
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(origen, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: cantidad }] }, staffId)
    return (quantity: string) =>
      receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity }] }, staffId)
  }

  // ── lo que se lee ─────────────────────────────────────────────────────────

  const deuda = async (rm: string) => {
    const r = await prisma.rawMaterial.findUniqueOrThrow({
      where: { id: rm },
      select: { currentStock: true, negativeStockQuantity: true, negativeStockValue: true },
    })
    const viva = deudaViva(r.currentStock, r)
    // Lo guardado, sin el recorte de `deudaViva`: ese recorte es para versiones que conviven, no para tapar un olvido de aquí.
    expect([N(r.negativeStockQuantity ?? 0).toFixed(), N(r.negativeStockValue ?? 0).toFixed(2)]).toEqual([
      viva.cantidad.toFixed(),
      viva.valor.toFixed(2),
    ])
    return [viva.cantidad.toFixed(), viva.valor.toFixed(2)]
  }
  const correcciones = (rm: string) =>
    prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: rm, type: RawMaterialMovementType.USAGE, quantity: 0 },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    })
  /** Lo que cada corrección le sumó al costo de ventas. */
  const corregido = async (rm: string) =>
    (await correcciones(rm)).map(c =>
      N(c.costImpact ?? 0)
        .neg()
        .toFixed(2),
    )
  const costoDeVentas = async (v = venueId) =>
    N(await computePeriodCogsCents(v, new Date(Date.now() - HORA), new Date(Date.now() + HORA)))
      .div(100)
      .toFixed(2)
  /** Costo de ventas + lotes − lo que se debe = lo que valió todo lo que entró. */
  async function cuadra(entro: string, v = venueId) {
    const lotes = await prisma.stockBatch.aggregate({
      where: { venueId: v, status: { in: [BatchStatus.ACTIVE, BatchStatus.DEPLETED] } },
      _sum: { remainingValue: true },
    })
    let debe = N(0)
    for (const rm of await prisma.rawMaterial.findMany({ where: { venueId: v }, select: { id: true }, take: 20 })) {
      debe = debe.add((await deuda(rm.id))[1])
    }
    expect(
      N(await costoDeVentas(v))
        .add(lotes._sum.remainingValue ?? 0)
        .sub(debe)
        .toFixed(2),
    ).toBe(entro)
  }

  // ── la promesa ────────────────────────────────────────────────────────────

  it('🔴 un latte sin leche ($5) y la leche llega más cara ($6): el costo de ventas sube $1 y el Historial lo dice', async () => {
    const leche = await insumo('0.025', { unidad: Unit.MILLILITER })
    await vendida(leche, '200', Unit.MILLILITER)
    expect([await deuda(leche), await costoDeVentas()]).toEqual([['200', '5.00'], '5.00'])

    const oc = await compra(leche, '1', '30', Unit.LITER)
    await receivePurchaseOrder(
      venueId,
      oc.id,
      { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: oc.itemId, quantityReceived: 1 }] } as any,
      staffId,
    )

    const [c, ...otras] = await correcciones(leche)
    expect(otras).toHaveLength(0)
    expect(c).toMatchObject({
      batchId: null,
      postingLineId: null,
      unit: Unit.MILLILITER,
      reason: 'Corrección de costo: lo que salió sin existencia costó $6.00, no $5.00',
    })
    expect([N(c.costImpact!).toFixed(2), N(c.previousStock).toFixed(), N(c.newStock).toFixed()]).toEqual(['-1.00', '-200', '-200'])
    expect([await deuda(leche), await costoDeVentas()]).toEqual([['0', '0.00'], '6.00'])
    await cuadra('30.00')
  })

  it('la misma recepción repetida con su llave deja una sola corrección', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    const oc = await compra(rm, '3', '15')
    const llave = randomUUID()
    const recibir = () => receiveStock(oc.id, venueId, [{ itemId: oc.itemId, receivedQuantity: 3 }], staffId, llave)

    await recibir()
    await recibir()

    expect(await corregido(rm)).toEqual(['10.00'])
    await cuadra('45.00')
  })

  it('corregir lo recibido de una orden, más barato: el costo de ventas baja', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    const oc = await compra(rm, '3', '8')

    await updatePurchaseOrderItemStatus(
      venueId,
      oc.id,
      oc.itemId,
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 3 } as any,
      staffId,
    )

    expect([await corregido(rm), await deuda(rm)]).toEqual([['-4.00'], ['0', '0.00']])
    await cuadra('24.00')
  })

  it('un traslado que llega en dos partes corrige con cada una', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    const recibir = await traslado(rm, '3', '45')

    await recibir('1')
    expect([await corregido(rm), await deuda(rm)]).toEqual([['5.00'], ['1', '10.00']])
    await recibir('2')

    expect([await corregido(rm), await deuda(rm)]).toEqual([
      ['5.00', '5.00'],
      ['0', '0.00'],
    ])
    await cuadra('45.00')
  })

  it('un lote liberado que paga lo vendido mientras estaba retenido', async () => {
    const rm = await insumo('15')
    await ajustar(rm, 3)
    const [lote] = await prisma.stockBatch.findMany({ where: { rawMaterialId: rm }, select: { id: true }, take: 2 })
    await quarantineBatch(venueId, lote.id, 'prueba', staffId)
    await costoNuevo(rm, '10')
    await vendida(rm, '2')

    await releaseBatchFromQuarantine(venueId, lote.id, 'prueba', staffId)

    expect([await corregido(rm), await deuda(rm)]).toEqual([['10.00'], ['0', '0.00']])
    await cuadra('45.00')
  })

  it('una producción que repone lo vendido, y deshacerla vuelve a deberlo con su costo', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    await vendida(rm, '2')
    await costoNuevo(rm, '15')

    const corrida = await registrarProduccion(venueId, staffId, {
      idempotencyKey: randomUUID(),
      items: [{ rawMaterialId: rm, quantity: 5, lastSeenProductionRunId: null }],
    })
    expect([await corregido(rm), await deuda(rm)]).toEqual([['10.00'], ['0', '0.00']])
    await cuadra('75.00')

    await deshacerProduccion(venueId, staffId, corrida.runId)
    expect(await deuda(rm)).toEqual(['2', '30.00'])
  })

  it('$10 vendidos sin existencia que se pagan en tres entradas de $4: suman $2 exactos', async () => {
    const rm = await insumo('3.3333')
    await vendida(rm, '3')
    await costoNuevo(rm, '4')

    for (const kg of [1, 1, 1]) await ajustar(rm, kg)

    expect(await corregido(rm)).toEqual(['0.67', '0.66', '0.67'])
    await cuadra('12.00')
  })

  it('🔴 código r1 #1: una milésima que vale menos de medio centavo trae precio: la corrección no se perdona', async () => {
    const rm = await insumo('20')
    await vendida(rm, '0.003') // $0.06
    await costoNuevo(rm, '10')
    await ajustar(rm, 0.002) // $0.02
    await costoNuevo(rm, '4')
    await ajustar(rm, 1) // $4.00: de ahí, 0.001 kg valen $0.004

    expect([await corregido(rm), await deuda(rm)]).toEqual([
      ['-0.02', '-0.02'],
      ['0', '0.00'],
    ])
    await cuadra('4.02')
  })

  it('entra al mismo costo: no hay renglón de corrección', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    await ajustar(rm, 3)
    expect([await corregido(rm), await deuda(rm)]).toEqual([[], ['0', '0.00']])
    await cuadra('30.00')
  })

  it('lo que ya se debía antes de esta regla se paga primero y se queda como está', async () => {
    const rm = await insumo('10', { saldo: '-1' })
    await vendida(rm, '1')
    await costoNuevo(rm, '15')

    await ajustar(rm, 1)
    expect([await corregido(rm), await deuda(rm)]).toEqual([[], ['1', '10.00']])
    await ajustar(rm, 1)
    expect([await corregido(rm), await deuda(rm)]).toEqual([['5.00'], ['0', '0.00']])
  })

  // ── cancelar y reembolsar ─────────────────────────────────────────────────

  it.each([
    ['cancelar', (v: Awaited<ReturnType<typeof vender>>) => cancelar(v.orderId)],
    ['reembolsar y reabastecer', (v: Awaited<ReturnType<typeof vender>>) => reembolsar(v)],
  ])('%s la venta: antes de reponer no corrige; después, regresa al costo con que salió', async (_nombre, deshacer) => {
    const antes = await insumo('10')
    const primera = await vendida(antes, '2')
    await costoNuevo(antes, '15')
    await deshacer(primera)
    expect([await corregido(antes), await deuda(antes), await costoDeVentas()]).toEqual([[], ['0', '0.00'], '0.00'])
    await cuadra('0.00')

    const despues = await insumo('10')
    const segunda = await vendida(despues, '2')
    await costoNuevo(despues, '15')
    await ajustar(despues, 5)
    await deshacer(segunda)
    expect([await corregido(despues), await deuda(despues)]).toEqual([['10.00'], ['0', '0.00']])
    await cuadra('75.00')
  })

  it('dos ventas sin existencia a distinto costo y se cancela la primera: cuadra antes y después de reponer', async () => {
    const rm = await insumo('10')
    const primera = await vendida(rm, '2') // $20
    await costoNuevo(rm, '15')
    await vendida(rm, '1') // $15
    await cancelar(primera.orderId)
    expect(await deuda(rm)).toEqual(['1', '11.67'])
    await cuadra('0.00')

    await costoNuevo(rm, '12')
    await ajustar(rm, 1)
    expect(await costoDeVentas()).toBe('12.00')
    await cuadra('12.00')
  })

  it('🔴 plan r1 #1: una venta que salió sin costo y se cancela no crea costo, ni antes ni después de reponer', async () => {
    const antes = await insumo('0')
    const primera = await vendida(antes, '2')
    await costoNuevo(antes, '10')
    await cancelar(primera.orderId)
    expect(await costoDeVentas()).toBe('0.00')
    await cuadra('0.00')

    const despues = await insumo('0')
    const segunda = await vendida(despues, '2')
    await costoNuevo(despues, '10')
    await ajustar(despues, 5)
    expect(await corregido(despues)).toEqual(['20.00'])
    await cancelar(segunda.orderId)
    await cuadra('50.00')
  })

  it('se reembolsa la venta que salió a $0 y se sigue debiendo la de $25: el regreso vale $0 y cuadra', async () => {
    const rm = await insumo('0')
    const gratis = await vendida(rm, '1')
    await costoNuevo(rm, '25')
    await vendida(rm, '1')

    await reembolsar(gratis)

    expect([await corregido(rm), await deuda(rm)]).toEqual([['-12.50'], ['1', '12.50']])
    await cuadra('0.00')
  })

  // ── lo que se lee ─────────────────────────────────────────────────────────

  it('🔴 un mes sin ventas al que sólo le llega la corrección a la baja no la pierde', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    const haceUnMes = new Date(Date.now() - 30 * 24 * HORA)
    await prisma.rawMaterialMovement.updateMany({ where: { rawMaterialId: rm }, data: { createdAt: haceUnMes } })
    await costoNuevo(rm, '8')
    await ajustar(rm, 2)
    expect(await costoDeVentas()).toBe('-4.00')
  })

  it('el corte de la terminal no cuenta la corrección como un consumo más', async () => {
    const turno = await prisma.shift.create({ data: { venueId, staffId, startTime: new Date(Date.now() - HORA), status: 'OPEN' } })
    const rm = await insumo('10')
    await vendida(rm, '2')
    await costoNuevo(rm, '15')
    await ajustar(rm, 3)
    expect(await corregido(rm)).toHaveLength(1)

    await closeShiftForVenue(venueId, turno.id, {} as any, orgId)

    const { inventoryConsumed } = await prisma.shift.findUniqueOrThrow({ where: { id: turno.id }, select: { inventoryConsumed: true } })
    expect(inventoryConsumed).toEqual([expect.objectContaining({ rawMaterialId: rm, quantityConsumed: 2, movementsCount: 1 })])
  })

  it('un vale por área que se quedó sin existencia y se cancela: regresa al costo con que salió', async () => {
    const area = await prisma.fulfillmentArea.create({
      data: {
        venueId,
        name: `Área ${tag()}`,
        fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.EXTERNAL,
      },
    })
    const deviceUid = `d41-${tag()}`
    await prisma.terminal.create({
      data: {
        venueId,
        name: 'Emite',
        type: TerminalType.POS_ANDROID,
        status: TerminalStatus.ACTIVE,
        deviceUid,
        fulfillmentAreaId: area.id,
        canIssueAreaTickets: true,
      },
    })
    await prisma.venueAreaTicketSettings.create({
      data: {
        venueId,
        enabled: true,
        inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK,
        recordWasteOnCancel: false,
      },
    })
    const rm = await insumo('10')
    const { productId } = await vender(rm, '2')
    await ajustar(rm, 2)
    const vale = await issueAreaTicket(venueId, {
      idempotencyKey: `emite-${tag()}`,
      deviceUid,
      lines: [{ clientLineId: 'l1', productId, quantity: '1' }],
    })
    // El vale externo consume al emitir ($20); lo que se vende después sale sin existencia, a $15.
    await costoNuevo(rm, '15')
    await vendida(rm, '1')
    expect(await deuda(rm)).toEqual(['1', '15.00'])

    await cancelAreaTicket(venueId, vale.id, { idempotencyKey: `cancela-${tag()}`, deviceUid, reason: 'prueba' })

    expect([await corregido(rm), await deuda(rm)]).toEqual([['-5.00'], ['0', '0.00']])
  })

  it('un conteo que encuentra más paga lo que se debía', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    await costoNuevo(rm, '15')
    const conteo = await createStockCount(venueId, staffId, 'CYCLE', [], true, [rm])
    const linea = await prisma.stockCountItem.findFirstOrThrow({ where: { stockCountId: conteo.id }, select: { id: true } })
    await updateStockCount(conteo.id, venueId, [{ id: linea.id, counted: 3 }])
    await confirmStockCount(conteo.id, venueId, staffId)

    expect([await corregido(rm), await deuda(rm)]).toEqual([['10.00'], ['0', '0.00']])
    await cuadra('75.00')
  })

  it('una producción que se deshace cuando ya se tiró una parte: lo que falta se debe a lo que costó producirlo', async () => {
    const rm = await insumo('15', { hechoAqui: true })
    const corrida = await registrarProduccion(venueId, staffId, {
      idempotencyKey: randomUUID(),
      items: [{ rawMaterialId: rm, quantity: 5, lastSeenProductionRunId: null }],
    })
    await adjustStock(venueId, rm, { quantity: -2, type: RawMaterialMovementType.SPOILAGE, reason: 'se tiró' } as any, staffId)
    await costoNuevo(rm, '99')

    await deshacerProduccion(venueId, staffId, corrida.runId)

    expect(await deuda(rm)).toEqual(['2', '30.00'])
  })

  it('🔴 código r1 #2: al deshacer una producción, lo vendido se debe por los centavos con que salió del lote', async () => {
    const rm = await insumo('10.05', { hechoAqui: true })
    const corrida = await registrarProduccion(venueId, staffId, {
      idempotencyKey: randomUUID(),
      items: [{ rawMaterialId: rm, quantity: 0.3, lastSeenProductionRunId: null }],
    }) // $3.02
    await vendida(rm, '0.1')
    await vendida(rm, '0.1')
    expect(await costoDeVentas()).toBe('2.02')

    await deshacerProduccion(venueId, staffId, corrida.runId)
    expect(await deuda(rm)).toEqual(['0.2', '2.02'])
    await cuadra('0.00')

    await costoNuevo(rm, '10.10')
    await ajustar(rm, 0.2) // $2.02
    expect([await corregido(rm), await costoDeVentas()]).toEqual([[], '2.02'])
  })

  it('deshacer una producción que pagó lo que se debía, y otro lote cubre una parte: sólo se debe lo que falta', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    await vendida(rm, '1') // se deben $10
    const corrida = await registrarProduccion(venueId, staffId, {
      idempotencyKey: randomUUID(),
      items: [{ rawMaterialId: rm, quantity: 3, lastSeenProductionRunId: null }],
    }) // $30: $10 pagan la deuda y quedan $20 en el lote
    await vendida(rm, '1') // $10 del lote
    await costoNuevo(rm, '16')
    await ajustar(rm, 0.5) // otro lote, $8

    await deshacerProduccion(venueId, staffId, corrida.runId)

    // Salieron 2 kg de la corrida ($20); 0.5 los puso el otro lote, que valía $8 y no $5, y se deben 1.5 kg a $10.
    expect([await deuda(rm), await corregido(rm)]).toEqual([['1.5', '15.00'], ['3.00']])
    await cuadra('8.00')
  })

  it('🔴 código r2 #1: le cambian el costo a lo que queda y luego se deshace: lo vendido se debe a lo que costó al venderse', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    const { runId } = await producir(rm, 2)
    await vendida(rm, '1') // $10
    await corregirCosto(rm, '30') // el kilo que queda pasa a $30

    await deshacerProduccion(venueId, staffId, runId)
    expect(await deuda(rm)).toEqual(['1', '10.00'])
    await cuadra('0.00')
  })

  it('🔴 código r2 #2: un pedido se cancela con el lote retenido, se libera y se deshace: sólo se debe lo que sí se vendió', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    const { runId, batchId } = await producir(rm, 3)
    await vendida(rm, '1')
    const pedido = await vendida(rm, '1')
    await quarantineBatch(venueId, batchId, 'prueba', staffId)
    await cancelar(pedido.orderId)
    await releaseBatchFromQuarantine(venueId, batchId, 'prueba', staffId)

    await deshacerProduccion(venueId, staffId, runId)
    expect(await deuda(rm)).toEqual(['1', '10.00'])
    await cuadra('0.00')
  })

  it('🔴 código r2 #3: otra producción cubre lo que usó la que se deshace: la diferencia va al costo de lo vendido', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    await vendida(rm, '1')
    await vendida(rm, '1')
    const a = await producir(rm, 2) // paga los $20
    await costoNuevo(rm, '16')
    const b = await producir(rm, 1) // $16

    await deshacerProduccion(venueId, staffId, a.runId)
    // Un kilo lo puso la otra, que costó $16 y no $10; el otro se debe a $10.
    expect([await corregido(rm), await deuda(rm), await costoDeVentas()]).toEqual([['6.00'], ['1', '10.00'], '26.00'])
    await cuadra('16.00')

    await deshacerProduccion(venueId, staffId, b.runId)
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['2', '26.00'], '26.00'])
    await cuadra('0.00')

    await costoNuevo(rm, '10')
    await ajustar(rm, 2) // lo que de verdad costó: $20
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['0', '0.00'], '20.00'])
  })

  it('deshacer lo que usó $2.02 cuando otra producción de $10.05 el kilo lo cubre: no se pierde el centavo', async () => {
    const rm = await insumo('10.05', { hechoAqui: true })
    const a = await producir(rm, 0.3) // $3.02
    await vendida(rm, '0.1')
    await vendida(rm, '0.1')
    const b = await producir(rm, 0.1) // $1.01
    await deshacerProduccion(venueId, staffId, a.runId)
    await cuadra('1.01')
    await deshacerProduccion(venueId, staffId, b.runId)
    expect([(await deuda(rm))[0], await costoDeVentas()]).toEqual(['0.2', (await deuda(rm))[1]])
    await cuadra('0.00')
  })

  it('lo que quedaba ya caducó y se cancela una venta: al deshacer sólo se debe lo que se vendió de verdad', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    const { runId, batchId } = await producir(rm, 4)
    await vendida(rm, '2')
    const pedido = await vendida(rm, '1')
    await caducar(batchId)
    await cancelar(pedido.orderId) // regresa al lote caducado: no vuelve a la venta

    const r = await deshacerProduccion(venueId, staffId, runId)
    expect(r.items[0]).toEqual(expect.objectContaining({ quantity: '4', alreadyExpired: '2' }))
    expect(await deuda(rm)).toEqual(['2', '20.00'])
    await cuadra('0.00')
  })

  it.each([
    ['se canceló', (venta: Awaited<ReturnType<typeof vendida>>) => cancelar(venta.orderId)],
    ['se reembolsó', (venta: Awaited<ReturnType<typeof vendida>>) => reembolsar(venta)],
  ])(
    '🔴 código r3 #1: lo cubre un kilo que regresó en $0 porque la venta %s: no queda costo de ventas sin venta',
    async (_como, regresar) => {
      const rm = await insumo('0', { hechoAqui: true })
      const pedido = await vendida(rm, '1') // sin costo capturado
      await costoNuevo(rm, '10')
      const { runId } = await producir(rm, 1) // $10: corrige lo que salió
      await regresar(pedido) // regresa en $0

      await deshacerProduccion(venueId, staffId, runId)
      expect([await deuda(rm), await costoDeVentas()]).toEqual([['0', '0.00'], '0.00'])
      await cuadra('0.00')
    },
  )

  it('🔴 código r6 #1: y si después el DUEÑO vuelve a poner el costo en $0, lo que regresó en $0 sigue valiendo eso', async () => {
    const rm = await insumo('0', { hechoAqui: true })
    const pedido = await vendida(rm, '1')
    await corregirCosto(rm, '10')
    const { runId } = await producir(rm, 1) // $10: corrige lo que salió
    await cancelar(pedido.orderId) // regresa en $0
    await corregirCosto(rm, '0')

    await deshacerProduccion(venueId, staffId, runId)
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['0', '0.00'], '0.00'])
    await cuadra('0.00')
  })

  it('🔴 código r3 #1: lo cubre un lote al que el redondeo dejó en $0.00: sólo cuesta lo que de verdad entró', async () => {
    const rm = await insumo('0.37', { hechoAqui: true })
    const a = await producir(rm, 0.02) // $0.01
    await vendida(rm, '0.02')
    await producir(rm, 0.04) // $0.01
    await vendida(rm, '0.02')

    await deshacerProduccion(venueId, staffId, a.runId)
    expect(await costoDeVentas()).toBe('0.01')
    await cuadra('0.01')
  })

  it.each([
    ['la fecha del lote vence entre deshacer y cancelar', false],
    ['el lote ya había caducado con piezas al deshacerla', true],
  ])('🔴 código r3 #2: cancelar una venta de una producción deshecha regresa la pieza a la venta (%s)', async (_caso, antes) => {
    const rm = await insumo('10', { hechoAqui: true })
    const { runId, batchId } = await producir(rm, antes ? 3 : 1)
    const pedido = await vendida(rm, '1')
    if (antes) await caducar(batchId)
    await deshacerProduccion(venueId, staffId, runId)
    if (!antes) await prisma.stockBatch.update({ where: { id: batchId }, data: { expirationDate: new Date(Date.now() - 60_000) } })

    await cancelar(pedido.orderId)
    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
    expect([currentStock.toString(), await deuda(rm), await costoDeVentas()]).toEqual(['0', ['0', '0.00'], '0.00'])
    await cuadra('0.00')
  })

  it('🔴 código r3 #2: con otra producción que la cubrió, lo que regresa se puede vender', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    const a = await producir(rm, 1)
    const pedido = await vendida(rm, '1')
    await costoNuevo(rm, '16')
    await producir(rm, 1)
    await deshacerProduccion(venueId, staffId, a.runId) // la cubre la de $16
    await prisma.stockBatch.update({ where: { id: a.batchId }, data: { expirationDate: new Date(Date.now() - 60_000) } })

    await cancelar(pedido.orderId)
    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
    // Igual que sin haber registrado la primera: regresa a los $10 con que salió y los $6 siguen en el costo de lo vendido.
    expect([currentStock.toString(), await costoDeVentas()]).toEqual(['1', '6.00'])
    await cuadra('16.00')
    await vendida(rm, '1')
    expect(await deuda(rm)).toEqual(['0', '0.00'])
  })

  it('🔴 código r4 #1: cancelar y deshacer al mismo tiempo: la pieza no se queda en el lote de una producción que ya no existe', async () => {
    const espera = (ms: number) => new Promise<void>(listo => setTimeout(listo, ms))
    const rm = await insumo('10', { hechoAqui: true })
    const { runId, batchId } = await producir(rm, 1)
    const pedido = await vendida(rm, '1')
    await prisma.stockBatch.update({ where: { id: batchId }, data: { expirationDate: new Date(Date.now() - 60_000) } })

    // Otra conexión tiene el lote, así que la cancelación llega hasta él y espera ahí mientras el DUEÑO deshace.
    let soltar!: () => void
    const suelta = new Promise<void>(listo => (soltar = listo))
    const [otra, tomado] = await new Promise<[Promise<void>, true]>(listo => {
      const tx = prisma.$transaction(
        async t => {
          await t.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${batchId} FOR UPDATE`
          setImmediate(() => listo([tx, true]))
          await suelta
        },
        { timeout: 20_000 },
      )
    })
    expect(tomado).toBe(true)
    const cancelacion = cancelar(pedido.orderId)
    await espera(400)
    const deshecha = deshacerProduccion(venueId, staffId, runId)
    await Promise.race([deshecha, espera(400)])
    soltar()
    await Promise.all([otra, cancelacion, deshecha])

    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
    expect([currentStock.toString(), await deuda(rm), await costoDeVentas()]).toEqual(['0', ['0', '0.00'], '0.00'])
    await cuadra('0.00')
  })

  it('🔴 código r4 #2: un lote sin costo que RECIBIÓ una cancelación sigue sin costo: lo vendido conserva el suyo', async () => {
    const rm = await insumo('5', { hechoAqui: true })
    const a = await producir(rm, 2)
    await vendida(rm, '2') // $10
    await costoNuevo(rm, '0')
    await producir(rm, 2) // sin costo capturado
    await cancelar((await vendida(rm, '1')).orderId)

    await deshacerProduccion(venueId, staffId, a.runId)
    expect([await costoDeVentas(), await deuda(rm), await corregido(rm)]).toEqual(['10.00', ['0', '0.00'], []])
  })

  it('🔴 código r4 #2: retener y liberar lo que regresó en $0 no deja costo de ventas sin venta', async () => {
    const rm = await insumo('0', { hechoAqui: true })
    const pedido = await vendida(rm, '1') // sin costo capturado
    await costoNuevo(rm, '10')
    const { runId } = await producir(rm, 1) // $10: corrige lo que salió
    await cancelar(pedido.orderId)
    const regreso = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: rm, status: BatchStatus.ACTIVE } })
    await quarantineBatch(venueId, regreso.id, 'prueba', staffId)
    await deshacerProduccion(venueId, staffId, runId)
    expect(await deuda(rm)).toEqual(['1', '10.00'])

    await releaseBatchFromQuarantine(venueId, regreso.id, 'prueba', staffId)
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['0', '0.00'], '0.00'])
    await cuadra('0.00')
  })

  it('🔴 una producción sin costo que pagó lo que se debía y se deshace: se vuelve a deber lo que ya se había anotado', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    await vendida(rm, '1') // $10
    await costoNuevo(rm, '0')
    const { runId } = await producir(rm, 1)
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['0', '0.00'], '10.00'])

    await deshacerProduccion(venueId, staffId, runId)
    expect(await deuda(rm)).toEqual(['1', '10.00'])
    await costoNuevo(rm, '15')
    await ajustar(rm, 1)
    expect(await costoDeVentas()).toBe('15.00') // y no $25
    await cuadra('15.00')
  })

  it('🔴 y si cubrió lo que usó otra producción deshecha, igual', async () => {
    const rm = await insumo('5', { hechoAqui: true })
    const a = await producir(rm, 2)
    await vendida(rm, '2') // $10
    await costoNuevo(rm, '0')
    const b = await producir(rm, 2)
    await deshacerProduccion(venueId, staffId, a.runId)
    await deshacerProduccion(venueId, staffId, b.runId)
    expect([await deuda(rm), await costoDeVentas()]).toEqual([['2', '10.00'], '10.00'])
    await cuadra('0.00')
  })

  it.each([
    ['junto', ['0.03']],
    ['en tres partes, y a una le tocan $0.00', ['0.01', '0.01', '0.01']],
  ])('🔴 código r5 #1: un traslado de $0.02 que llega %s deja el mismo costo de ventas', async (_caso, partes) => {
    const rm = await insumo('100')
    await vendida(rm, '0.03') // $3.00
    const recibir = await traslado(rm, '0.03', '0.02')
    for (const parte of partes) await recibir(parte)
    expect([await costoDeVentas(), await deuda(rm)]).toEqual(['0.02', ['0', '0.00']])
    await cuadra('0.02')
  })

  it('🔴 código r5 #2: a un lote sin costo se lo capturan después: ya trae precio, aunque el redondeo lo deje en $0.00', async () => {
    const rm = await insumo('10', { hechoAqui: true })
    const a = await producir(rm, 1)
    await vendida(rm, '1') // $10
    await corregirCosto(rm, '0')
    await producir(rm, 0.04)
    await corregirCosto(rm, '0.37') // $0.01
    await vendida(rm, '0.02') // $0.01
    await cancelar((await vendida(rm, '0.02')).orderId) // $0.00

    await deshacerProduccion(venueId, staffId, a.runId)
    // 0.02 kg los cubre ese lote ($0.20 anotados que valen $0.00) y lo demás se debe.
    expect([await costoDeVentas(), await deuda(rm)]).toEqual(['9.81', ['0.98', '9.80']])
  })

  it('🔴 código r5 #3: un ajuste a $0 con la referencia de un cobro cualquiera no es una devolución: sigue sin precio', async () => {
    const rm = await insumo('0')
    const orden = { venueId, orderNumber: `D41-${tag()}`, subtotal: N(9), taxAmount: N(0), total: N(9) }
    const { id: orderId } = await prisma.order.create({ data: orden })
    const importes = { amount: N(9), tipAmount: 0, netAmount: N(9), feePercentage: 0, feeAmount: 0 }
    const cobro = await prisma.payment.create({ data: { venueId, orderId, ...importes, method: 'CASH', status: 'COMPLETED' } })
    const datos = { quantity: 1, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba', reference: cobro.id }
    await adjustStock(venueId, rm, datos as any, staffId)
    const { id } = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: rm } })
    await quarantineBatch(venueId, id, 'prueba', staffId)
    await costoNuevo(rm, '10')
    await vendida(rm, '1') // $10

    await releaseBatchFromQuarantine(venueId, id, 'prueba', staffId)
    expect([await costoDeVentas(), await deuda(rm)]).toEqual(['10.00', ['0', '0.00']])
  })

  it('🔴 código r5 #4: lo que pasa de un millón también se anota: deshacer se niega sin cambiar nada', async () => {
    const rm = await insumo('600000', { hechoAqui: true })
    await vendida(rm, '1')
    await vendida(rm, '1')
    await costoNuevo(rm, '0')
    const { runId } = await producir(rm, 2)
    expect(await costoDeVentas()).toBe('1200000.00')

    await expect(deshacerProduccion(venueId, staffId, runId)).rejects.toThrow()
    expect([await costoDeVentas(), await deuda(rm)]).toEqual(['1200000.00', ['0', '0.00']])
  })

  it('🔴 una corrección de más de un millón va en dos renglones y cuadra', async () => {
    const rm = await insumo('600000')
    await vendida(rm, '1')
    await vendida(rm, '1')
    await costoNuevo(rm, '1')
    await ajustar(rm, 2)
    expect([await costoDeVentas(), await corregido(rm)]).toEqual(['2.00', ['-999999.99', '-199998.01']])
    await cuadra('2.00')
  })

  const QUE_PASA =
    'vender vender vender vender producir producir producir cancelar devolver costo costo retener liberar caducar ajustar merma deshacer'.split(
      ' ',
    )
  /**
   * La familia completa (código r2): se cocina, se vende, se cancela, se devuelve, se corrige el costo, se retiene, se libera, caduca, se
   * ajusta, se tira y se deshace en
   * cualquier orden. En cada paso, lo que sumaron los movimientos es lo que valen los lotes menos lo que se debe; y con TODO deshecho
   * queda como si nunca se hubiera cocinado: el costo de ventas, lo que hay y lo que se debe cuadran con lo que entró por otro lado. Cada
   * deshacer se compara además, dato por dato, con lo que da calcularlo aparte (código r4): sumar bien no prueba que quede en su lugar.
   * `D41_AZAR=400` para más vueltas.
   */
  it('al azar: deshacer producciones deja todo como si nunca se hubieran hecho', async () => {
    const vueltas = Number(process.env.D41_AZAR ?? 12)
    for (let semilla = 1; semilla <= vueltas; semilla++) {
      let x = semilla * 7919
      const azar = (n: number) => (x = (x * 48271) % 2147483647) % n
      const uno = <T>(de: T[]) => de[azar(de.length)]
      venueId = await negocio()
      const rm = await insumo(uno(['10', '10.05', '3.3333', '0.37', '0']), { hechoAqui: true })
      const pasos: string[] = []
      const ventas: Array<Awaited<ReturnType<typeof vendida>> & { kg: string }> = []
      const corridas: Array<{ runId: string; batchId: string; kg: number }> = []
      const deCorridas: string[] = []
      /** Los lotes a los que les falta su precio: entraron en $0 o se lo dejaron en $0. Lo sabe la prueba, no se lo pregunta al código. */
      const sinPrecio = new Set<string>()
      const anotaSiNoTraePrecio = async () => {
        const { costPerUnit } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { costPerUnit: true } })
        const { id } = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: rm }, orderBy: { createdAt: 'desc' } })
        if (costPerUnit.isZero()) sinPrecio.add(id)
      }
      /** Lo que no es de una producción y por eso no se deshace: ajustes y mermas (lo corregido de otros lotes se suma al final). */
      let suyo = N(0)
      let kilos = N(0)
      const sumarLoSuyo = async (desde: Date, where: Prisma.RawMaterialMovementWhereInput) => {
        const { _sum } = await prisma.rawMaterialMovement.aggregate({
          where: { rawMaterialId: rm, createdAt: { gte: desde }, ...where },
          _sum: { costImpact: true },
        })
        suyo = suyo.add(_sum.costImpact ?? 0)
      }
      const cuadraElInsumo = async () => {
        const [movs, lotes, { currentStock }] = [
          await prisma.rawMaterialMovement.aggregate({ where: { rawMaterialId: rm }, _sum: { costImpact: true } }),
          await prisma.stockBatch.aggregate({
            where: { rawMaterialId: rm, status: { in: [BatchStatus.ACTIVE, BatchStatus.DEPLETED] } },
            _sum: { remainingValue: true, remainingQuantity: true },
          }),
          await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } }),
        ]
        const [kg, debe] = await deuda(rm)
        const caso = `${semilla}: ${pasos.join(' · ')}`
        expect({ caso, suma: N(movs._sum.costImpact ?? 0).toFixed(2), hay: currentStock.toFixed(3), debe: N(kg).toFixed(3) }).toEqual({
          caso,
          suma: N(lotes._sum.remainingValue ?? 0)
            .sub(debe)
            .toFixed(2),
          hay: N(lotes._sum.remainingQuantity ?? 0)
            .sub(kg)
            .toFixed(3),
          debe: Prisma.Decimal.max(currentStock.neg(), 0).toFixed(3),
        })
      }
      const comoEsta = async () => {
        const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
        const [kg, debe] = await deuda(rm)
        return { hay: currentStock, kg: N(kg), debe: N(debe), costo: N(await costoDeVentas()) }
      }
      /** Lo que tiene que dejar deshacer `c`: lo que ya no está en su lote lo cubren los demás, del más viejo al más nuevo, y el resto se debe. */
      const loQueDebeQuedar = async (c: (typeof corridas)[number]) => {
        const antes = await comoEsta()
        const suLote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: c.batchId }, omit: { remainingValue: false } })
        const { _sum } = await prisma.rawMaterialMovement.aggregate({
          where: { batchId: c.batchId, OR: [{ reference: `produccion:${c.runId}` }, { type: 'ADJUSTMENT', quantity: 0 }] },
          _sum: { costImpact: true },
        })
        let falta = N(c.kg).sub(suLote.remainingQuantity)
        let anotado = N(_sum.costImpact ?? 0).sub(suLote.remainingValue ?? 0)
        const otros = await prisma.stockBatch.findMany({
          where: { rawMaterialId: rm, status: BatchStatus.ACTIVE, id: { not: c.batchId } },
          orderBy: [{ receivedDate: 'asc' }, { id: 'asc' }],
          omit: { remainingValue: false },
          take: 50,
        })
        for (const o of otros) {
          if (falta.isZero()) break
          const q = Prisma.Decimal.min(falta, o.remainingQuantity)
          const parte = anotado.mul(q).div(falta)
          const vale = N(o.remainingValue ?? 0)
            .mul(q)
            .div(o.remainingQuantity)
          if (!(sinPrecio.has(o.id) && o.remainingValue?.isZero())) antes.costo = antes.costo.add(vale).sub(parte)
          ;[falta, anotado] = [falta.sub(q), anotado.sub(parte)]
        }
        return {
          hay: antes.hay.sub(c.kg).add(suLote.status === BatchStatus.EXPIRED ? suLote.remainingQuantity : 0),
          kg: antes.kg.add(falta),
          debe: antes.debe.add(falta.isZero() ? 0 : anotado),
          costo: antes.costo,
        }
      }
      const deshacerUna = async () => {
        const [c] = corridas.splice(azar(corridas.length), 1)
        const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: c.batchId } })
        if (lote.status === BatchStatus.QUARANTINED) await releaseBatchFromQuarantine(venueId, c.batchId, 'prueba', staffId)
        pasos.push('deshacer')
        const esperado = await loQueDebeQuedar(c)
        await deshacerProduccion(venueId, staffId, c.runId)
        const quedo = await comoEsta()
        const caso = `${semilla}: ${pasos.join(' · ')} → ${JSON.stringify(quedo)} y no ${JSON.stringify(esperado)}`
        // Los kilos, exactos; el dinero, con dos centavos de margen: aquí no se redondea lote por lote.
        const cerca = (a: Prisma.Decimal, b: Prisma.Decimal) => a.sub(b).abs().lessThanOrEqualTo('0.02')
        expect({
          caso,
          bien:
            quedo.hay.equals(esperado.hay) &&
            quedo.kg.equals(esperado.kg) &&
            cerca(quedo.debe, esperado.debe) &&
            cerca(quedo.costo, esperado.costo),
        }).toEqual({ caso, bien: true })
        // La fecha del lote vence después de deshacerla, con o sin piezas: ya no cambia nada.
        if (azar(2)) await prisma.stockBatch.update({ where: { id: c.batchId }, data: { expirationDate: new Date(Date.now() - 60_000) } })
      }

      for (let i = 0; i < 14; i++) {
        const que = uno(QUE_PASA)
        const lote = corridas.length ? await prisma.stockBatch.findUnique({ where: { id: uno(corridas).batchId } }) : null
        // Se retiene y se libera cualquiera: también lo que regresó de una venta y lo que entró por un ajuste (código r4).
        const deEstos = (status: BatchStatus) =>
          prisma.stockBatch.findMany({
            where: { rawMaterialId: rm, status },
            orderBy: { id: 'asc' },
            omit: { remainingValue: false },
            take: 50,
          })
        if (que === 'vender') {
          const kg = uno(['0.02', '0.1', '0.25', '1', '1.333'])
          pasos.push(`vender ${kg}`)
          ventas.push({ ...(await vendida(rm, kg)), kg })
        } else if (que === 'producir') {
          const kg = uno([0.04, 0.3, 1, 2, 3.7])
          pasos.push(`producir ${kg}`)
          corridas.push({ ...(await producir(rm, kg)), kg })
          deCorridas.push(corridas[corridas.length - 1].batchId)
          await anotaSiNoTraePrecio()
        } else if (que === 'cancelar' && ventas.length) {
          pasos.push('cancelar')
          await cancelar(ventas.splice(azar(ventas.length), 1)[0].orderId)
        } else if (que === 'devolver' && ventas.length) {
          pasos.push('devolver')
          await reembolsar(ventas.splice(azar(ventas.length), 1)[0])
        } else if (que === 'costo') {
          const costo = uno(['10.05', '16', '30', '0.37', '0'])
          pasos.push(`costo ${costo}`)
          // Lo que hay en venta (aquí nada viene de una orden ni de otra sucursal) pasa a valer eso: con precio, o sin él si es $0. Lo que
          // ya valía $0 no pierde nada: un regreso en $0 sigue valiendo eso (código r6 #1).
          for (const { id, remainingValue } of await deEstos(BatchStatus.ACTIVE)) {
            if (costo !== '0') sinPrecio.delete(id)
            else if (!remainingValue?.isZero()) sinPrecio.add(id)
          }
          await corregirCosto(rm, costo)
        } else if (que === 'ajustar') {
          const kg = uno([0.25, 1])
          pasos.push(`ajustar ${kg}`)
          const desde = new Date()
          await ajustar(rm, kg)
          kilos = kilos.add(kg)
          await sumarLoSuyo(desde, { type: 'ADJUSTMENT', quantity: { gt: 0 } })
          await anotaSiNoTraePrecio()
        } else if (que === 'merma') {
          const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
          if (currentStock.lessThan(0.1)) continue
          pasos.push('merma 0.1')
          const desde = new Date()
          await adjustStock(venueId, rm, { quantity: -0.1, type: RawMaterialMovementType.SPOILAGE, reason: 'prueba' } as any, staffId)
          kilos = kilos.sub(0.1)
          await sumarLoSuyo(desde, { type: 'SPOILAGE' })
        } else if (que === 'retener' && (await deEstos(BatchStatus.ACTIVE)).length) {
          pasos.push('retener')
          await quarantineBatch(venueId, uno(await deEstos(BatchStatus.ACTIVE)).id, 'prueba', staffId)
        } else if (que === 'liberar' && (await deEstos(BatchStatus.QUARANTINED)).length) {
          pasos.push('liberar')
          await releaseBatchFromQuarantine(venueId, uno(await deEstos(BatchStatus.QUARANTINED)).id, 'prueba', staffId)
        } else if (que === 'caducar' && lote?.status === BatchStatus.ACTIVE) {
          pasos.push('caducar')
          await caducar(lote.id)
        } else if (que === 'deshacer' && corridas.length) await deshacerUna()
        else continue
        await cuadraElInsumo()
      }
      while (corridas.length) {
        await deshacerUna()
        await cuadraElInsumo()
      }
      for (const { id } of await prisma.stockBatch.findMany({ where: { rawMaterialId: rm, status: BatchStatus.QUARANTINED }, take: 50 })) {
        pasos.push('liberar')
        await releaseBatchFromQuarantine(venueId, id, 'prueba', staffId)
        await cuadraElInsumo()
      }

      const alFinal = async () => {
        const [, debe] = await deuda(rm)
        const lotes = await prisma.stockBatch.aggregate({
          where: { rawMaterialId: rm, status: BatchStatus.ACTIVE },
          _sum: { remainingValue: true },
        })
        const cuadre = N(await costoDeVentas())
          .add(lotes._sum.remainingValue ?? 0)
          .sub(debe)
        const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })
        const caso = `${semilla}: ${pasos.join(' · ')}`
        const corregidoDeOtros = await prisma.rawMaterialMovement.aggregate({
          where: { rawMaterialId: rm, type: 'ADJUSTMENT', quantity: 0, batchId: { notIn: deCorridas } },
          _sum: { costImpact: true },
        })
        const vendido = ventas.reduce((kg, v) => kg.add(v.kg), N(0))
        expect({ caso, saldo: currentStock.toFixed(3), cuadre: cuadre.toFixed(2) }).toEqual({
          caso,
          saldo: kilos.sub(vendido).toFixed(3),
          cuadre: suyo.add(corregidoDeOtros._sum.costImpact ?? 0).toFixed(2),
        })
      }
      await alFinal()
      while (ventas.length) {
        pasos.push('cancelar')
        await cancelar(ventas.splice(azar(ventas.length), 1)[0].orderId)
        await cuadraElInsumo()
      }
      await alFinal()
    }
  }, 600_000)

  it('🔴 código r1 #4: «Uso» no puede sumar existencia: se rechaza y no escribe nada', async () => {
    const rm = await insumo('10')
    await vendida(rm, '1')
    const antes = await prisma.rawMaterialMovement.count({ where: { rawMaterialId: rm } })

    await expect(
      adjustStock(venueId, rm, { quantity: 1, type: RawMaterialMovementType.USAGE, reason: 'prueba' } as any, staffId),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Uso»') })

    expect([await prisma.rawMaterialMovement.count({ where: { rawMaterialId: rm } }), await deuda(rm)]).toEqual([antes, ['1', '10.00']])
    // Restar con «Uso» sigue igual.
    await ajustar(rm, 3)
    await adjustStock(venueId, rm, { quantity: -1, type: RawMaterialMovementType.USAGE, reason: 'prueba' } as any, staffId)
    expect(await costoDeVentas()).toBe('20.00')
    await cuadra('30.00')
  })

  // ── dos a la vez ──────────────────────────────────────────────────────────

  it('dos ventas sin existencia y una entrada al mismo tiempo: no se pierde ninguna y cuadra', async () => {
    const rm = await insumo('10')
    const [a, b] = [await vender(rm, '1'), await vender(rm, '2')]
    await Promise.all([a.aplicar(), b.aplicar()])
    expect(await deuda(rm)).toEqual(['3', '30.00'])

    await costoNuevo(rm, '15')
    const c = await vender(rm, '1')
    await Promise.all([c.aplicar(), ajustar(rm, 2)])
    await ajustar(rm, 3)
    expect(await deuda(rm)).toEqual(['0', '0.00'])
    await cuadra('75.00')
  })

  it('la base aborta por un choque justo al escribir la corrección y la entrada se repite: queda una sola', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    await costoNuevo(rm, '15')
    // La secuencia no se deshace con la transacción: sólo el primer intento choca.
    await prisma.$executeRawUnsafe('CREATE SEQUENCE d41_choque')
    await prisma.$executeRawUnsafe(`CREATE FUNCTION d41_choca() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."rawMaterialId" = '${rm}' AND NEW.type = 'USAGE' AND NEW.quantity = 0 AND nextval('d41_choque') = 1 THEN
        RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
      END IF;
      RETURN NEW; END $$`)
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER d41_choca BEFORE INSERT ON "RawMaterialMovement" FOR EACH ROW EXECUTE FUNCTION d41_choca()',
    )
    try {
      await ajustar(rm, 3)
      const [{ intentos }] = await prisma.$queryRaw<Array<{ intentos: bigint }>>`SELECT last_value AS intentos FROM d41_choque`
      expect(Number(intentos)).toBe(2)
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER d41_choca ON "RawMaterialMovement"')
      await prisma.$executeRawUnsafe('DROP FUNCTION d41_choca()')
      await prisma.$executeRawUnsafe('DROP SEQUENCE d41_choque')
    }
    expect([await corregido(rm), await deuda(rm)]).toEqual([['10.00'], ['0', '0.00']])
    await cuadra('45.00')
  })

  // ── lo que no cambia ──────────────────────────────────────────────────────

  it('con los lotes con importe apagados, todo igual que siempre', async () => {
    await ponerModoDeLotes(null)
    const rm = await insumo('10')
    await vendida(rm, '2')
    await costoNuevo(rm, '15')
    await ajustar(rm, 3)
    expect(await corregido(rm)).toEqual([])
    const fila = await prisma.rawMaterial.findUniqueOrThrow({
      where: { id: rm },
      select: { negativeStockQuantity: true, negativeStockValue: true },
    })
    expect(fila).toEqual({ negativeStockQuantity: null, negativeStockValue: null })
  })

  it('ninguna respuesta trae las dos columnas nuevas', async () => {
    const rm = await insumo('10')
    await vendida(rm, '2')
    const directo = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })
    const anidado = await prisma.recipeLine.findFirstOrThrow({ where: { rawMaterialId: rm }, include: { rawMaterial: true } })
    for (const fila of [directo, anidado.rawMaterial]) expect(Object.keys(fila).filter(k => k.startsWith('negativeStock'))).toEqual([])
  })
})
