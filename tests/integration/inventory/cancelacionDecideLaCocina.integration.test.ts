/**
 * Pedido de reparto cancelado: decide la pantalla de cocina (hz:a66e7173:D1, familia 2b, promesa v9).
 *
 * Si nadie lo empezó, los insumos regresan como hoy; si la cocina ya lo empezó, se quedan como consumo normal y un vale
 * `CANCELLATION` SKIPPED lo recuerda para los avisos repetidos. Contra Postgres real: los candados y lo que leen los reportes sólo
 * los puede decir la base.
 */
import { BatchStatus, FeatureCategory, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { deductStockFIFOInTx } from '@/services/dashboard/fifoBatch.service'
import { getCostVarianceReport } from '@/services/dashboard/report.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { bumpKdsOrder, recallKdsOrder, updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'

import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
/** El `skipReason` del vale CANCELLATION que guarda «la cocina ya lo había empezado» (escrito aquí para compilar sin el arreglo). */
const PREPARADO = 'PREPARADO_ANTES_DE_CANCELAR'

describe('pedido de reparto cancelado: decide la pantalla de cocina (hz:a66e7173:D1, 2b)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  const staffIds: string[] = []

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
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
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

  describe('PR B · la cancelación decide con la comanda bajo candado', () => {
    /** Un pedido de Uber cuya venta ya descontó 2 kg, con su comanda en `estado` (o sin comanda). */
    async function pedidoDeUber(estado: 'NEW' | 'PREPARING' | 'READY' | 'COMPLETED' | null, version: 0 | 1 = 0) {
      const venueId = await negocio()
      const mp = await insumoConLote(venueId, 10)
      const ext = `uber-${sufijo()}`
      const p = await pedidoDescontado(venueId, mp, 2, `UBER_EATS:${ext}`)
      let kdsId: string | null = null
      if (estado) {
        const k = await prisma.kdsOrder.create({
          data: {
            venueId,
            orderId: p.orderId,
            orderNumber: `K-${sufijo()}`,
            orderType: 'DELIVERY',
            status: estado,
            preparationVersion: version,
            items: {
              create: [
                version === 1
                  ? {
                      productName: 'Taco',
                      quantity: 2,
                      preparation: { HELD: 0, PENDING: 1, PREPARING: 0, READY: 1, DELIVERED: 0, CANCELLED: 0 },
                    }
                  : { productName: 'Taco', quantity: 2 },
              ],
            },
          },
        })
        kdsId = k.id
      }
      return { venueId, mp, ext, kdsId, ...p }
    }

    const cancelar = (ext: string) => cancelDeliveryOrder(ext, 'UBER_EATS' as never, 'cancelado por Uber')
    const decision = (venueId: string, orderId: string) =>
      prisma.inventoryPosting.findFirst({ where: { venueId, sourceId: orderId, effectKind: 'CANCELLATION' } })

    it('(1) comanda en Nuevo: regresa como hoy', async () => {
      const p = await pedidoDeUber('NEW')
      expect((await cancelar(p.ext)).outcome).toBe('CANCELLED')
      expect(await saldo(p.mp)).toBe('10')
      expect((await decision(p.venueId, p.orderId))?.status).toBe('APPLIED')
      expect(await prisma.kdsOrder.count({ where: { orderId: p.orderId } })).toBe(0)
    })

    it('🔴 (2) comanda en Preparando: no regresa, ni con el aviso repetido; bitácora y costo de ventas la cuentan', async () => {
      const p = await pedidoDeUber('PREPARING')
      expect((await cancelar(p.ext)).outcome).toBe('CANCELLED')
      expect((await cancelar(p.ext)).outcome).toBe('ALREADY_CANCELLED')
      expect(await saldo(p.mp)).toBe('8')
      const d = await decision(p.venueId, p.orderId)
      expect(d).toMatchObject({ status: 'SKIPPED', skipReason: PREPARADO })
      expect(JSON.stringify(d?.payloadSnapshot)).toContain('PREPARING')
      expect(await prisma.kdsOrder.count({ where: { orderId: p.orderId } })).toBe(0)
      const bitacora = await prisma.activityLog.findMany({ where: { venueId: p.venueId, action: 'DELIVERY_CANCELLED_ALREADY_PREPARED' } })
      expect(bitacora).toHaveLength(1)
      expect(bitacora[0].entityId).toBe(p.orderId)
      const { desde, hasta } = hoy()
      expect(await computePeriodCogsCents(p.venueId, desde, hasta)).toBe(2000)
    })

    it('🔴 (3) Preparando, «Terminar» y luego «Deshacer»: no regresa (pasó por Preparando)', async () => {
      const p = await pedidoDeUber('NEW')
      await updateKdsOrderStatus(p.venueId, p.kdsId!, 'PREPARING')
      await bumpKdsOrder(p.venueId, p.kdsId!)
      await recallKdsOrder(p.venueId, p.kdsId!)
      await cancelar(p.ext)
      expect(await saldo(p.mp)).toBe('8')
      expect((await decision(p.venueId, p.orderId))?.status).toBe('SKIPPED')
    })

    it('(3b) «Listo» por error y «Deshacer» sin pasar por Preparando: regresa como hoy (Codex r9 #1)', async () => {
      const p = await pedidoDeUber('NEW')
      await bumpKdsOrder(p.venueId, p.kdsId!)
      await recallKdsOrder(p.venueId, p.kdsId!)
      await cancelar(p.ext)
      expect(await saldo(p.mp)).toBe('10')
      expect((await decision(p.venueId, p.orderId))?.status).toBe('APPLIED')
    })

    it('🔴 (4) comanda en Listo (`PUT …/status` READY): no regresa', async () => {
      const p = await pedidoDeUber('NEW')
      await updateKdsOrderStatus(p.venueId, p.kdsId!, 'READY')
      await cancelar(p.ext)
      expect(await saldo(p.mp)).toBe('8')
    })

    it('(4b) empezado con el vale de venta sin terminar: no deja decisión y el vale se cierra como hoy (Codex r9 #2)', async () => {
      const p = await pedidoDeUber('PREPARING')
      await prisma.inventoryPosting.update({ where: { id: p.ventaId }, data: { status: 'PENDING' } })
      await cancelar(p.ext)
      // Como hoy: el vale de venta se cierra y lo que alcanzó a descontar regresa (no queda la decisión «ya preparado»).
      expect((await decision(p.venueId, p.orderId))?.status).toBe('APPLIED')
      expect((await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: p.ventaId } })).skipReason).toBe('ORDER_CANCELLED')
      expect(await saldo(p.mp)).toBe('10')
    })

    it('la bitácora de la decisión lleva a quien canceló desde la cocina (Codex r9 #3)', async () => {
      const p = await pedidoDeUber('PREPARING')
      const staff = await prisma.staff.create({ data: { firstName: 'Cocina', lastName: 'Dosb', email: `cocina-${sufijo()}@avoqado.test` } })
      staffIds.push(staff.id)
      await cancelDeliveryOrder(p.ext, 'UBER_EATS' as never, 'el negocio no pudo prepararlo', staff.id)
      const fila = await prisma.activityLog.findFirstOrThrow({
        where: { venueId: p.venueId, action: 'DELIVERY_CANCELLED_ALREADY_PREPARED' },
      })
      expect(fila.staffId).toBe(staff.id)
    })

    it('🔴 (5) comanda por producto con un producto Listo (aunque la comanda diga Nuevo): no regresa', async () => {
      const p = await pedidoDeUber('NEW', 1)
      await cancelar(p.ext)
      expect(await saldo(p.mp)).toBe('8')
      expect((await decision(p.venueId, p.orderId))?.status).toBe('SKIPPED')
    })

    it('🔴 (6) la cocina avanza la comanda mientras la cancelación espera su fila: decide con lo guardado', async () => {
      const p = await pedidoDeUber('NEW')
      let soltar: () => void = () => undefined
      const puedeTerminar = new Promise<void>(r => (soltar = r))
      let avisar: (pid: number) => void = () => undefined
      const pidCocina = new Promise<number>(r => (avisar = r))
      const cocina = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "KdsOrder" WHERE id = ${p.kdsId} FOR UPDATE`
          await tx.kdsOrder.update({ where: { id: p.kdsId! }, data: { status: 'PREPARING', startedAt: new Date() } })
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
          avisar(Number(pid))
          await puedeTerminar
        },
        { timeout: 30_000 },
      )
      const pid = await aTiempo(pidCocina, 10_000, 'la cocina no tomó su fila')
      const cancelacion = cancelar(p.ext)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /KdsOrder/ })).not.toBeNull()
      soltar()
      await cocina
      expect((await aTiempo(cancelacion, 20_000, 'la cancelación no terminó')).outcome).toBe('CANCELLED')
      expect(await saldo(p.mp)).toBe('8')
      expect((await decision(p.venueId, p.orderId))?.status).toBe('SKIPPED')
    })

    it('(7) sin pantalla de cocina: regresa como hoy', async () => {
      const p = await pedidoDeUber(null)
      await cancelar(p.ext)
      expect(await saldo(p.mp)).toBe('10')
      expect(await prisma.activityLog.count({ where: { venueId: p.venueId, action: 'DELIVERY_CANCELLED_ALREADY_PREPARED' } })).toBe(0)
    })
  })
})
