/**
 * El reabasto sugerido y los días de cobertura no cuentan como consumo una venta cancelada (hz:7dc9092c:D6).
 *
 * Cuando un pedido se cancela, `reverseSalePosting` regresa sus insumos con un ADJUSTMENT positivo, pero las salidas USAGE
 * de la venta se quedan en el kardex. Quien sumaba sólo las USAGE para estimar la demanda pedía de más y decía menos días
 * de cobertura. El filtro es el mismo del costo de ventas (`salidaCancelada`): sólo la cancelación APLICADA saca la salida,
 * y sólo la que ya existía al cancelar. Contra PostgreSQL real.
 */
import { Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { getStockCoverageReport } from '@/services/dashboard/report.service'
import { getReorderSuggestions } from '@/services/dashboard/autoReorder.service'

const N = (v: string | number) => new Prisma.Decimal(v)

describe('consumo sin ventas canceladas — reabasto sugerido y días de cobertura (hz:7dc9092c:D6)', () => {
  const sello = `${Date.now()}`
  let orgId: string, venueId: string, otroVenueId: string, rawMaterialId: string

  /** Una venta con su vale SALE, una línea y su salida USAGE ligada, como la deja el motor de inventario. */
  async function venta(etiqueta: string, kg: number): Promise<{ orderId: string; lineId: string }> {
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `C-${etiqueta}-${sello}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
    })
    const posting = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: order.id,
        effectKind: 'SALE',
        orderId: order.id,
        status: 'APPLIED',
        appliedAt: new Date(),
      },
    })
    const linea = await prisma.inventoryPostingLine.create({
      data: {
        postingId: posting.id,
        effectKey: `l-${etiqueta}`,
        expectedQuantityBase: N(kg),
        appliedQuantityBase: N(kg),
        status: 'APPLIED',
      },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-kg),
        unit: Unit.KILOGRAM,
        previousStock: N(20),
        newStock: N(20 - kg),
        postingLineId: linea.id,
        reference: order.id,
      },
    })
    return { orderId: order.id, lineId: linea.id }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: `Org consumo ${sello}`, email: `c${sello}@t.mx`, phone: '5555555555' } })
    orgId = org.id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V consumo ${sello}`, slug: `vc-${sello}` } })).id
    otroVenueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V otro ${sello}`, slug: `vo-${sello}` } })).id
    rawMaterialId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: 'Queso',
          sku: `MP-C-${sello}`,
          currentStock: N(6),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(50), // por debajo del punto de reorden (aun con lo que regresa): entra a las sugerencias
          costPerUnit: N(100),
          avgCostPerUnit: N(100),
        },
      })
    ).id

    // 3 kg de una venta que se cancela y regresa: NO es consumo.
    const cancelada = await venta('cancelada', 3)
    // 2 kg de una venta vigente: sí.
    await venta('vigente', 2)
    // 4 kg de una venta cancelada que la cocina ya había empezado: su cancelación queda SKIPPED y lo descontado se queda
    // como consumo (hz:a66e7173:D1, familia 2b). Sí cuenta.
    const empezada = await venta('empezada', 4)
    await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: empezada.orderId,
        effectKind: 'CANCELLATION',
        orderId: empezada.orderId,
        status: 'SKIPPED',
      },
    })
    // 1 kg de una venta cuyo pedido se canceló en OTRO negocio con el mismo id de vale: no la saca.
    const ajena = await venta('ajena', 1)
    await prisma.inventoryPosting.create({
      data: {
        venueId: otroVenueId,
        sourceKind: 'ORDER',
        sourceId: ajena.orderId,
        effectKind: 'CANCELLATION',
        status: 'APPLIED',
        appliedAt: new Date(),
      },
    })
    // 1 kg viejo sin liga a su vale (anterior al 14-ago-2026): no se pudo revertir y sigue contando.
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-1),
        unit: Unit.KILOGRAM,
        previousStock: N(9),
        newStock: N(8),
      },
    })
    // 0.5 kg de merma: vacía el almacén y la cobertura la sigue contando (el reabasto no: sólo ventas).
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.SPOILAGE,
        quantity: N(-0.5),
        unit: Unit.KILOGRAM,
        previousStock: N(8),
        newStock: N(7.5),
      },
    })

    const r = await reverseSalePosting({ venueId, orderId: cancelada.orderId, reason: 'pedido cancelado' })
    expect(r.outcome).toBe('REVERSED')

    // 0.25 kg que la venta cancelada descontó DESPUÉS de cancelarse (un renglón que el barrido reintentó): la reversa no lo
    // devolvió, así que sigue siendo consumo (Codex r1 #1 de la rama de la nube). Las horas van en el pasado (venta hace 3 min,
    // cancelación hace 2, salida tardía hace 1): el reabasto sólo mira hasta «ahora».
    const hace = (min: number) => new Date(Date.now() - min * 60_000)
    await prisma.rawMaterialMovement.updateMany({ where: { postingLineId: cancelada.lineId }, data: { createdAt: hace(3) } })
    await prisma.inventoryPosting.updateMany({
      where: { venueId, sourceId: cancelada.orderId, effectKind: 'CANCELLATION' },
      data: { createdAt: hace(2) },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-0.25),
        unit: Unit.KILOGRAM,
        previousStock: N(11),
        newStock: N(10.75),
        postingLineId: cancelada.lineId,
        reference: cancelada.orderId,
        createdAt: hace(1),
      },
    })
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !otroVenueId) return
    const venues = [venueId, otroVenueId]
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: { in: venues } } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.stockBatch.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.order.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // Consumo de ventas que sí cuenta: 2 vigente + 4 empezada + 1 ajena + 1 viejo + 0.25 tardío = 8.25 (sin los 3 cancelados).
  it('🔴 días de cobertura: la venta cancelada no cuenta; la empezada, la ajena, lo viejo, lo tardío y la merma sí', async () => {
    const reporte = await getStockCoverageReport(venueId, { windowDays: 30 })
    const queso = reporte.materials.find(m => m.rawMaterialId === rawMaterialId)!
    expect(queso.consumedInWindow).toBe(8.75) // 8.25 de ventas + 0.5 de merma (con la cancelada: 11.75)
  })

  it('🔴 reabasto sugerido: la demanda deja fuera la venta cancelada', async () => {
    const r = await getReorderSuggestions(venueId)
    const queso = r.suggestions.find(s => s.rawMaterial.id === rawMaterialId)!
    // 90 días: 8.25 kg ⇒ 8.25 / 90 × 30 × 1.25 = 3.4375 ⇒ 4. Con la cancelada (11.25 kg) habría sido 5.
    expect(queso.suggestion.suggestedQuantity).toBe(4)
    // 30 días: 8.25 / 30 = 0.275 kg al día. Con la cancelada, 0.375.
    expect(queso.analysis.avgDailyUsage).toBeCloseTo(0.275, 6)
  })
})
