/**
 * Pedido de reparto cancelado: decide la pantalla de cocina (hz:a66e7173:D1, familia 2b, promesa v9).
 *
 * Si nadie lo empezó, los insumos regresan como hoy; si la cocina ya lo empezó, se quedan como consumo normal y un vale
 * `CANCELLATION` SKIPPED lo recuerda para los avisos repetidos. Contra Postgres real: los candados y lo que leen los reportes sólo
 * los puede decir la base.
 */
import { BatchStatus, FeatureCategory, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { deductStockFIFOInTx } from '@/services/dashboard/fifoBatch.service'
import { getCostVarianceReport } from '@/services/dashboard/report.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { bumpKdsOrder, recallKdsOrder, updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
/** El `skipReason` del vale CANCELLATION que guarda «la cocina ya lo había empezado» (escrito aquí para compilar sin el arreglo). */
const PREPARADO = 'PREPARADO_ANTES_DE_CANCELAR'

describe('pedido de reparto cancelado: decide la pantalla de cocina (hz:a66e7173:D1, 2b)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []

  async function negocio() {
    const s = sufijo()
    const org = await prisma.organization.create({ data: { name: `Org 2b ${s}`, email: `2b-${s}@avoqado.test`, phone: '5550000000' } })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `2b ${s}`, slug: `dosb-${s}`, status: 'ACTIVE' } })
    venueIds.push(venue.id)
    return venue.id
  }

  async function insumoConLote(venueId: string, stock: number) {
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Tortilla ${sufijo()}`,
        sku: `TOR-${sufijo()}`,
        currentStock: N(stock),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
    await prisma.stockBatch.create({
      data: {
        venueId,
        rawMaterialId: mp.id,
        batchNumber: `L-${sufijo()}`,
        initialQuantity: N(stock),
        remainingQuantity: N(stock),
        unit: Unit.KILOGRAM,
        costPerUnit: N(10),
        receivedDate: new Date('2026-11-01T12:00:00Z'),
        status: BatchStatus.ACTIVE,
      },
    })
    return mp.id
  }

  /** Un pedido cuya venta YA descontó `kilos` del insumo (vale SALE APPLIED con su movimiento USAGE). */
  async function pedidoDescontado(venueId: string, rawMaterialId: string, kilos: number, externalId?: string) {
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `DLV-${sufijo()}`,
        externalId: externalId ?? null,
        type: 'DELIVERY',
        total: N(100),
        subtotal: N(100),
        taxAmount: N(0),
        tipAmount: N(0),
      },
    })
    const venta = await prisma.inventoryPosting.create({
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
      data: { postingId: venta.id, effectKey: 'l1', expectedQuantityBase: N(kilos), appliedQuantityBase: N(kilos), status: 'APPLIED' },
    })
    await prisma.$transaction(tx =>
      deductStockFIFOInTx(tx, venueId, rawMaterialId, kilos, RawMaterialMovementType.USAGE, { postingLineId: linea.id }),
    )
    return { orderId: order.id, ventaId: venta.id }
  }

  /** El vale de la decisión «la cocina ya lo había empezado», como lo deja la cancelación (PR B). */
  const decisionPreparado = (venueId: string, orderId: string) =>
    prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: orderId,
        effectKind: 'CANCELLATION',
        orderId,
        status: 'SKIPPED',
        skipReason: PREPARADO,
      },
    })

  const saldo = async (rawMaterialId: string) =>
    (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()

  const hoy = () => ({ desde: new Date(Date.now() - 3_600_000), hasta: new Date(Date.now() + 3_600_000) })

  beforeAll(async () => {
    await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
  })

  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: { venueId: { in: venueIds } } } })
      await prisma.kdsOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: { in: venueIds } } } })
      await prisma.inventoryPosting.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.order.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  describe('PR A · el ejecutor y los lectores respetan la decisión «ya preparado»', () => {
    it('🔴 con el vale SKIPPED «ya preparado», la devolución no regresa nada y el vale de venta sigue vivo', async () => {
      const venueId = await negocio()
      const mp = await insumoConLote(venueId, 10)
      const p = await pedidoDescontado(venueId, mp, 2)
      await decisionPreparado(venueId, p.orderId)

      expect(await reverseSalePosting({ venueId, orderId: p.orderId, reason: 'cancelado por Uber' })).toEqual({
        outcome: 'NOTHING_TO_REVERSE',
        movements: 0,
      })
      // Un aviso repetido tampoco.
      expect((await reverseSalePosting({ venueId, orderId: p.orderId, reason: 'cancelado por Uber' })).outcome).toBe('NOTHING_TO_REVERSE')
      expect(await saldo(mp)).toBe('8')
      expect((await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: p.ventaId } })).status).toBe('APPLIED')
    })

    it('con «ya preparado», un vale de venta que no terminaba se cancela como hoy: el barrido no lo resta sobre un conteo (Codex r8 #1)', async () => {
      const venueId = await negocio()
      const order = await prisma.order.create({
        data: { venueId, orderNumber: `DLV-${sufijo()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
      })
      const venta = await prisma.inventoryPosting.create({
        data: { venueId, sourceKind: 'ORDER', sourceId: order.id, effectKind: 'SALE', orderId: order.id, status: 'PENDING' },
      })
      await decisionPreparado(venueId, order.id)

      expect((await reverseSalePosting({ venueId, orderId: order.id, reason: 'cancelado' })).outcome).toBe('NOTHING_TO_REVERSE')
      const v = await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: venta.id } })
      expect(v.status).toBe('SKIPPED')
      expect(v.skipReason).toBe('ORDER_CANCELLED')
    })

    it('sin decisión (la cancelación de hoy): devuelve lo descontado, como siempre', async () => {
      const venueId = await negocio()
      const mp = await insumoConLote(venueId, 10)
      const p = await pedidoDescontado(venueId, mp, 2)

      expect(await reverseSalePosting({ venueId, orderId: p.orderId, reason: 'cancelado' })).toEqual({ outcome: 'REVERSED', movements: 1 })
      expect(await saldo(mp)).toBe('10')
      expect((await reverseSalePosting({ venueId, orderId: p.orderId, reason: 'cancelado' })).outcome).toBe('ALREADY_REVERSED')
      expect(await saldo(mp)).toBe('10')
    })

    it('🔴 el costo de ventas y la variación cuentan lo preparado (SKIPPED) y siguen sin contar lo devuelto (APPLIED)', async () => {
      const venueId = await negocio()
      const mp = await insumoConLote(venueId, 10)
      const preparado = await pedidoDescontado(venueId, mp, 2)
      await decisionPreparado(venueId, preparado.orderId)
      const devuelto = await pedidoDescontado(venueId, mp, 3)
      await reverseSalePosting({ venueId, orderId: devuelto.orderId, reason: 'cancelado' })

      const { desde, hasta } = hoy()
      // Sólo los 2 kg preparados, a $10: $20.00 = 2,000 centavos. Lo devuelto (3 kg) no cuenta.
      expect(await computePeriodCogsCents(venueId, desde, hasta)).toBe(2000)
      expect((await getCostVarianceReport(venueId, desde, hasta)).costs.actual).toBe(20)
    })
  })

  describe('PR A · la pantalla de cocina conserva la señal de «empezó»', () => {
    async function comanda(venueId: string, status: 'NEW' | 'COMPLETED' = 'NEW') {
      return prisma.kdsOrder.create({
        data: {
          venueId,
          orderNumber: `K-${sufijo()}`,
          orderType: 'DELIVERY',
          status,
          ...(status === 'COMPLETED' ? { completedAt: new Date() } : {}),
          items: { create: [{ productName: 'Taco', quantity: 2 }] },
        },
      })
    }

    it.each(['READY', 'COMPLETED'])('🔴 `PUT …/status` a %s deja `startedAt` aunque nunca pasó por Preparando', async estado => {
      const venueId = await negocio()
      const k = await comanda(venueId)
      await updateKdsOrderStatus(venueId, k.id, estado)
      await updateKdsOrderStatus(venueId, k.id, 'NEW')
      const despues = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: k.id } })
      expect(despues.status).toBe('NEW')
      expect(despues.startedAt).not.toBeNull()
    })

    it('🔴 «Listo» de un toque (`bump`) y luego `PUT …/status` NEW deja `startedAt` (Codex r8 #3)', async () => {
      const venueId = await negocio()
      const k = await comanda(venueId)
      await bumpKdsOrder(venueId, k.id)
      await updateKdsOrderStatus(venueId, k.id, 'NEW')
      const despues = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: k.id } })
      expect(despues.status).toBe('NEW')
      expect(despues.startedAt).not.toBeNull()
    })

    it('una comanda que sigue en Nuevo no gana `startedAt` con un `PUT` a NEW', async () => {
      const venueId = await negocio()
      const k = await comanda(venueId)
      await updateKdsOrderStatus(venueId, k.id, 'NEW')
      expect((await prisma.kdsOrder.findUniqueOrThrow({ where: { id: k.id } })).startedAt).toBeNull()
    })

    it('🔴 «Deshacer» una comanda terminada la regresa a Nuevo con `startedAt`', async () => {
      const venueId = await negocio()
      const k = await comanda(venueId, 'COMPLETED')
      await recallKdsOrder(venueId, k.id)
      const despues = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: k.id } })
      expect(despues.status).toBe('NEW')
      expect(despues.completedAt).toBeNull()
      expect(despues.startedAt).not.toBeNull()
    })

    it('«Deshacer» conserva el `startedAt` que ya tenía', async () => {
      const venueId = await negocio()
      const k = await comanda(venueId, 'COMPLETED')
      const antes = new Date('2026-12-01T10:00:00Z')
      await prisma.kdsOrder.update({ where: { id: k.id }, data: { startedAt: antes } })
      await recallKdsOrder(venueId, k.id)
      expect((await prisma.kdsOrder.findUniqueOrThrow({ where: { id: k.id } })).startedAt?.toISOString()).toBe(antes.toISOString())
    })
  })
})
