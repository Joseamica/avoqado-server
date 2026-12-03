/**
 * El reabasto sugerido y los días de cobertura no cuentan como consumo una venta cancelada (hz:7dc9092c:D6).
 *
 * Cuando un pedido de delivery se cancela, `reverseSalePosting` regresa sus insumos con un ADJUSTMENT positivo, pero
 * las salidas USAGE de la venta se quedan en el kardex. Quien sumaba sólo las USAGE para estimar la demanda pedía de
 * más y decía menos días de cobertura. Contra PostgreSQL real: el filtro es SQL (NOT EXISTS sobre el vale gemelo).
 */
import { Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { consumoDeVentasDelInsumo } from '@/services/inventory/consumoSinVentasCanceladas'
import { getStockCoverageReport } from '@/services/dashboard/report.service'
import { getReorderSuggestions } from '@/services/dashboard/autoReorder.service'

const N = (v: string | number) => new Prisma.Decimal(v)

describe('consumo sin ventas canceladas — reabasto sugerido y días de cobertura', () => {
  const sello = `${Date.now()}`
  let orgId: string, venueId: string, rawMaterialId: string
  let ordenCanceladaId: string, ordenVigenteId: string

  /** Una venta con su vale SALE, una línea y su salida USAGE ligada, como la deja el motor de inventario. */
  async function venta(etiqueta: string, kg: number): Promise<string> {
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
    return order.id
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: `Org consumo ${sello}`, email: `c${sello}@t.mx`, phone: '5555555555' } })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V consumo ${sello}`, slug: `vc-${sello}` } })
    venueId = v.id
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Queso',
        sku: `MP-C-${sello}`,
        currentStock: N(6),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(20), // por debajo del punto de reorden (aun con lo que regresó): entra a las sugerencias
        costPerUnit: N(100),
        avgCostPerUnit: N(100),
      },
    })
    rawMaterialId = mp.id

    ordenCanceladaId = await venta('cancelada', 3)
    ordenVigenteId = await venta('vigente', 2)
    // Una salida vieja sin liga a su vale (anterior al 14-ago-2026): no se pudo revertir y sigue contando.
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
    // Merma: sí vacía el almacén y la cobertura la sigue contando.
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

    const r = await reverseSalePosting({ venueId, orderId: ordenCanceladaId, reason: 'pedido cancelado por la app' })
    expect(r.outcome).toBe('REVERSED')
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  const ventana30 = () => {
    const hasta = new Date()
    return { desde: new Date(hasta.getTime() - 30 * 24 * 60 * 60 * 1000), hasta }
  }

  it('🔴 el consumo de ventas deja fuera la venta cancelada (2 + 1, no 3 + 2 + 1)', async () => {
    const { desde, hasta } = ventana30()
    const total = await consumoDeVentasDelInsumo(venueId, rawMaterialId, desde, hasta)
    expect(total.toString()).toBe('3')
  })

  it('🔴 la venta sigue contando mientras no se cancele: la cancelación es lo que la saca', async () => {
    const { desde, hasta } = ventana30()
    const antes = await consumoDeVentasDelInsumo(venueId, rawMaterialId, desde, hasta)
    await reverseSalePosting({ venueId, orderId: ordenVigenteId, reason: 'también se canceló' })
    const despues = await consumoDeVentasDelInsumo(venueId, rawMaterialId, desde, hasta)
    expect(antes.toString()).toBe('3')
    expect(despues.toString()).toBe('1') // sólo queda la salida vieja sin liga
  })

  it('🔴 días de cobertura: la venta cancelada no se cuenta; la merma y lo viejo sí', async () => {
    const reporte = await getStockCoverageReport(venueId, { windowDays: 30 })
    const queso = reporte.materials.find(m => m.rawMaterialId === rawMaterialId)!
    // 1 kg viejo + 0.5 kg de merma (las dos ventas ya se cancelaron en la prueba anterior).
    expect(queso.consumedInWindow).toBe(1.5)
  })

  it('🔴 reabasto sugerido: sin ventas canceladas en la demanda', async () => {
    const r = await getReorderSuggestions(venueId)
    const queso = r.suggestions.find(s => s.rawMaterial.id === rawMaterialId)!
    // Demanda de 90 días = 1 kg ⇒ 1/90 × 30 × 1.25 = 0.42 ⇒ 1. Con las canceladas (6 kg) habría sido 3.
    expect(queso.suggestion.suggestedQuantity).toBe(1)
    // Uso diario de 30 días = 1/30 ⇒ el stock (6 + 3 + 2 que regresaron = 11) alcanza 330 días. Con las canceladas, 55.
    expect(queso.suggestion.daysUntilStockout).toBeGreaterThanOrEqual(329)
    expect(queso.suggestion.daysUntilStockout).toBeLessThanOrEqual(330)
  })

  it('🔴 una salida de la venta escrita DESPUÉS de la cancelación sigue contando: ésa nunca regresó (Codex r1 #1)', async () => {
    // Un renglón que falló al cobrar y el barrido reintenta ya cancelada la venta: descuenta, y la reversa (que leyó las
    // salidas de ese momento) no lo devolvió. Excluirlo escondería consumo real.
    const { desde, hasta } = ventana30()
    const antes = await consumoDeVentasDelInsumo(venueId, rawMaterialId, desde, hasta)
    const venta = await prisma.inventoryPosting.findFirstOrThrow({
      where: { venueId, sourceId: ordenCanceladaId, effectKind: 'SALE' },
      include: { lines: true },
    })
    const reversa = await prisma.inventoryPosting.findFirstOrThrow({
      where: { venueId, sourceId: ordenCanceladaId, effectKind: 'CANCELLATION' },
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
        postingLineId: venta.lines[0].id,
        reference: ordenCanceladaId,
        createdAt: new Date(reversa.createdAt.getTime() + 1000),
      },
    })
    const despues = await consumoDeVentasDelInsumo(venueId, rawMaterialId, new Date(desde), new Date(hasta.getTime() + 5000))
    expect(despues.minus(antes).toString()).toBe('0.25')
  })

  it('no confunde negocios: una reversa de otro negocio con el mismo id de pedido no saca la venta', async () => {
    const otraOrg = await prisma.organization.create({ data: { name: `Org otra ${sello}`, email: `o${sello}@t.mx`, phone: '5555555555' } })
    const otro = await prisma.venue.create({ data: { organizationId: otraOrg.id, name: `V otra ${sello}`, slug: `vo-${sello}` } })
    try {
      const ordenId = await venta('tercera', 4)
      await prisma.inventoryPosting.create({
        data: {
          venueId: otro.id,
          sourceKind: 'ORDER',
          sourceId: ordenId,
          effectKind: 'CANCELLATION',
          status: 'APPLIED',
          appliedAt: new Date(),
        },
      })
      const { desde, hasta } = ventana30()
      expect((await consumoDeVentasDelInsumo(venueId, rawMaterialId, desde, new Date(hasta.getTime() + 5000))).toString()).toBe('5.25') // 4 + 1 viejo + 0.25 tardío
    } finally {
      await prisma.inventoryPosting.deleteMany({ where: { venueId: otro.id } })
      await prisma.venue.deleteMany({ where: { id: otro.id } })
      await prisma.organization.deleteMany({ where: { id: otraOrg.id } })
    }
  })
})
