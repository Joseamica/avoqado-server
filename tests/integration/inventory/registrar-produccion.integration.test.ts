/**
 * hz:ddfcd1d0:D4 (dirección B) — «Registrar producción» contra PostgreSQL real: la corrida con su clave va en la MISMA
 * transacción que los lotes, así que dos envíos a la vez, un reintento tras perder la respuesta o una recarga suman UNA vez.
 * Y una entrada que llega con el insumo en negativo (ventas por receta sin piezas, D14) paga primero la deuda.
 *
 * El cuadre de cada paso:  max(saldo, 0) == Σ remainingQuantity de los lotes ACTIVE.
 */
import { BatchStatus, FeatureCategory, InterVenueTransferMode, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { registrarProduccion } from '@/services/inventory/produccion.service'
import {
  approveInterVenueTransfer,
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const num = (v: Prisma.Decimal | null | undefined) => (v == null ? null : Number(v.toString()))

describe('D4 · Registrar producción (corrida con clave en la misma transacción)', () => {
  let orgId: string, venueId: string, otroVenueId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: `Org d4 ${tag()}`, email: `d4-${tag()}@t.mx`, phone: '5555555555' } })
    orgId = org.id
    const [v1, v2] = await Promise.all([
      prisma.venue.create({ data: { organizationId: orgId, name: `V d4 ${tag()}`, slug: `vd4-${tag()}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId: orgId, name: `V2 d4 ${tag()}`, slug: `vd4b-${tag()}`, status: 'ACTIVE' } }),
    ])
    venueId = v1.id
    otroVenueId = v2.id
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [
        { venueId, featureId: feature.id, monthlyPrice: 0 },
        { venueId: otroVenueId, featureId: feature.id, monthlyPrice: 0 },
      ],
    })
  })

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !otroVenueId) return
    const venues = { in: [venueId, otroVenueId] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryProductionRun.deleteMany({ where: { venueId: venues } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  async function piezaHorneada(opts: { stock?: number; venue?: string; producedInHouse?: boolean; costo?: number } = {}) {
    const rm = await prisma.rawMaterial.create({
      data: {
        venueId: opts.venue ?? venueId,
        name: `Concha horneada ${tag()}`,
        sku: `CH-${tag()}`,
        currentStock: N(opts.stock ?? 0),
        unit: Unit.PIECE,
        unitType: UnitType.COUNT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(opts.costo ?? 0),
        avgCostPerUnit: N(opts.costo ?? 0),
        producedInHouse: opts.producedInHouse ?? true,
      },
    })
    return rm.id
  }

  async function cuadre(rawMaterialId: string) {
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId, status: BatchStatus.ACTIVE }, take: 100 })
    const suma = lotes.reduce((a, l) => a.add(l.remainingQuantity.toString()), N(0))
    const saldo = N(rm.currentStock.toString())
    return { saldo: num(saldo), sumaLotes: num(suma), cuadra: Prisma.Decimal.max(saldo, 0).equals(suma) }
  }

  it('suma 40 una sola vez aunque lleguen dos envíos con la misma clave al mismo tiempo', async () => {
    const id = await piezaHorneada()
    const clave = `prod-a-la-vez-${tag()}`
    const pedido = { idempotencyKey: clave, items: [{ rawMaterialId: id, quantity: 40 }] }

    const [a, b] = await Promise.all([registrarProduccion(venueId, undefined, pedido), registrarProduccion(venueId, undefined, pedido)])

    expect([a.replayed, b.replayed].sort()).toEqual([false, true])
    expect(a.runId).toBe(b.runId)
    expect(await cuadre(id)).toEqual({ saldo: 40, sumaLotes: 40, cuadra: true })
    expect(await prisma.inventoryProductionRun.count({ where: { venueId, idempotencyKey: clave } })).toBe(1)
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId: id } })).toBe(1)
  })

  it('un reintento tras perder la respuesta devuelve lo guardado y no vuelve a sumar', async () => {
    const id = await piezaHorneada()
    const pedido = { idempotencyKey: `prod-reintento-${tag()}`, items: [{ rawMaterialId: id, quantity: 12 }] }
    const primero = await registrarProduccion(venueId, undefined, pedido)
    const reintento = await registrarProduccion(venueId, undefined, { ...pedido, items: [{ rawMaterialId: id, quantity: 12.0 }] })

    expect(reintento).toEqual({ ...primero, replayed: true })
    expect(await cuadre(id)).toEqual({ saldo: 12, sumaLotes: 12, cuadra: true })
  })

  it('la misma clave con otra cantidad: 409 y nada cambia', async () => {
    const id = await piezaHorneada()
    const clave = `prod-otra-${tag()}`
    await registrarProduccion(venueId, undefined, { idempotencyKey: clave, items: [{ rawMaterialId: id, quantity: 5 }] })
    await expect(
      registrarProduccion(venueId, undefined, { idempotencyKey: clave, items: [{ rawMaterialId: id, quantity: 6 }] }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PRODUCTION_KEY_REUSED' })
    expect(await cuadre(id)).toEqual({ saldo: 5, sumaLotes: 5, cuadra: true })
  })

  it('con el insumo en −5 (ventas sin piezas), registrar 3 deja −2, el lote agotado y el movimiento −5 → −2', async () => {
    const id = await piezaHorneada({ stock: -5 })
    await registrarProduccion(venueId, undefined, { idempotencyKey: `prod-deuda-${tag()}`, items: [{ rawMaterialId: id, quantity: 3 }] })

    expect(await cuadre(id)).toEqual({ saldo: -2, sumaLotes: 0, cuadra: true })
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId: id }, take: 10 })
    expect(lotes.map(l => [num(l.initialQuantity), num(l.remainingQuantity), l.status])).toEqual([[3, 0, BatchStatus.DEPLETED]])
    const mov = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { rawMaterialId: id } })
    expect({
      type: mov.type,
      reason: mov.reason,
      batchId: mov.batchId,
      previo: num(mov.previousStock),
      nuevo: num(mov.newStock),
      ref: mov.reference?.startsWith('produccion:'),
    }).toEqual({ type: RawMaterialMovementType.ADJUSTMENT, reason: 'Producción', batchId: lotes[0].id, previo: -5, nuevo: -2, ref: true })
  })

  it('un insumo sin «Lo hacemos aquí» o de otra sucursal: no escribe nada (ni la corrida)', async () => {
    const comprado = await piezaHorneada({ producedInHouse: false })
    const ajeno = await piezaHorneada({ venue: otroVenueId })
    const clave = `prod-rechazo-${tag()}`
    await expect(
      registrarProduccion(venueId, undefined, { idempotencyKey: clave, items: [{ rawMaterialId: comprado, quantity: 1 }] }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'NOT_PRODUCED_IN_HOUSE' })
    await expect(
      registrarProduccion(venueId, undefined, { idempotencyKey: `${clave}-b`, items: [{ rawMaterialId: ajeno, quantity: 1 }] }),
    ).rejects.toMatchObject({ statusCode: 404 })
    expect(await prisma.inventoryProductionRun.count({ where: { venueId, idempotencyKey: { startsWith: clave } } })).toBe(0)
    expect(await cuadre(comprado)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
  })

  it('Codex r4 #2: un traslado a $4 sobre la pieza horneada conserva su costo en el lote y NO cambia el costo del insumo', async () => {
    const origen = await piezaHorneada({ venue: otroVenueId, producedInHouse: false, costo: 4 })
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: origen,
        venueId: otroVenueId,
        batchNumber: `O-${tag()}`,
        initialQuantity: N(10),
        remainingQuantity: N(10),
        unit: Unit.PIECE,
        costPerUnit: N(4),
        receivedDate: new Date('2026-12-01T00:00:00Z'),
        status: BatchStatus.ACTIVE,
      },
    })
    await prisma.rawMaterial.update({ where: { id: origen }, data: { currentStock: N(10) } })
    const destino = await piezaHorneada()

    const t = await createInterVenueTransfer(
      venueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId: otroVenueId,
        destinationVenueId: venueId,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: 5 }],
      },
      'staff-d4',
    )
    await approveInterVenueTransfer(otroVenueId, t.id, 'staff-d4')
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(otroVenueId, t.id, { idempotencyKey: `d4-s-${tag()}`, items: [{ itemId, quantity: 5 }] }, 'staff-d4')
    await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: `d4-r-${tag()}`, items: [{ itemId, quantity: 5 }] }, 'staff-d4')

    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino } })
    expect([num(rm.currentStock), num(rm.costPerUnit)]).toEqual([5, 0])
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: destino } })
    expect(num(lote.costPerUnit)).toBe(4)

    // La siguiente horneada entra al costo del insumo ($0), no al de lo trasladado.
    await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-tras-${tag()}`,
      items: [{ rawMaterialId: destino, quantity: 10 }],
    })
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId: destino }, orderBy: { createdAt: 'asc' }, take: 10 })
    expect(lotes.map(l => num(l.costPerUnit))).toEqual([4, 0])
  })
})
