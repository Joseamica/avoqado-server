/**
 * El costo de un pedido que se canceló no es costo de ventas (hz:a66e7173:D3).
 *
 * 🔴 POR QUÉ EXISTE: al cancelarse un pedido, `reverseSalePosting` devuelve los insumos al almacén, pero el costo de
 * ventas sólo sumaba las SALIDAS: la comida que nunca se hizo seguía contando como costo, y la utilidad bruta, el ISR
 * estimado y la póliza salían de más. Y el reporte de variación contaba ese consumo como costo real, contra un esperado
 * que sólo cuenta órdenes completadas.
 *
 * La regla: el pedido cancelado NUNCA cuenta, en el periodo en que salió (como el ingreso: orden cancelada → sin ingreso).
 * La fecha de la cancelación no importa y ningún periodo sale negativo.
 *
 * Contra PostgreSQL real: lo que se prueba es que la consulta llegue del movimiento a su vale de venta y de ahí al vale de
 * cancelación, y eso no lo dice un mock.
 */
import { BatchStatus, MovementType, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { getCostVarianceReport } from '@/services/dashboard/report.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

const N = (v: string | number) => new Prisma.Decimal(v)
const HORA = 60 * 60 * 1000
const DIA = 24 * HORA

describe('costo de una venta cancelada (hz:a66e7173:D3)', () => {
  let venueId: string, orgId: string
  let inventoryId: string, productId: string, rawMaterialId: string, loteDe50: string, loteDe60: string
  let ventaA: string, ventaC: string

  const ahora = Date.now()
  const estePeriodo = { from: new Date(ahora - HORA), to: new Date(ahora + HORA) }
  const mesPasado = { from: new Date(ahora - 45 * DIA), to: new Date(ahora - 35 * DIA) }

  /** Una venta ya aplicada: su vale, su línea y los movimientos que dejó (con el costo que se guardó al salir). */
  async function venta(args: {
    cuando?: Date
    insumo: Array<{ batchId: string; kg: number; costo: number | null }>
    piezas?: { cantidad: number; costoUnitario: number }
  }): Promise<string> {
    const cuando = args.cuando ?? new Date()
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `C-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        total: N(100),
        subtotal: N(100),
        taxAmount: N(0),
        tipAmount: N(0),
      },
    })
    const posting = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: order.id,
        effectKind: 'SALE',
        orderId: order.id,
        status: 'APPLIED',
        appliedAt: cuando,
      },
    })
    const linea = await prisma.inventoryPostingLine.create({
      data: { postingId: posting.id, effectKey: 'l1', productId, expectedQuantityBase: N(1), appliedQuantityBase: N(1), status: 'APPLIED' },
    })
    await prisma.rawMaterialMovement.createMany({
      data: args.insumo.map(i => ({
        rawMaterialId,
        venueId,
        batchId: i.batchId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-i.kg),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(100 - i.kg),
        costImpact: i.costo === null ? null : N(-i.costo),
        postingLineId: linea.id,
        reference: order.id,
        createdAt: cuando,
      })),
    })
    if (args.piezas) {
      await prisma.inventoryMovement.create({
        data: {
          inventoryId,
          type: MovementType.SALE,
          quantity: N(-args.piezas.cantidad),
          unitCost: N(args.piezas.costoUnitario),
          previousStock: N(100),
          newStock: N(100 - args.piezas.cantidad),
          postingLineId: linea.id,
          reference: order.id,
          createdAt: cuando,
        },
      })
    }
    return order.id
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org costo ${Date.now()}`, email: `c${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V costo ${Date.now()}`, slug: `vc-${Date.now()}` } })
    venueId = v.id

    const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `cc-${Date.now()}` } })
    const producto = await prisma.product.create({
      data: { venueId, categoryId: cat.id, name: 'Hamburguesa', sku: `SKU-C-${Date.now()}`, price: '100.00' },
    })
    productId = producto.id
    inventoryId = (await prisma.inventory.create({ data: { productId, venueId, currentStock: N(100) } })).id

    // El insumo cuesta HOY $55/kg; sus lotes costaron $50 y $60: el costo de ventas usa el del lote, el reporte de variación el de hoy.
    rawMaterialId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: 'Carne',
          sku: `MP-C-${Date.now()}`,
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
    const lote = (costo: number, dia: string) =>
      prisma.stockBatch.create({
        data: {
          rawMaterialId,
          venueId,
          batchNumber: `L${costo}-${Date.now()}`,
          initialQuantity: N(50),
          remainingQuantity: N(50),
          unit: Unit.KILOGRAM,
          costPerUnit: N(costo),
          receivedDate: new Date(dia),
          status: BatchStatus.ACTIVE,
        },
      })
    loteDe50 = (await lote(50, '2026-08-01')).id
    loteDe60 = (await lote(60, '2026-08-10')).id

    // A (se va a cancelar): 2 kg del lote de $50 + 1 kg del de $60 = $160 de insumo, y 3 piezas de $20 = $60.
    ventaA = await venta({
      insumo: [
        { batchId: loteDe50, kg: 2, costo: 100 },
        { batchId: loteDe60, kg: 1, costo: 60 },
      ],
      piezas: { cantidad: 3, costoUnitario: 20 },
    })
    // B (se queda): 1 kg del lote de $60.
    await venta({ insumo: [{ batchId: loteDe60, kg: 1, costo: 60 }] })
    // C (del mes pasado, se cancela HOY): 1 kg del lote de $50.
    ventaC = await venta({ cuando: new Date(ahora - 40 * DIA), insumo: [{ batchId: loteDe50, kg: 1, costo: 50 }] })
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('sin cancelar nada, el costo de ventas es la suma de lo que salió (no cambia)', async () => {
    // A: $160 de insumo + $60 de piezas; B: $60. C es del mes pasado.
    expect(await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)).toBe(28000)
    expect(await computePeriodCogsCents(venueId, mesPasado.from, mesPasado.to)).toBe(5000)
  })

  it('🔴 la venta cancelada deja de contar como costo de ventas: insumos Y piezas', async () => {
    expect((await reverseSalePosting({ venueId, orderId: ventaA, reason: 'pedido cancelado' })).outcome).toBe('REVERSED')

    // Sólo queda B ($60). Antes de D3 seguía en $280: la comida que nunca se hizo contaba como costo.
    expect(await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)).toBe(6000)
  })

  it('🔴 el pedido cancelado deja de contar en el periodo en que SALIÓ; cancelarlo hoy no le resta nada a hoy', async () => {
    // D: otra venta de hoy, $80.
    await venta({ insumo: [{ batchId: loteDe60, kg: 1, costo: 80 }] })
    expect((await reverseSalePosting({ venueId, orderId: ventaC, reason: 'pedido cancelado tarde' })).outcome).toBe('REVERSED')

    // C salió el mes pasado: ahí deja de contar (antes de D3 se quedaba en $50 para siempre).
    expect(await computePeriodCogsCents(venueId, mesPasado.from, mesPasado.to)).toBe(0)
    // Este periodo no se entera: B $60 + D $80.
    expect(await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)).toBe(14000)
  })

  it('🔴 la variación de costo no cuenta lo que salió por una venta cancelada (y sigue a costo de hoy, como el esperado)', async () => {
    const reporte = await getCostVarianceReport(venueId, estePeriodo.from, estePeriodo.to)

    // Quedan B y D: 2 kg × $55 de hoy = $110. A (3 kg, cancelada) ya no cuenta: antes de D3 decía (3 + 1 + 1) kg × $55 = $275.
    // C es del mes pasado y además se canceló.
    expect(reporte.costs.actual).toBe(110)
  })

  it('🔴 ningún tramo sale negativo: una cancelación tardía no resta donde se cancela, y los tramos suman lo mismo que el periodo', async () => {
    // F: una venta de hace 20 días ($90) que se cancela ahora, en un tramo sin ninguna otra salida.
    const hace20 = new Date(ahora - 20 * DIA)
    const ventaF = await venta({ cuando: hace20, insumo: [{ batchId: loteDe60, kg: 1, costo: 90 }] })
    const diaDeF = { from: new Date(hace20.getTime() - HORA), to: new Date(hace20.getTime() + HORA) }
    expect(await computePeriodCogsCents(venueId, diaDeF.from, diaDeF.to)).toBe(9000)
    await new Promise(r => setTimeout(r, 25))
    const corte = new Date()
    await new Promise(r => setTimeout(r, 25))
    expect((await reverseSalePosting({ venueId, orderId: ventaF, reason: 'pedido cancelado tarde' })).outcome).toBe('REVERSED')

    const antes = await computePeriodCogsCents(venueId, estePeriodo.from, new Date(corte.getTime() - 1))
    const despues = await computePeriodCogsCents(venueId, corte, estePeriodo.to)
    expect(antes).toBe(14000) // B $60 + D $80
    expect(despues).toBe(0) // en este tramo sólo hubo la cancelación de F: no es una salida y no resta
    expect(await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)).toBe(antes + despues)
    // F deja de contar donde salió.
    expect(await computePeriodCogsCents(venueId, diaDeF.from, diaDeF.to)).toBe(0)
  })

  // Codex r1 #1: la devolución sólo regresa lo que la venta había descontado HASTA ese momento. Si el proceso que aplica el vale
  // de venta seguía corriendo y descontó algo después, eso no volvió al almacén: sigue siendo costo y sigue siendo consumo.
  it('🔴 lo que la venta descontó DESPUÉS de cancelarse no se resta: no regresó al almacén', async () => {
    const ventaE = await venta({ insumo: [{ batchId: loteDe60, kg: 1, costo: 70 }] })
    expect((await reverseSalePosting({ venueId, orderId: ventaE, reason: 'pedido cancelado' })).outcome).toBe('REVERSED')
    const base = await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)
    expect(base).toBe(14000) // B $60 + D $80; E salió y se canceló

    const lineaDeE = await prisma.inventoryPostingLine.findFirstOrThrow({
      where: { posting: { venueId, sourceId: ventaE, effectKind: 'SALE' } },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: loteDe60,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-1),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(99),
        costImpact: N(-30),
        postingLineId: lineaDeE.id,
        reference: ventaE,
        createdAt: new Date(Date.now() + 5000), // después de la cancelación, sin depender del milisegundo
      },
    })

    expect(await computePeriodCogsCents(venueId, estePeriodo.from, estePeriodo.to)).toBe(base + 3000)
    // Y el reporte de variación lo cuenta como consumo: B, D y este kilo, a $55 de hoy.
    expect((await getCostVarianceReport(venueId, estePeriodo.from, estePeriodo.to)).costs.actual).toBe(165)
  })

  // Con «bruto − cancelado» en JavaScript, (1.105 − 1) × 100 = 10.4999… y la cancelación le quitaba un centavo a OTRA venta.
  it('🔴 cancelar un pedido no le quita un centavo a otra venta: $0.105 válidos siguen siendo 11 centavos', async () => {
    const hace25 = new Date(ahora - 25 * DIA)
    const dia = { from: new Date(hace25.getTime() - HORA), to: new Date(hace25.getTime() + HORA) }
    await venta({ cuando: hace25, insumo: [{ batchId: loteDe60, kg: 1, costo: 0.105 }] })
    const cancelada = await venta({ cuando: hace25, insumo: [{ batchId: loteDe60, kg: 1, costo: 1 }] })
    expect((await reverseSalePosting({ venueId, orderId: cancelada, reason: 'pedido cancelado' })).outcome).toBe('REVERSED')
    expect(await computePeriodCogsCents(venueId, dia.from, dia.to)).toBe(11)
  })
})
