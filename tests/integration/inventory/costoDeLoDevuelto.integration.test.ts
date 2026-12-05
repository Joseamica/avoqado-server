/**
 * Lo que regresa al almacén por un reembolso con «Reabastecer» deja de ser costo de ventas (hz:fadcb147:D30).
 *
 * 🔴 POR QUÉ EXISTE: el costo de ventas sólo restaba lo que devolvía una CANCELACIÓN. Una pieza (o los insumos de un platillo)
 * que el cliente devolvía y volvía al estante se seguía contando como costo: la utilidad bruta, el ISR estimado y la póliza
 * salían de más.
 *
 * La regla: el regreso resta en el periodo en que REGRESA (como el reembolso resta ingreso en el suyo) y al costo con el que
 * SALIÓ en esa venta, nunca al de hoy. Una venta devuelta completa suma $0 entre los dos meses.
 *
 * Contra PostgreSQL real y con los escritores reales del regreso (el vale CUSTOMER_RETURN de piezas y `restockItem` de recetas):
 * lo que se prueba es que la consulta llegue del regreso a su reembolso, de ahí a su venta y a la salida que revierte.
 */
import {
  AreaSettlementRoute,
  AreaTicketInventoryTarget,
  AreaTicketStatus,
  BatchStatus,
  FulfillmentMode,
  MovementType,
  Prisma,
  RawMaterialMovementType,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { applyCustomerReturnPosting, createCustomerReturnPostingInTx, NO_REPONER } from '@/services/inventory/inventoryPosting.service'
import { restockItem } from '@/services/dashboard/inventoryRestock.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { adjustStock as ajustarInsumoPorLaApi } from '@/controllers/dashboard/inventory/rawMaterial.controller'
import { deductStockFIFO } from '@/services/dashboard/fifoBatch.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60000)

const N = (v: string | number) => new Prisma.Decimal(v)
const HORA = 60 * 60 * 1000
const DIA = 24 * HORA

describe('costo de lo que regresa al almacén por un reembolso (hz:fadcb147:D30)', () => {
  let venueId: string, orgId: string
  let piezaId: string, inventoryId: string, platilloId: string, rawMaterialId: string, loteDe50: string
  let areaId: string, terminalId: string
  let n = 0

  const ahora = Date.now()
  const estePeriodo = { from: new Date(ahora - HORA), to: new Date(ahora + HORA) }
  const mesPasado = { from: new Date(ahora - 45 * DIA), to: new Date(ahora - 35 * DIA) }
  const costo = (periodo = estePeriodo) => computePeriodCogsCents(venueId, periodo.from, periodo.to)

  const pedido = async () =>
    (
      await prisma.order.create({
        data: { venueId, orderNumber: `D30-${++n}-${Date.now()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
      })
    ).id

  type Renglon = {
    clave?: string
    piezas?: { cantidad: number; costoUnitario: number }
    insumoKg?: number
    costoKg?: number
    sinSalida?: boolean
  }
  /** El renglón de la venta: su `effectKey` es el orderItem, igual en el vale SALE y en el CUSTOMER_RETURN. */
  const renglonDe = (orderId: string, clave = '') => `oi-${orderId}${clave}`

  /** Lo que salió por un renglón del vale SALE, con el costo que se guardó al salir. */
  async function salida(orderId: string, lineaId: string, r: Renglon, cuando: Date) {
    if (r.insumoKg) {
      await prisma.rawMaterialMovement.create({
        data: {
          rawMaterialId,
          venueId,
          batchId: loteDe50,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-r.insumoKg),
          unit: Unit.KILOGRAM,
          previousStock: N(100),
          newStock: N(100 - r.insumoKg),
          costImpact: N(-(r.costoKg ?? 50) * r.insumoKg), // el lote de $50/kg; hoy el insumo cuesta $55
          postingLineId: lineaId,
          reference: orderId,
          createdAt: cuando,
        },
      })
    }
    if (r.piezas) {
      await prisma.inventoryMovement.create({
        data: {
          inventoryId,
          type: MovementType.SALE,
          quantity: N(-r.piezas.cantidad),
          unitCost: N(r.piezas.costoUnitario),
          previousStock: N(100),
          newStock: N(100 - r.piezas.cantidad),
          postingLineId: lineaId,
          reference: orderId,
          createdAt: cuando,
        },
      })
    }
  }

  /** Una venta ya aplicada: su vale, una línea por renglón y lo que salió. Con `sinSalida`, el vale todavía no descuenta. */
  async function venta(args: Renglon & { cuando?: Date; renglones?: Renglon[]; sinSalida?: boolean }) {
    const cuando = args.cuando ?? new Date()
    const orderId = await pedido()
    const posting = await prisma.inventoryPosting.create({
      data: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE', orderId, status: 'APPLIED', appliedAt: cuando },
    })
    const lineas: string[] = []
    for (const r of args.renglones ?? [args]) {
      const orderItemId = renglonDe(orderId, r.clave)
      const linea = await prisma.inventoryPostingLine.create({
        data: {
          postingId: posting.id,
          effectKey: orderItemId,
          orderItemId,
          productId: piezaId,
          expectedQuantityBase: N(1),
          appliedQuantityBase: N(1),
          status: 'APPLIED',
        },
      })
      lineas.push(linea.id)
      if (!args.sinSalida && !r.sinSalida) await salida(orderId, linea.id, r, cuando)
    }
    return { orderId, lineas }
  }
  const vendido = async (args: Parameters<typeof venta>[0]) => (await venta(args)).orderId

  const reembolso = (orderId: string, type: 'REFUND' | 'REGULAR' = 'REFUND') => {
    const importe = N(type === 'REFUND' ? -40 : 40)
    return prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: importe,
        tipAmount: 0,
        netAmount: importe,
        feePercentage: 0,
        feeAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type,
      },
    })
  }

  /** El reembolso por artículos real: anota el vale CUSTOMER_RETURN y lo aplica (la pieza vuelve al estante). */
  async function regresanPiezas(orderId: string, cantidad: number, reabastecer = true, clave = ''): Promise<string> {
    const r = await reembolso(orderId)
    const linea = { orderItemId: renglonDe(orderId, clave), productId: piezaId, quantity: cantidad }
    const posting = await prisma.$transaction(tx =>
      createCustomerReturnPostingInTx(tx, {
        venueId,
        refundPaymentId: r.id,
        orderId,
        lines: [reabastecer ? linea : { ...linea, noReponer: { reason: NO_REPONER } }],
      }),
    )
    if (posting) await applyCustomerReturnPosting(posting.id)
    return r.id
  }

  /**
   * El regreso real de un platillo con receta: el reembolso anota su renglón en el vale CUSTOMER_RETURN (`anotarRegresoEnTx`, como el
   * panel, el POS y la TPV desde el 28-oct) y después `restockItem` repone sus insumos (a costo de HOY, en un lote nuevo). Con
   * `anotado: false`, un reembolso de antes de esa anotación: sólo `restockItem`.
   */
  async function regresaPlatillo(
    orderId: string,
    porciones: number,
    {
      clave = '',
      anotado = true,
      renglones,
      producto = platilloId,
    }: { clave?: string; anotado?: boolean; renglones?: Record<string, number>; producto?: string } = {},
  ) {
    const r = await reembolso(orderId)
    if (anotado) {
      // `renglones`: un reembolso que devuelve porciones de VARIOS renglones a la vez (clave → porciones).
      const porRenglon = Object.entries(renglones ?? { [clave]: porciones })
      const regreso = await prisma.$transaction(tx =>
        anotarRegresoEnTx(tx, {
          venueId,
          orderId,
          refundPaymentId: r.id,
          motivo: 'Devolución: regresa al inventario',
          reponer: porRenglon.map(([c, cantidad]) => ({ orderItemId: renglonDe(orderId, c), productId: producto, cantidad })),
          noReponer: [],
        }),
      )
      expect(regreso.recetas).toHaveLength(porRenglon.length)
      if (regreso.postingId) await applyCustomerReturnPosting(regreso.postingId)
      // Como `restockOrderItems`: un `restockItem` por renglón, con su renglón (hz:fadcb147:D33).
      for (const [c, cantidad] of porRenglon)
        await restockItem({ venueId, productId: producto, quantity: cantidad, refundPaymentId: r.id, orderItemId: renglonDe(orderId, c) })
      return r.id
    }
    await restockItem({ venueId, productId: producto, quantity: porciones, refundPaymentId: r.id })
    return r.id
  }

  /** Lo que regresó de un insumo por un reembolso: cantidad, lo acreditado (sus movimientos) y lo que valen sus lotes. */
  async function loQueRegreso(insumo: string, refundId: string) {
    const regresos = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: insumo, type: 'ADJUSTMENT', reference: refundId },
      include: { batch: true },
      take: 20,
    })
    return {
      cantidad: regresos.reduce((t, m) => t.add(m.quantity), N(0)),
      acreditado: regresos.reduce((t, m) => t.add(m.costImpact ?? 0), N(0)),
      enLotes: regresos.reduce((t, m) => t.add(m.batch!.initialQuantity.mul(m.batch!.costPerUnit)), N(0)),
    }
  }

  /** Un vale por área cobrado en la caja de Avoqado (tiene orden y se reembolsa ahí), con su renglón. */
  async function valeDe(orderId: string) {
    const vale = await prisma.areaTicket.create({
      data: {
        venueId,
        orderId,
        fulfillmentAreaId: areaId,
        fulfillmentModeSnapshot: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.AVOQADO,
        code: `9${String(Date.now()).slice(-9)}`,
        idempotencyKey: `d30-vale-${orderId}`,
        status: AreaTicketStatus.PAID,
        sourceTerminalId: terminalId,
        subtotal: N(240),
        taxAmount: N(0),
        total: N(240),
        pricingSnapshotHash: 'x'.repeat(64),
      },
    })
    const renglon = await prisma.areaTicketLine.create({
      data: {
        areaTicketId: vale.id,
        clientLineId: 'r1',
        productNameSnapshot: 'Producto',
        quantity: N(2),
        unitPrice: N(120),
        taxAmount: N(0),
        total: N(240),
      },
    })
    // El renglón de la orden que cobró ese vale (como al cobrarlo en la caja): su `areaTicketLineId` lleva a sus reservas (D37).
    await prisma.orderItem.create({
      data: {
        id: renglonDe(orderId),
        orderId,
        productId: piezaId,
        quantity: 2,
        unitPrice: N(120),
        taxAmount: N(0),
        total: N(240),
        areaTicketLineId: renglon.id,
      },
    })
    return { vale, renglon }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org D30 ${Date.now()}`, email: `d30${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V D30 ${Date.now()}`, slug: `vd30-${Date.now()}` } })).id

    const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `cd30-${Date.now()}` } })
    // La pieza cuesta HOY $99: el regreso debe restar los $40 con que salió, no esto.
    const pieza = await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: 'Playera',
        sku: `SKU-D30-${Date.now()}`,
        price: '150.00',
        cost: N(99),
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        inventory: { create: { venueId, currentStock: N(100) } },
      },
      include: { inventory: true },
    })
    piezaId = pieza.id
    inventoryId = pieza.inventory!.id

    rawMaterialId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: 'Carne',
          sku: `MP-D30-${Date.now()}`,
          currentStock: N(100),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(55),
          avgCostPerUnit: N(55),
        },
      })
    ).id
    loteDe50 = (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId,
          venueId,
          batchNumber: `L50-${Date.now()}`,
          initialQuantity: N(100),
          remainingQuantity: N(100),
          unit: Unit.KILOGRAM,
          costPerUnit: N(50),
          receivedDate: new Date('2026-08-01'),
          status: BatchStatus.ACTIVE,
        },
      })
    ).id
    platilloId = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId: cat.id,
          name: 'Hamburguesa',
          sku: `SKU-D30-R-${Date.now()}`,
          price: '120.00',
          trackInventory: true,
          inventoryMethod: 'RECIPE',
          recipe: {
            create: { portionYield: 1, totalCost: N(55), lines: { create: [{ rawMaterialId, quantity: N(1), unit: Unit.KILOGRAM }] } },
          },
        },
      })
    ).id

    areaId = (
      await prisma.fulfillmentArea.create({
        data: { venueId, name: 'Cremería', fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID, settlementRoute: AreaSettlementRoute.AVOQADO },
      })
    ).id
    terminalId = (
      await prisma.terminal.create({
        data: {
          venueId,
          name: 'PC Cremería',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: `d30-${venueId}`,
          fulfillmentAreaId: areaId,
          canIssueAreaTickets: true,
        },
      })
    ).id
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.recipe.deleteMany({ where: { product: { venueId } } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('🔴 venta de 2 piezas a $40 y 1 regresa con «Reabastecer»: el costo queda en $40 (el de la salida, no los $99 de hoy)', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    expect((await costo()) - base).toBe(8000)

    const refundId = await regresanPiezas(orderId, 1)
    // El escritor real dejó la pieza en el estante con el id del reembolso: de ahí parte la consulta.
    expect(await prisma.inventoryMovement.count({ where: { inventoryId, type: 'ADJUSTMENT', reference: refundId } })).toBe(1)
    // Antes de D30 se quedaba en $80.
    expect((await costo()) - base).toBe(4000)
  })

  it('🔴 un platillo con receta: 2 salen con 1 kg del lote de $50 c/u; 1 regresa ⇒ resta $50, no los $55 de hoy', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 2 })
    expect((await costo()) - base).toBe(10000)

    const refundId = await regresaPlatillo(orderId, 1)
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId } })).toBe(1)
    expect((await costo()) - base).toBe(5000)
  })

  it('🔴 sin «Reabastecer» el costo no cambia: ni la línea que no repone ni el reembolso solo', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    await regresanPiezas(orderId, 1, false)
    await reembolso(orderId)
    expect((await costo()) - base).toBe(8000)
  })

  it('🔴 regreso en otro mes: resta en el mes en que regresa y el mes de la venta no se mueve', async () => {
    const orderId = await vendido({ cuando: new Date(ahora - 40 * DIA), piezas: { cantidad: 2, costoUnitario: 40 } })
    expect(await costo(mesPasado)).toBe(8000)
    const base = await costo()

    await regresanPiezas(orderId, 1)
    expect(await costo(mesPasado)).toBe(8000)
    expect((await costo()) - base).toBe(-4000) // los dos meses juntos: $40, lo que se quedó el cliente
  })

  it('🔴 regresa con «Reabastecer» y después se cancela (reparto): no se resta dos veces', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 }, insumoKg: 1 })
    expect((await costo()) - base).toBe(13000)
    await regresanPiezas(orderId, 1)
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(4000)

    expect((await reverseSalePosting({ venueId, orderId, reason: 'el repartidor canceló' })).outcome).toBe('REVERSED')
    // La venta cancelada no cuenta y su regreso tampoco resta: $0, no −$90.
    expect((await costo()) - base).toBe(0)
  })

  it('🔴 vale por área: el insumo sale con la reserva del vale, sin vale de venta; su regreso también resta', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const reserva = await prisma.areaTicketInventoryReservation.create({
      data: {
        venueId,
        areaTicketId: vale.id,
        areaTicketLineId: renglon.id,
        inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
        inventoryId: rawMaterialId,
        quantityBaseUnits: N(2),
        status: 'CONSUMED',
      },
    })
    // Como `areaTicketV7.mobile.service.ts`: USAGE con la reserva como referencia, sin línea de vale de venta.
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: loteDe50,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-2),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(98),
        costImpact: N(-100),
        reference: reserva.id,
      },
    })
    expect((await costo()) - base).toBe(10000)

    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(5000)
  })

  // Codex D30 r1 #1: el reembolso de un renglón por peso repone «1» (piezas) aunque salieron 0.4 kg. La pieza física queda de más
  // (eso es del escritor), pero el costo no puede bajar más de lo que salió: $40, no $100.
  it('🔴 venta por peso: salen 0.4 kg a $100/kg y el reembolso repone «1»: se resta lo que salió ($40), no $100', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 0.4, costoUnitario: 100 } })
    expect((await costo()) - base).toBe(4000)
    await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(0)
  })

  // Codex D30 r1 #4: dos renglones del mismo producto a distinto costo; regresa el barato.
  it('🔴 cada renglón regresa a SU costo: el de $20 resta $20, no el promedio de $50', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', piezas: { cantidad: 1, costoUnitario: 20 } },
        { clave: '-b', piezas: { cantidad: 1, costoUnitario: 80 } },
      ],
    })
    expect((await costo()) - base).toBe(10000)
    await regresanPiezas(orderId, 1, true, '-a')
    expect((await costo()) - base).toBe(8000)
  })

  // Codex D30 r1 #3: un segundo reembolso que vuelve a reponer lo mismo (dato viejo o defecto del escritor) no baja más.
  it('🔴 dos reembolsos reponen más piezas de las que salieron: se resta a lo más lo que salió', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(4000)
    await regresanPiezas(orderId, 2)
    expect((await costo()) - base).toBe(0) // no −$40
  })

  it('🔴 dos reembolsos reponen el mismo platillo: el insumo resta a lo más lo que salió', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 1 })
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0)
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0) // no −$50
  })

  // Codex D30 r1 #10: el vale de venta todavía no descontaba (lo aplica el barrido después). El regreso no encuentra salida y no
  // resta; cuando la salida llega, cuenta en SU mes y el mes del regreso no se mueve.
  it('🔴 una salida que llega después de su regreso no cambia el mes del regreso', async () => {
    const despues = { from: new Date(ahora + 1.5 * DIA), to: new Date(ahora + 3 * DIA) }
    const base = await costo()
    const { orderId, lineas } = await venta({ piezas: { cantidad: 2, costoUnitario: 40 }, sinSalida: true })
    await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(0)

    await salida(orderId, lineas[0], { piezas: { cantidad: 2, costoUnitario: 40 } }, new Date(ahora + 2 * DIA))
    expect((await costo()) - base).toBe(0)
    expect(await costo(despues)).toBe(8000) // como antes de D30 en este caso: el regreso no resta (ponytail en cogs.service.ts)
  })

  // Codex D30 r2 #2: desde hz:7dc9092c:D20 la pieza de un vale por área sale con su costo (sin vale de venta, con la reserva).
  it('🔴 vale por área con piezas: salen 2 a $40 con la reserva del vale; regresa 1 ⇒ resta $40', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const reserva = await prisma.areaTicketInventoryReservation.create({
      data: {
        venueId,
        areaTicketId: vale.id,
        areaTicketLineId: renglon.id,
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId,
        quantityBaseUnits: N(2),
        status: 'CONSUMED',
      },
    })
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.SALE,
        quantity: N(-2),
        unitCost: N(40),
        previousStock: N(100),
        newStock: N(98),
        reference: reserva.id,
      },
    })
    expect((await costo()) - base).toBe(8000)
    await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(4000)
  })

  // Codex D30 r2 #4: una venta de antes de los vales de inventario (sin vale de venta): sus salidas guardan la orden.
  it('🔴 venta anterior a los vales de inventario: la pieza y el insumo regresan al costo con que salieron', async () => {
    const base = await costo()
    const orderId = await pedido()
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.SALE,
        quantity: N(-2),
        unitCost: N(40),
        previousStock: N(100),
        newStock: N(98),
        reference: orderId,
      },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: loteDe50,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-1),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(99),
        costImpact: N(-50),
        reference: orderId,
      },
    })
    expect((await costo()) - base).toBe(13000)
    await regresanPiezas(orderId, 1)
    await regresaPlatillo(orderId, 1, { anotado: false })
    expect((await costo()) - base).toBe(4000)
  })

  // Codex D30 r2 #3: el gerente cambió la receta (250 g → 1 kg) después de la venta y `restockItem` repone 1 kg. La cuenta tenía
  // otro platillo con 1 kg del mismo insumo: el regreso se valúa con lo que salió por SU renglón ($12.50), no con el otro.
  it('🔴 una receta que cambió después de la venta: el regreso resta lo que salió por ese renglón, no lo del otro platillo', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', insumoKg: 0.25 },
        { clave: '-b', insumoKg: 1 },
      ],
    })
    expect((await costo()) - base).toBe(6250)
    await regresaPlatillo(orderId, 1, { clave: '-a' })
    expect((await costo()) - base).toBe(5000)
  })

  // Codex D30 r2 #1: el primer platillo salió a $80/kg; el segundo seguía pendiente y su salida ($20/kg) llega entre los dos
  // reembolsos. Antes del arreglo quedaba en −$30.
  it('🔴 dos reembolsos con una salida que llega entre ellos: cada platillo regresa a SU costo y la venta queda en $0', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({
      renglones: [
        { clave: '-a', insumoKg: 1, costoKg: 80 },
        { clave: '-b', insumoKg: 1, costoKg: 20, sinSalida: true },
      ],
    })
    await regresaPlatillo(orderId, 1, { clave: '-a' })
    expect((await costo()) - base).toBe(0)
    await salida(orderId, lineas[1], { insumoKg: 1, costoKg: 20 }, new Date())
    await regresaPlatillo(orderId, 1, { clave: '-b' })
    expect((await costo()) - base).toBe(0)
  })

  it('🔴 lo mismo con reembolsos que no anotaron sus renglones: nunca resta más de lo que salió (la salida tardía cuenta entera)', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({
      renglones: [
        { clave: '-a', insumoKg: 1, costoKg: 80 },
        { clave: '-b', insumoKg: 1, costoKg: 20, sinSalida: true },
      ],
    })
    await regresaPlatillo(orderId, 1, { anotado: false })
    expect((await costo()) - base).toBe(0)
    await salida(orderId, lineas[1], { insumoKg: 1, costoKg: 20 }, new Date())
    await regresaPlatillo(orderId, 1, { anotado: false })
    expect((await costo()) - base).toBe(2000) // no −$30
  })

  // Codex D30 r3 (regresión del arreglo r2 #3): el platillo A sacó 2 kg a $80/kg y el B 1 kg a $20/kg del mismo insumo. Regresa una
  // porción de A ($80); después la otra de A y la de B juntas. Con el promedio de A+B ($60/kg), el segundo restaba $120 y la venta
  // devuelta completa quedaba en −$20. Lo que ya regresó se descuenta del costo de los renglones a su costo MÁS ALTO: nunca de más.
  it('🔴 dos reembolsos de insumo cuyos renglones se enciman: la venta devuelta completa queda en $0, no en −$20', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', insumoKg: 2, costoKg: 80 },
        { clave: '-b', insumoKg: 1, costoKg: 20 },
      ],
    })
    expect((await costo()) - base).toBe(18000)
    await regresaPlatillo(orderId, 1, { clave: '-a' })
    expect((await costo()) - base).toBe(10000)
    await regresaPlatillo(orderId, 2, { renglones: { '-a': 1, '-b': 1 } })
    expect((await costo()) - base).toBe(0)
  })

  // Codex D30 r2 #5: cada salida se redondea a centavos; cada regreso también. 0.4 kg × $2.01 = $0.804 → $0.80 de ida y de vuelta.
  it('🔴 redondeo: dos renglones de 0.4 kg a $2.01 que regresan dejan $0, no −$0.01', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', piezas: { cantidad: 0.4, costoUnitario: 2.01 } },
        { clave: '-b', piezas: { cantidad: 0.4, costoUnitario: 2.01 } },
      ],
    })
    expect((await costo()) - base).toBe(160)
    await regresanPiezas(orderId, 1, true, '-a')
    await regresanPiezas(orderId, 1, true, '-b')
    expect((await costo()) - base).toBe(0)
  })

  // Codex D30 r1 #2: sólo el vale CUSTOMER_RETURN es regreso de piezas; un ajuste a mano no, aunque su referencia sea un reembolso.
  it('🔴 un ajuste de piezas a mano que apunta a un reembolso no es un regreso', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    const r = await reembolso(orderId)
    await prisma.inventoryMovement.create({
      data: { inventoryId, type: MovementType.ADJUSTMENT, quantity: N(1), previousStock: N(98), newStock: N(99), reference: r.id },
    })
    expect((await costo()) - base).toBe(8000)
  })

  it('un ajuste que apunta a un cobro que NO es un reembolso no resta nada', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    const cobro = await reembolso(orderId, 'REGULAR')
    await prisma.inventoryMovement.create({
      data: { inventoryId, type: MovementType.ADJUSTMENT, quantity: N(1), previousStock: N(98), newStock: N(99), reference: cobro.id },
    })
    expect((await costo()) - base).toBe(8000)
  })

  // ─────────── hz:fadcb147:D33: el que escribe el regreso guarda el costo con que salió; el costo de ventas sólo lo suma ───────────

  it('🔴 D33 · la pieza que regresa guarda el costo con que salió ($40), no el de hoy ($99)', async () => {
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    const refundId = await regresanPiezas(orderId, 1)
    const regreso = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId, type: 'ADJUSTMENT', reference: refundId } })
    expect(regreso.unitCost?.toString()).toBe('40')
  })

  it('🔴 D33 · el insumo que regresa entra en un lote al costo con que salió ($50/kg, no $55) y queda ligado a su renglón', async () => {
    const orderId = await vendido({ insumoKg: 2 })
    const refundId = await regresaPlatillo(orderId, 1)
    const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({
      where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId },
      include: { batch: true, postingLine: { include: { posting: true } } },
    })
    expect(regreso.batch?.costPerUnit.toString()).toBe('50')
    expect(regreso.costImpact?.toString()).toBe('50')
    expect(regreso.postingLine?.effectKey).toBe(renglonDe(orderId))
    expect(regreso.postingLine?.posting.effectKind).toBe('CUSTOMER_RETURN')
  })

  // El caso que D30 no pudo (Codex D30 r4): A sacó 2 kg a $80/kg y B 2 kg a $20/kg del mismo insumo; dos reembolsos, cada uno de
  // una porción de A y una de B. Con el costo adivinado al leer quedaba en $60; con el costo guardado por renglón, en $0.
  it('🔴 D33 · r4: dos reembolsos A+B de platillos del mismo insumo a $80 y $20 por kg dejan la venta en $0 (D30: $60)', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', insumoKg: 2, costoKg: 80 },
        { clave: '-b', insumoKg: 2, costoKg: 20 },
      ],
    })
    expect((await costo()) - base).toBe(20000)
    await regresaPlatillo(orderId, 2, { renglones: { '-a': 1, '-b': 1 } })
    expect((await costo()) - base).toBe(10000)
    await regresaPlatillo(orderId, 2, { renglones: { '-a': 1, '-b': 1 } })
    expect((await costo()) - base).toBe(0)
  })

  it('🔴 D33 · la receta que cambió repone 1 kg aunque salieron 250 g: lo que regresa vale lo que se acreditó ($12.50), no 1 kg a $50', async () => {
    const orderId = await vendido({ insumoKg: 0.25 })
    const refundId = await regresaPlatillo(orderId, 1)
    // D37: los 250 g que salieron regresan a su costo ($50/kg) y los 750 g que no salieron, sin costo (un lote por costo).
    const { cantidad, acreditado, enLotes } = await loQueRegreso(rawMaterialId, refundId)
    expect(cantidad.toString()).toBe('1')
    expect(acreditado.toString()).toBe('12.5')
    expect(enLotes.toString()).toBe('12.5')
  })

  it('🔴 D33 · un regreso de antes (sin costo guardado) se sigue leyendo como D30, y uno nuevo de la misma venta no resta de más', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    // El regreso de antes de D33: el vale CUSTOMER_RETURN y su movimiento, sin `unitCost`.
    const viejo = await reembolso(orderId)
    const vale = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'REFUND_PAYMENT',
        sourceId: viejo.id,
        effectKind: 'CUSTOMER_RETURN',
        orderId,
        status: 'APPLIED',
        lines: {
          create: {
            effectKey: renglonDe(orderId),
            orderItemId: renglonDe(orderId),
            productId: piezaId,
            expectedQuantityBase: N(1),
            status: 'APPLIED',
          },
        },
      },
      include: { lines: true },
    })
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.ADJUSTMENT,
        quantity: N(1),
        previousStock: N(98),
        newStock: N(99),
        reference: viejo.id,
        postingLineId: vale.lines[0].id,
      },
    })
    expect((await costo()) - base).toBe(4000)
    await regresanPiezas(orderId, 2) // repone de más (dato viejo): sólo acredita lo que falta, $40
    expect((await costo()) - base).toBe(0)
  })

  it('🔴 D33 · dos regresos de piezas del mismo renglón a la vez acreditan a lo más lo que salió', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 } })
    await Promise.all([regresanPiezas(orderId, 2), regresanPiezas(orderId, 2)])
    expect((await costo()) - base).toBe(0) // no −$80
  })

  it('🔴 D33 · dos regresos de insumo del mismo renglón a la vez acreditan a lo más lo que salió', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 1 })
    await Promise.all([regresaPlatillo(orderId, 1), regresaPlatillo(orderId, 1)])
    expect((await costo()) - base).toBe(0) // no −$50
  })

  // Codex D33 plan r1 #2: la cancelación del reparto toma su hora al EMPEZAR; los regresos se escriben mientras ella termina.
  it('🔴 D33 · una cancelación que empezó antes del regreso y terminó después: no se resta dos veces', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 2, costoUnitario: 40 }, insumoKg: 1 })
    const alEmpezarLaCancelacion = new Date()
    await regresanPiezas(orderId, 1)
    await regresaPlatillo(orderId, 1)
    expect((await reverseSalePosting({ venueId, orderId, reason: 'el repartidor canceló' })).outcome).toBe('REVERSED')
    await prisma.inventoryPosting.updateMany({
      where: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'CANCELLATION' },
      data: { createdAt: alEmpezarLaCancelacion },
    })
    expect((await costo()) - base).toBe(0) // no −$90
  })

  // Codex D33 plan r1 #1: un gerente registra por la API una entrada del insumo con el folio del mismo reembolso.
  it('🔴 D33 · un ajuste de insumo a mano con el folio de un reembolso que ya lo regresó con costo no resta otra vez', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 1 })
    const refundId = await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0)
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: N(1),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(101),
        costImpact: N(55),
        reference: refundId,
      },
    })
    expect((await costo()) - base).toBe(0) // no −$50
  })

  // Codex D33 plan r1 #3: cada salida se cuenta redondeada; el regreso guarda el costo que da ese mismo redondeo.
  it('🔴 D33 · medio centavo: 0.5 kg a $2.01 salió por $1.01 y su regreso guarda $1.01, no $1.00', async () => {
    const base = await costo()
    const orderId = await vendido({ piezas: { cantidad: 0.5, costoUnitario: 2.01 } })
    expect((await costo()) - base).toBe(101)
    await regresanPiezas(orderId, 0.5)
    expect((await costo()) - base).toBe(0)
  })

  it('🔴 D33 · medio centavo en insumos: 3 kg salieron por $30.005 y regresan por $30.005 (no $30.0048)', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 3, costoKg: 10.00166667 })
    expect((await costo()) - base).toBe(3001)
    const refundId = await regresaPlatillo(orderId, 3)
    const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({
      where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId },
      include: { batch: true },
    })
    expect(regreso.costImpact?.toString()).toBe('30.005')
    expect(regreso.batch?.costPerUnit.toString()).toBe('10.0017')
    expect((await costo()) - base).toBe(0)
  })

  // Codex D33 código r1 #1: otro folio de la misma venta. Un reembolso sólo por importe (sin reponer), otro que regresa el platillo
  // con su costo, y después alguien registra una entrada del insumo con el folio del PRIMERO.
  it('🔴 D33 · un ajuste a mano con el folio de OTRO reembolso de la venta no resta lo que ya regresó con costo', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 1 })
    const soloImporte = await reembolso(orderId)
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0)
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: N(1),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(101),
        costImpact: N(55),
        reference: soloImporte.id,
      },
    })
    expect((await costo()) - base).toBe(0) // no −$50
  })

  // Codex D33 código r1 #2: la venta tiene tomada la pieza mientras confirma su salida; el regreso que llega en ese momento debe
  // esperarla y valuarse con ella, no guardar $0.
  it('🔴 D33 · un regreso que llega mientras la venta confirma su salida espera y guarda el costo de esa salida', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({ piezas: { cantidad: 1, costoUnitario: 40 }, sinSalida: true })
    let soltar: () => void = () => undefined
    const confirmaDespues = new Promise<void>(r => (soltar = r))
    const laVenta = prisma.$transaction(
      async tx => {
        await tx.inventory.update({ where: { id: inventoryId }, data: { currentStock: { decrement: 1 } } })
        await tx.inventoryMovement.create({
          data: {
            inventoryId,
            type: MovementType.SALE,
            quantity: N(-1),
            unitCost: N(40),
            previousStock: N(100),
            newStock: N(99),
            postingLineId: lineas[0],
            reference: orderId,
          },
        })
        await confirmaDespues
      },
      { timeout: 20000 },
    )
    const elRegreso = (async () => {
      await new Promise(r => setTimeout(r, 300))
      return regresanPiezas(orderId, 1)
    })()
    await new Promise(r => setTimeout(r, 1500))
    soltar()
    await laVenta
    const refundId = await elRegreso
    const regreso = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId, type: 'ADJUSTMENT', reference: refundId } })
    expect(regreso.unitCost?.toString()).toBe('40')
    expect((await costo()) - base).toBe(0)
  })

  // Codex D33 código r1 #3: la reversa del reparto empezó entre las dos salidas; la del segundo renglón sigue contando como costo.
  it('🔴 D33 · la cancelación de un renglón no le quita el regreso a OTRO renglón cuya salida sigue contando', async () => {
    const base = await costo()
    const { orderId } = await venta({
      renglones: [
        { clave: '-a', piezas: { cantidad: 1, costoUnitario: 40 } },
        { clave: '-b', piezas: { cantidad: 1, costoUnitario: 40 } },
      ],
    })
    expect((await reverseSalePosting({ venueId, orderId, reason: 'el repartidor canceló' })).outcome).toBe('REVERSED')
    const alEmpezarLaReversa = new Date(Date.now() - 60_000)
    await prisma.inventoryPosting.updateMany({
      where: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'CANCELLATION' },
      data: { createdAt: alEmpezarLaReversa },
    })
    const salidaDe = async (clave: string) =>
      prisma.inventoryMovement.findFirstOrThrow({ where: { type: 'SALE', postingLine: { effectKey: renglonDe(orderId, clave) } } })
    await prisma.inventoryMovement.update({
      where: { id: (await salidaDe('-a')).id },
      data: { createdAt: new Date(alEmpezarLaReversa.getTime() - 1000) },
    })
    await prisma.inventoryMovement.update({
      where: { id: (await salidaDe('-b')).id },
      data: { createdAt: new Date(alEmpezarLaReversa.getTime() + 1000) },
    })
    expect((await costo()) - base).toBe(4000) // la salida del segundo renglón todavía cuenta (lectura de D3)
    await regresanPiezas(orderId, 1, true, '-b')
    expect((await costo()) - base).toBe(0) // no $40
  })

  // Codex D33 código r2 #1: un regreso de antes de D33 de OTRO renglón no cuenta como «ya regresó» para éste.
  it('🔴 D33 · el regreso de un platillo no se queda en $0 porque OTRO renglón regresó antes de D33', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', insumoKg: 1, costoKg: 200 },
        { clave: '-b', insumoKg: 1, costoKg: 200 },
      ],
    })
    // El primero, como antes de D33: anotó su renglón, pero repuso sin liga (al costo de hoy).
    const antesDeD33 = await reembolso(orderId)
    const anotado = await prisma.$transaction(tx =>
      anotarRegresoEnTx(tx, {
        venueId,
        orderId,
        refundPaymentId: antesDeD33.id,
        motivo: 'Devolución: regresa al inventario',
        reponer: [{ orderItemId: renglonDe(orderId, '-a'), productId: platilloId, cantidad: 1 }],
        noReponer: [],
      }),
    )
    if (anotado.postingId) await applyCustomerReturnPosting(anotado.postingId)
    await restockItem({ venueId, productId: platilloId, quantity: 1, refundPaymentId: antesDeD33.id })
    const refundId = await regresaPlatillo(orderId, 1, { clave: '-b' })
    const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId } })
    expect(regreso.costImpact?.toString()).toBe('200')
    expect((await costo()) - base).toBe(0) // no $200
  })

  // Codex D33 código r2 #2: un ajuste a mano con el folio de un reembolso que ya regresó con costo no le quita su costo al siguiente.
  it('🔴 D33 · un ajuste a mano con el folio de un regreso con costo no deja sin costo al siguiente regreso', async () => {
    const base = await costo()
    const orderId = await vendido({ insumoKg: 2 })
    const primero = await regresaPlatillo(orderId, 1)
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: N(1),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(101),
        costImpact: N(55),
        reference: primero,
      },
    })
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0) // no $50
  })

  // Codex D33 código r1 #5: el regreso que completa lo que salió se lleva lo que queda exacto, sin acumular redondeos.
  it('🔴 D33 · ocho porciones devueltas una por una regresan exactamente lo que salió ($80.0051, no $80.0048)', async () => {
    const orderId = await vendido({ insumoKg: 8, costoKg: 10.0006375 })
    const folios: string[] = []
    for (let i = 0; i < 8; i++) folios.push(await regresaPlatillo(orderId, 1))
    const regresos = await prisma.rawMaterialMovement.aggregate({
      where: { rawMaterialId, type: 'ADJUSTMENT', reference: { in: folios } },
      _sum: { costImpact: true },
    })
    expect(regresos._sum.costImpact?.toString()).toBe('80.0051')
  })

  // Codex D33 código r1 #8: la guarda de «ceros de más» medía el regreso al costo de HOY, que ya no es el que entra.
  it('D33 · un regreso que al costo de hoy pasaría del tope, pero al costo con que salió no, sí regresa', async () => {
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: N(600000) } })
    try {
      const orderId = await vendido({ insumoKg: 2 })
      const refundId = await regresaPlatillo(orderId, 2)
      const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({
        where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId },
      })
      expect(regreso.costImpact?.toString()).toBe('100')
    } finally {
      await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: N(55) } })
    }
  })

  it('D33 · un reembolso que no anotó su renglón repone como antes: al costo de hoy y sin liga (lo lee D30)', async () => {
    const orderId = await vendido({ insumoKg: 1 })
    const refundId = await regresaPlatillo(orderId, 1, { anotado: false })
    const regreso = await prisma.rawMaterialMovement.findFirstOrThrow({
      where: { rawMaterialId, type: 'ADJUSTMENT', reference: refundId },
      include: { batch: true },
    })
    expect(regreso.postingLineId).toBeNull()
    expect(regreso.batch?.costPerUnit.toString()).toBe('55')
  })

  // ─── D37: cada regreso apunta a la salida exacta que deshace (los cuatro casos que D33 dejó abiertos) ───

  // Codex D33 código r2 #3: receta y extra del mismo insumo en un renglón salen en transacciones separadas; la reversa empieza entre
  // las dos y D3 sigue contando el extra. D33 descartaba el regreso entero porque el renglón tenía una salida cancelada.
  it('🔴 D37 · #3: receta y extra del mismo insumo, con la cancelación entre las dos salidas: el regreso resta el extra ($0, no $50)', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({ insumoKg: 1, costoKg: 50, cuando: new Date(Date.now() - 3 * 60_000) })
    expect((await reverseSalePosting({ venueId, orderId, reason: 'el repartidor canceló' })).outcome).toBe('REVERSED')
    await prisma.inventoryPosting.updateMany({
      where: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'CANCELLATION' },
      data: { createdAt: new Date(Date.now() - 2 * 60_000) },
    })
    // El extra salió en otra transacción, cuando la reversa ya había empezado: D3 lo sigue contando.
    await salida(orderId, lineas[0], { insumoKg: 1, costoKg: 50 }, new Date(Date.now() - 60_000))
    expect((await costo()) - base).toBe(5000)
    await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(0)
  })

  // Codex D33 código r2 #4: un vale por área saca 1 pieza a $10.00 y 99 a $10.01; regresan por separado.
  it('🔴 D37 · #4: 1 pieza a $10.00 y 99 a $10.01 que regresan por separado dejan la venta en $0.00, no en $0.98', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const reserva = await prisma.areaTicketInventoryReservation.create({
      data: {
        venueId,
        areaTicketId: vale.id,
        areaTicketLineId: renglon.id,
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId,
        quantityBaseUnits: N(100),
        status: 'CONSUMED',
      },
    })
    for (const [cantidad, costoUnitario, hace] of [
      [1, 10, 2000],
      [99, 10.01, 1000],
    ])
      await prisma.inventoryMovement.create({
        data: {
          inventoryId,
          type: MovementType.SALE,
          quantity: N(-cantidad),
          unitCost: N(costoUnitario),
          previousStock: N(100),
          newStock: N(100 - cantidad),
          reference: reserva.id,
          createdAt: new Date(Date.now() - hace),
        },
      })
    expect((await costo()) - base).toBe(100099)
    await regresanPiezas(orderId, 1)
    await regresanPiezas(orderId, 99)
    expect((await costo()) - base).toBe(0)
  })

  // Codex D33 código r2 #5: un insumo en gramos sale 10,000 g a $0.0200 y 10,000 g a $0.0201. D33 lo regresaba en UN lote a
  // $0.0201 (el promedio a 4 decimales): $402 en el lote contra $401 acreditados; la siguiente venta cargaba $1 de más.
  it('🔴 D37 · #5: 20 kg en gramos de dos costos regresan en lotes que valen lo acreditado ($401, no $402)', async () => {
    const cat = await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })
    const harina = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Harina',
        sku: `MP-D37-${Date.now()}`,
        currentStock: N(0),
        unit: Unit.GRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(0.03),
        avgCostPerUnit: N(0.03),
      },
    })
    const pan = await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: 'Charola de pan',
        sku: `SKU-D37-${Date.now()}`,
        price: '900.00',
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        recipe: {
          create: {
            portionYield: 1,
            totalCost: N(600),
            lines: { create: [{ rawMaterialId: harina.id, quantity: N(20000), unit: Unit.GRAM }] },
          },
        },
      },
    })
    const base = await costo()
    const { orderId, lineas } = await venta({ sinSalida: true })
    for (const [gramos, importe, hace] of [
      [10000, 200, 2000],
      [10000, 201, 1000],
    ])
      await prisma.rawMaterialMovement.create({
        data: {
          rawMaterialId: harina.id,
          venueId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-gramos),
          unit: Unit.GRAM,
          previousStock: N(0),
          newStock: N(0),
          costImpact: N(-importe),
          postingLineId: lineas[0],
          reference: orderId,
          createdAt: new Date(Date.now() - hace),
        },
      })
    expect((await costo()) - base).toBe(40100)
    const refundId = await regresaPlatillo(orderId, 1, { producto: pan.id })
    const { cantidad, acreditado, enLotes } = await loQueRegreso(harina.id, refundId)
    expect(cantidad.toString()).toBe('20000')
    expect(acreditado.toString()).toBe('401')
    expect(enLotes.toString()).toBe('401')
    expect((await costo()) - base).toBe(0)
  })

  // Codex D37 plan r1 #4: con un fondo de toda la orden, el regreso del renglón B se ligaba a la salida más antigua (la del A, $80).
  // El renglón de la venta lleva a SU reserva del vale y a su salida.
  it('🔴 D37 · plan r1 #4: vale por área con dos renglones de la misma pieza ($80 y $20): devolver sólo el segundo resta $20, no $80', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const renglon2 = await prisma.areaTicketLine.create({
      data: {
        areaTicketId: vale.id,
        clientLineId: 'r2',
        productNameSnapshot: 'Producto',
        quantity: N(1),
        unitPrice: N(120),
        taxAmount: N(0),
        total: N(120),
      },
    })
    const segundo = await prisma.orderItem.create({
      data: { orderId, productId: piezaId, quantity: 1, unitPrice: N(120), taxAmount: N(0), total: N(120), areaTicketLineId: renglon2.id },
    })
    const renglones = [renglonDe(orderId), segundo.id]
    for (const [linea, costoUnitario, hace] of [
      [renglon, 80, 2000],
      [renglon2, 20, 1000],
    ] as const) {
      const reserva = await prisma.areaTicketInventoryReservation.create({
        data: {
          venueId,
          areaTicketId: vale.id,
          areaTicketLineId: linea.id,
          inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
          inventoryId,
          quantityBaseUnits: N(1),
          status: 'CONSUMED',
        },
      })
      await prisma.inventoryMovement.create({
        data: {
          inventoryId,
          type: MovementType.SALE,
          quantity: N(-1),
          unitCost: N(costoUnitario),
          previousStock: N(100),
          newStock: N(99),
          reference: reserva.id,
          createdAt: new Date(Date.now() - hace),
        },
      })
    }
    expect((await costo()) - base).toBe(10000)
    const r = await reembolso(orderId)
    const posting = await prisma.$transaction(tx =>
      createCustomerReturnPostingInTx(tx, {
        venueId,
        refundPaymentId: r.id,
        orderId,
        lines: [{ orderItemId: renglones[1], productId: piezaId, quantity: 1 }],
      }),
    )
    await applyCustomerReturnPosting(posting!.id)
    expect((await costo()) - base).toBe(8000)
    const [liga] = await prisma.inventoryReturnLink.findMany({ where: { returnMovement: { reference: r.id } }, take: 5 })
    expect(liga.amount.toString()).toBe('20')
  })

  /**
   * Una salida de un vale por área: con la reserva de su renglón, o sin reserva (referencia = la orden, como un complemento). Sin
   * reserva, desde D37 guarda también el renglón de la venta que la pidió (`orderItemId`); sin él, es de antes de D37.
   */
  async function salidaDelVale(
    orderId: string,
    vale: { id: string },
    renglon: { id: string } | null,
    costoUnitario: number,
    hace: number,
    orderItemId?: string,
  ) {
    const reference = renglon
      ? (
          await prisma.areaTicketInventoryReservation.create({
            data: {
              venueId,
              areaTicketId: vale.id,
              areaTicketLineId: renglon.id,
              inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
              inventoryId,
              quantityBaseUnits: N(1),
              status: 'CONSUMED',
            },
          })
        ).id
      : orderId
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.SALE,
        quantity: N(-1),
        unitCost: N(costoUnitario),
        previousStock: N(100),
        newStock: N(99),
        reference,
        orderItemId,
        createdAt: new Date(Date.now() - hace),
      },
    })
  }

  // Codex D37 código r1 #1: el vale apartó 1 pieza y al cobrar salió otra sin reserva (la receta o el renglón cambió): la segunda
  // guarda la orden, no la reserva. Devolver las dos regresa las dos salidas.
  it('🔴 D37 · código r1 #1: vale por área con una salida de su reserva y otra sin reserva: devolver las dos deja $0, no $50', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    await salidaDelVale(orderId, vale, renglon, 50, 2000)
    await salidaDelVale(orderId, vale, null, 50, 1000)
    expect((await costo()) - base).toBe(10000)
    await regresanPiezas(orderId, 2)
    expect((await costo()) - base).toBe(0)
  })

  // Codex D37 código r1 #2 y r2 #2: un regreso de antes (D30) del renglón de $20 se valuó al promedio de la orden ($50). B′ (founder,
  // 5-dic): esa venta sigue con la regla de D33, sin liga; nunca resta de más y deja $30 (el límite que D33 ya tenía).
  it('🔴 D37 · B′: vale por área $80 y $20, el de $20 regresó antes al promedio: el nuevo sigue la regla de D33 y la venta queda en $30, nunca en −$30', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const renglon2 = await prisma.areaTicketLine.create({
      data: {
        areaTicketId: vale.id,
        clientLineId: 'r2',
        productNameSnapshot: 'Producto',
        quantity: N(1),
        unitPrice: N(120),
        taxAmount: N(0),
        total: N(120),
      },
    })
    const segundo = await prisma.orderItem.create({
      data: { orderId, productId: piezaId, quantity: 1, unitPrice: N(120), taxAmount: N(0), total: N(120), areaTicketLineId: renglon2.id },
    })
    await salidaDelVale(orderId, vale, renglon, 80, 2000)
    await salidaDelVale(orderId, vale, renglon2, 20, 1000)
    expect((await costo()) - base).toBe(10000)
    // El viejo, como antes de D33: el vale CUSTOMER_RETURN del segundo renglón y su movimiento sin `unitCost`.
    const viejo = await reembolso(orderId)
    const devolucion = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'REFUND_PAYMENT',
        sourceId: viejo.id,
        effectKind: 'CUSTOMER_RETURN',
        orderId,
        status: 'APPLIED',
        lines: {
          create: { effectKey: segundo.id, orderItemId: segundo.id, productId: piezaId, expectedQuantityBase: N(1), status: 'APPLIED' },
        },
      },
      include: { lines: true },
    })
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.ADJUSTMENT,
        quantity: N(1),
        previousStock: N(98),
        newStock: N(99),
        reference: viejo.id,
        postingLineId: devolucion.lines[0].id,
      },
    })
    expect((await costo()) - base).toBe(5000)
    const nuevo = await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(3000)
    // Sin liga: el costo de ventas lo lee como D33 (su costo guardado).
    const regreso = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId, reference: nuevo } })
    expect(regreso.unitCost?.toString()).toBe('20')
    expect(await prisma.inventoryReturnLink.count({ where: { returnMovementId: regreso.id } })).toBe(0)
  })

  // WARN 2 del full testing de D33: un regreso de antes (D30, sin liga) y uno nuevo del mismo renglón, con salidas a $50 y $80.
  // D33 valúa el viejo a su costo más alto ($80) y el nuevo queda en $50: sobran $15. B′ (founder, 5-dic): una venta con un regreso de
  // antes de D37 sigue así (límite aceptado: nunca resta de más).
  it('🔴 D37 · B′ · WARN 2: insumo con un regreso viejo y uno nuevo del mismo renglón (salidas a $50 y $80): sigue con D33 ($15)', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({ insumoKg: 1, costoKg: 50, cuando: new Date(Date.now() - 2000) })
    await salida(orderId, lineas[0], { insumoKg: 1, costoKg: 80 }, new Date(Date.now() - 1000))
    expect((await costo()) - base).toBe(13000)
    // El viejo, como antes de D33: anotó su renglón pero repuso sin liga (lo lee D30, al promedio: $65).
    const viejo = await reembolso(orderId)
    const anotado = await prisma.$transaction(tx =>
      anotarRegresoEnTx(tx, {
        venueId,
        orderId,
        refundPaymentId: viejo.id,
        motivo: 'Devolución: regresa al inventario',
        reponer: [{ orderItemId: renglonDe(orderId), productId: platilloId, cantidad: 1 }],
        noReponer: [],
      }),
    )
    if (anotado.postingId) await applyCustomerReturnPosting(anotado.postingId)
    await restockItem({ venueId, productId: platilloId, quantity: 1, refundPaymentId: viejo.id })
    expect((await costo()) - base).toBe(6500)
    const nuevo = await regresaPlatillo(orderId, 1)
    expect((await costo()) - base).toBe(1500)
    const regresos = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId, type: 'ADJUSTMENT', reference: nuevo }, take: 5 })
    expect(regresos).toHaveLength(1)
    expect(await prisma.rawMaterialReturnLink.count({ where: { returnMovementId: regresos[0].id } })).toBe(0)
  })

  it('🔴 D37 · B′ · WARN 2 en piezas: un regreso viejo y uno nuevo del mismo renglón (salidas a $40 y $10): sigue con D33 ($15)', async () => {
    const base = await costo()
    const { orderId, lineas } = await venta({ piezas: { cantidad: 1, costoUnitario: 40 }, cuando: new Date(Date.now() - 2000) })
    await salida(orderId, lineas[0], { piezas: { cantidad: 1, costoUnitario: 10 } }, new Date(Date.now() - 1000))
    expect((await costo()) - base).toBe(5000)
    // El viejo, como antes de D33: el vale CUSTOMER_RETURN y su movimiento, sin `unitCost` (D30 lo valúa al promedio: $25).
    const viejo = await reembolso(orderId)
    const vale = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'REFUND_PAYMENT',
        sourceId: viejo.id,
        effectKind: 'CUSTOMER_RETURN',
        orderId,
        status: 'APPLIED',
        lines: {
          create: {
            effectKey: renglonDe(orderId),
            orderItemId: renglonDe(orderId),
            productId: piezaId,
            expectedQuantityBase: N(1),
            status: 'APPLIED',
          },
        },
      },
      include: { lines: true },
    })
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.ADJUSTMENT,
        quantity: N(1),
        previousStock: N(98),
        newStock: N(99),
        reference: viejo.id,
        postingLineId: vale.lines[0].id,
      },
    })
    expect((await costo()) - base).toBe(2500)
    await regresanPiezas(orderId, 1)
    expect((await costo()) - base).toBe(1500)
  })

  // Codex D37 código r2 #1 (A′): el vale salió con su reserva a $20 y otro renglón cobrado en la caja sacó, sin reserva, una pieza a $80.
  // Devolver el renglón del vale (con una pieza de más: la receta o la cantidad cambió) acredita sus $20; los $80 del otro renglón,
  // que sigue vendido, no se tocan aunque esa salida guarde la orden como referencia.
  it('🔴 D37 · A′: lo que otro renglón sacó sin reserva no se acredita al devolver el renglón del vale ($80, no $0)', async () => {
    const base = await costo()
    const orderId = await pedido()
    const { vale, renglon } = await valeDe(orderId)
    const deCaja = await prisma.orderItem.create({
      data: { orderId, productId: piezaId, quantity: 1, unitPrice: N(120), taxAmount: N(0), total: N(120) },
    })
    await salidaDelVale(orderId, vale, renglon, 20, 2000)
    await salidaDelVale(orderId, vale, null, 80, 1000, deCaja.id)
    expect((await costo()) - base).toBe(10000)
    const refundId = await regresanPiezas(orderId, 2)
    expect((await costo()) - base).toBe(8000)
    // La pieza de más regresa sin costo, en una liga sin salida (así se sabe que es un regreso de D37).
    const regreso = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId, reference: refundId } })
    const ligas = await prisma.inventoryReturnLink.findMany({ where: { returnMovementId: regreso.id }, orderBy: { amount: 'desc' } })
    expect(ligas.map(l => [l.sourceMovementId != null, l.quantity.toString(), l.amount.toString()])).toEqual([
      [true, '1', '20'],
      [false, '1', '0'],
    ])
  })

  // Codex D37 código r3 #1: un vale por área descontó sin reserva dos porciones de 0.5 kg a $2.01, una por renglón (D37). D33 guardaba
  // UNA salida de 1 kg ($2.01); redondeadas por separado eran $1.01 + $1.01 = $2.02. Cada una cuenta lo que le toca del redondeo de lo
  // acumulado ($1.01 y $1.00): la venta cuesta $2.01, como con D33, y devolver las dos deja $0.
  it('🔴 D37 · r3 #1: dos salidas de 0.5 kg a $2.01 por renglón cuestan $2.01 (no $2.02) y devolverlas deja $0', async () => {
    const base = await costo()
    const orderId = await pedido()
    await valeDe(orderId)
    const segundo = await prisma.orderItem.create({
      data: { id: renglonDe(orderId, '-b'), orderId, productId: piezaId, quantity: 1, unitPrice: N(120), taxAmount: N(0), total: N(120) },
    })
    for (const [orderItemId, hace] of [
      [renglonDe(orderId), 2000],
      [segundo.id, 1000],
    ] as const) {
      await prisma.inventoryMovement.create({
        data: {
          inventoryId,
          type: MovementType.SALE,
          quantity: N(-0.5),
          unitCost: N(2.01),
          previousStock: N(100),
          newStock: N(99.5),
          reference: orderId,
          orderItemId,
          createdAt: new Date(Date.now() - hace),
        },
      })
    }
    expect((await costo()) - base).toBe(201)
    await regresanPiezas(orderId, 0.5)
    expect((await costo()) - base).toBe(100)
    await regresanPiezas(orderId, 0.5, true, '-b')
    expect((await costo()) - base).toBe(0)
  })

  // Codex D37 código r3 #2: tres porciones salieron a $20, $80 y $80. La primera regresa con «Reabastecer» (D37 la liga: $20). La
  // segunda se reembolsa sólo por importe y el GERENTE registra su entrada por la API de inventario con el folio de ESE reembolso: la
  // lectura de D30 la tomaba como regreso ($60) y la tercera, al ver un regreso sin liga, seguía la regla de D33 ($60): $40 de costo
  // contra los $20 de D33. Un ajuste a mano ya no puede llevar el folio de un reembolso; con otra referencia entra como siempre y no
  // cuenta como regreso.
  it('🔴 D37 · r3 #2: un ajuste a mano por la API con el folio de un reembolso se rechaza y no pasa como regreso', async () => {
    const base = await costo()
    const orderId = await vendido({
      renglones: [
        { clave: '-a', insumoKg: 1, costoKg: 20 },
        { clave: '-b', insumoKg: 1, costoKg: 80 },
        { clave: '-c', insumoKg: 1, costoKg: 80 },
      ],
    })
    expect((await costo()) - base).toBe(18000)
    await regresaPlatillo(orderId, 1, { clave: '-a' })
    expect((await costo()) - base).toBe(16000)

    const porImporte = await reembolso(orderId)
    const porLaApi = async (reference: string) => {
      const req = { params: { venueId, rawMaterialId }, body: { quantity: 1, type: RawMaterialMovementType.ADJUSTMENT, reference } }
      const res = { json: jest.fn() }
      const next = jest.fn()
      await ajustarInsumoPorLaApi(req as any, res as any, next)
      return { error: next.mock.calls[0]?.[0], respondio: res.json.mock.calls.length > 0 }
    }
    const conFolio = await porLaApi(porImporte.id)
    expect(conFolio.respondio).toBe(false)
    expect(conFolio.error?.statusCode).toBe(400)
    expect(conFolio.error?.message).toMatch(/folio de un reembolso/)
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId, reference: porImporte.id } })).toBe(0)
    expect((await costo()) - base).toBe(16000)

    // La entrada física se registra con otra referencia: entra al inventario y no le baja el costo a la venta.
    const sinFolio = await porLaApi('Entrada de lo devuelto')
    expect(sinFolio).toEqual({ error: undefined, respondio: true })
    expect((await costo()) - base).toBe(16000)

    // La tercera regresa ligada a su salida ($80): queda el costo de la segunda, que se reembolsó sin regresar al inventario.
    await regresaPlatillo(orderId, 1, { clave: '-c' })
    expect((await costo()) - base).toBe(8000)
  })

  // Codex D37 código r3 #3: con el insumo en negativo, el regreso en dos lotes ($80 y $20) dejaba que el primero pagara la deuda (D14)
  // y quedaba por vender el kilo de $20: $70 acumulados contra los $100 de D33. Con deuda, entra en UN lote al promedio, como D33.
  it('🔴 D37 · r3 #3: con el insumo en −1 kg, devolver 1 kg de $80 y 1 de $20 deja un lote de $50/kg y la venta siguiente cuesta $50', async () => {
    const cat = await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })
    const leche = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Leche',
        sku: `MP-D37-r3-3-${Date.now()}`,
        currentStock: N(-1),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(50),
        avgCostPerUnit: N(50),
      },
    })
    const malteada = await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: 'Malteada doble',
        sku: `SKU-D37-r3-3-${Date.now()}`,
        price: '200.00',
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        recipe: {
          create: {
            portionYield: 1,
            totalCost: N(100),
            lines: { create: [{ rawMaterialId: leche.id, quantity: N(2), unit: Unit.KILOGRAM }] },
          },
        },
      },
    })
    const base = await costo()
    const { orderId, lineas } = await venta({ sinSalida: true })
    for (const [importe, hace] of [
      [80, 3000],
      [20, 2000],
    ])
      await prisma.rawMaterialMovement.create({
        data: {
          rawMaterialId: leche.id,
          venueId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-1),
          unit: Unit.KILOGRAM,
          previousStock: N(0),
          newStock: N(0),
          costImpact: N(-importe),
          postingLineId: lineas[0],
          reference: orderId,
          createdAt: new Date(Date.now() - hace),
        },
      })
    // Otra venta sin existencia: el faltante sin lote (D14) a $50, que deja el insumo en −1 kg.
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId: leche.id,
        venueId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-1),
        unit: Unit.KILOGRAM,
        previousStock: N(0),
        newStock: N(-1),
        costImpact: N(-50),
        reference: `otra-venta-${orderId}`,
        createdAt: new Date(Date.now() - 1000),
      },
    })
    expect((await costo()) - base).toBe(15000)

    await regresaPlatillo(orderId, 1, { producto: malteada.id })
    expect((await costo()) - base).toBe(5000)
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId: leche.id, status: BatchStatus.ACTIVE }, take: 5 })
    expect(lotes.map(l => [l.remainingQuantity.toString(), l.costPerUnit.toString()])).toEqual([['1', '50']])
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: leche.id } })).currentStock.toString()).toBe('1')

    await deductStockFIFO(venueId, leche.id, 1, RawMaterialMovementType.USAGE, { reference: `venta-siguiente-${orderId}` })
    expect((await costo()) - base).toBe(10000)
  })
})
