/**
 * hz:ddfcd1d0:D4 (dirección B) — «Registrar producción» contra PostgreSQL real: la corrida con su clave va en la MISMA
 * transacción que los lotes, así que dos envíos a la vez, un reintento tras perder la respuesta o una recarga suman UNA vez.
 * Y una entrada que llega con el insumo en negativo (ventas por receta sin piezas, D14) paga primero la deuda.
 *
 * El cuadre de cada paso:  max(saldo, 0) == Σ remainingQuantity de los lotes ACTIVE.
 */
import { BatchStatus, FeatureCategory, InterVenueTransferMode, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { deshacerProduccion, listarInsumosHechosAqui, registrarProduccion } from '@/services/inventory/produccion.service'
import { deductStockFIFO, markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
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

    expect(reintento).toEqual({ ...primero, replayed: true, undoneAt: null, undoneByName: null })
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

  // ── Dirección A (founder, 7-dic): la verdad la da el SERVIDOR ──────────────────────────────────────────────────────────────

  it('A: una producción que el panel no vio → 409 «¿Es otra tanda?» y no suma; con la que vio, suma y queda como la última', async () => {
    const id = await piezaHorneada()
    const primera = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-a1-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })

    // El PANADERO perdió la respuesta y vuelve a capturar 40 con la pantalla de antes (no vio la primera): otra clave.
    await expect(
      registrarProduccion(venueId, undefined, {
        idempotencyKey: `prod-a2-${tag()}`,
        items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRODUCTION_NEWER_EXISTS',
      details: {
        found: [
          expect.objectContaining({
            rawMaterialId: id,
            lastProductionRunId: primera.runId,
            unseen: [expect.objectContaining({ runId: primera.runId, quantity: '40', undoneAt: null })],
            moreUnseen: false,
          }),
        ],
      },
    })
    expect(await cuadre(id)).toEqual({ saldo: 40, sumaLotes: 40, cuadra: true })

    // «Sí, registrar otra»: lo visto ahora es la primera.
    const otra = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-a2-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: primera.runId }],
    })
    expect(otra.replayed).toBe(false)
    expect(await cuadre(id)).toEqual({ saldo: 80, sumaLotes: 80, cuadra: true })
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id }, select: { lastProductionRunId: true } })
    expect(rm.lastProductionRunId).toBe(otra.runId)

    // La lista enseña la última producción junto al campo.
    const lista = await listarInsumosHechosAqui(venueId, { search: (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).name })
    expect(lista.items[0].lastProduction).toEqual(expect.objectContaining({ runId: otra.runId, quantity: '40', undoneAt: null }))
  })

  it('A: dos pestañas con otra clave a la vez y lo mismo visto: suma UNA, la otra recibe la pregunta', async () => {
    const id = await piezaHorneada()
    const intento = (k: string) =>
      registrarProduccion(venueId, undefined, {
        idempotencyKey: `prod-pestana-${k}-${tag()}`,
        items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
      })
    const r = await Promise.allSettled([intento('a'), intento('b')])

    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rechazo = r.find(x => x.status === 'rejected') as PromiseRejectedResult
    expect(rechazo.reason).toMatchObject({ statusCode: 409, code: 'PRODUCTION_NEWER_EXISTS' })
    expect(await cuadre(id)).toEqual({ saldo: 40, sumaLotes: 40, cuadra: true })
  })

  // ── Deshacer producción ─────────────────────────────────────────────────────────────────────────────────────────────────────

  async function loteComprado(rawMaterialId: string, cantidad: number, costo: number, fecha: string) {
    await prisma.stockBatch.create({
      data: {
        rawMaterialId,
        venueId,
        batchNumber: `C-${tag()}`,
        initialQuantity: N(cantidad),
        remainingQuantity: N(cantidad),
        unit: Unit.PIECE,
        costPerUnit: N(costo),
        receivedDate: new Date(fecha),
        status: BatchStatus.ACTIVE,
      },
    })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { currentStock: { increment: cantidad } } })
  }

  it('deshacer recién registrada: sale del lote de la corrida (a su costo), no del lote comprado más viejo, y queda marcada', async () => {
    const id = await piezaHorneada()
    await loteComprado(id, 10, 4, '2026-12-01T00:00:00Z')
    const corrida = await registrarProduccion(venueId, 'staff-d4', {
      idempotencyKey: `prod-d1-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })
    expect(await cuadre(id)).toEqual({ saldo: 50, sumaLotes: 50, cuadra: true })

    const r = await deshacerProduccion(venueId, 'staff-d4', corrida.runId)

    expect(r.alreadyUndone).toBe(false)
    expect(await cuadre(id)).toEqual({ saldo: 10, sumaLotes: 10, cuadra: true })
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId: id }, orderBy: { receivedDate: 'asc' }, take: 10 })
    expect(lotes.map(l => [num(l.costPerUnit), num(l.remainingQuantity), l.status])).toEqual([
      [4, 10, BatchStatus.ACTIVE],
      [0, 0, BatchStatus.DEPLETED],
    ])
    const salida = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: id, reference: `deshacer-produccion:${corrida.runId}` },
      take: 10,
    })
    expect(salida.map(m => [m.type, m.reason, num(m.quantity), num(m.costImpact)])).toEqual([
      [RawMaterialMovementType.ADJUSTMENT, 'Producción deshecha', -40, 0],
    ])
    const run = await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: corrida.runId } })
    expect([run.undoneById, run.undoneAt instanceof Date]).toEqual(['staff-d4', true])
  })

  it('deshacer después de vender 30 de 40: queda en −30, los lotes en 0, y la siguiente horneada paga la deuda primero', async () => {
    const id = await piezaHorneada()
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-d2-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })
    // La CAJERA vende 30 conchas (la venta por receta resta la pieza horneada).
    await deductStockFIFO(venueId, id, 30, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })
    expect(await cuadre(id)).toEqual({ saldo: 10, sumaLotes: 10, cuadra: true })

    await deshacerProduccion(venueId, undefined, corrida.runId)
    expect(await cuadre(id)).toEqual({ saldo: -30, sumaLotes: 0, cuadra: true })

    await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-d2b-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: corrida.runId }],
    })
    expect(await cuadre(id)).toEqual({ saldo: 10, sumaLotes: 10, cuadra: true })
  })

  it('deshacer dos veces a la vez (doble toque, dos pestañas): deshace UNA vez; la otra dice «ya estaba deshecha»', async () => {
    const id = await piezaHorneada({ stock: 0 })
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-d3-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 12, lastSeenProductionRunId: null }],
    })
    const [a, b] = await Promise.all([deshacerProduccion(venueId, undefined, corrida.runId), deshacerProduccion(venueId, undefined, corrida.runId)])

    expect([a.alreadyUndone, b.alreadyUndone].sort()).toEqual([false, true])
    expect(await cuadre(id)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
    expect(
      await prisma.rawMaterialMovement.count({ where: { rawMaterialId: id, reference: `deshacer-produccion:${corrida.runId}` } }),
    ).toBe(1)
    // Y un tercero, más tarde (respuesta perdida y reintento): tampoco escribe.
    const c = await deshacerProduccion(venueId, undefined, corrida.runId)
    expect(c.alreadyUndone).toBe(true)
  })

  it('deshacer una corrida de otra sucursal: 404 y nada cambia', async () => {
    const id = await piezaHorneada()
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-d4-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 5, lastSeenProductionRunId: null }],
    })
    await expect(deshacerProduccion(otroVenueId, undefined, corrida.runId)).rejects.toMatchObject({
      statusCode: 404,
      code: 'PRODUCTION_RUN_NOT_FOUND',
    })
    expect(await cuadre(id)).toEqual({ saldo: 5, sumaLotes: 5, cuadra: true })
  })

  it('A (Codex r5 #2): su 40 perdido y luego 60 de otro panadero → la pregunta enseña las DOS, no sólo las 60', async () => {
    const id = await piezaHorneada()
    const suya = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-cadena-1-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })
    const otra = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-cadena-2-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 60, lastSeenProductionRunId: suya.runId }],
    })
    const e = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-cadena-3-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    }).catch(err => err)
    expect(e.code).toBe('PRODUCTION_NEWER_EXISTS')
    expect(e.details.found[0].unseen.map((u: { runId: string; quantity: string }) => [u.runId, u.quantity])).toEqual([
      [otra.runId, '60'],
      [suya.runId, '40'],
    ])
    expect(await cuadre(id)).toEqual({ saldo: 100, sumaLotes: 100, cuadra: true })
  })

  it('Codex r5 #3: el reintento de una producción que el gerente ya deshizo lo dice', async () => {
    const id = await piezaHorneada()
    const pedido = { idempotencyKey: `prod-r-deshecha-${tag()}`, items: [{ rawMaterialId: id, quantity: 8, lastSeenProductionRunId: null }] }
    const r = await registrarProduccion(venueId, undefined, pedido)
    await deshacerProduccion(venueId, undefined, r.runId)
    const reintento = await registrarProduccion(venueId, undefined, pedido)
    expect(reintento).toEqual(expect.objectContaining({ runId: r.runId, replayed: true, undoneAt: expect.any(String) }))
    expect(await cuadre(id)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
  })

  it('Codex r5 #6: el faltante de deshacer se valúa al costo con que entró, también en $0 (no queda «sin costo»)', async () => {
    const id = await piezaHorneada({ costo: 0 })
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-cero-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 10, lastSeenProductionRunId: null }],
    })
    await deductStockFIFO(venueId, id, 10, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })
    // Después le ponen precio al insumo: el faltante de deshacer sigue a $0, el costo con que entró.
    await prisma.rawMaterial.update({ where: { id }, data: { costPerUnit: N(7) } })
    await deshacerProduccion(venueId, undefined, corrida.runId)
    const salida = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: id, reference: `deshacer-produccion:${corrida.runId}` },
      take: 10,
    })
    expect(salida.map(m => [m.batchId, num(m.quantity), num(m.costImpact)])).toEqual([[null, -10, 0]])
    expect(await cuadre(id)).toEqual({ saldo: -10, sumaLotes: 0, cuadra: true })
  })

  it('Codex r5 #5: con el lote de la tanda caducado, deshacer sólo quita lo que se vendió (lo caducado ya salió)', async () => {
    const id = await piezaHorneada()
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-caduca-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })
    await deductStockFIFO(venueId, id, 30, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })
    // Caduca (lo que hace el cron diario): el lote sale con sus 10 y el saldo baja a 0.
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: id } })
    await prisma.stockBatch.update({ where: { id: lote.id }, data: { expirationDate: new Date(Date.now() - 60_000) } })
    await markExpiredBatches(venueId)
    expect(await cuadre(id)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
    // Al otro día hornean 50 de verdad.
    await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-caduca-2-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 50, lastSeenProductionRunId: corrida.runId }],
    })

    const r = await deshacerProduccion(venueId, undefined, corrida.runId)

    // Sin la tanda equivocada: 30 vendidas sin piezas (−30) y 50 horneadas → 20.
    expect(r.items[0]).toEqual(expect.objectContaining({ quantity: '40', alreadyExpired: '10' }))
    expect(await cuadre(id)).toEqual({ saldo: 20, sumaLotes: 20, cuadra: true })
  })

  it('Codex r5 #5: con el lote de la tanda retenido, no se deshace hasta liberarlo', async () => {
    const id = await piezaHorneada()
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-retenida-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 40, lastSeenProductionRunId: null }],
    })
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: id } })
    await quarantineBatch(venueId, lote.id, 'se quemaron')
    await expect(deshacerProduccion(venueId, undefined, corrida.runId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRODUCTION_BATCH_QUARANTINED',
    })
    expect((await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: corrida.runId } })).undoneAt).toBeNull()
    await releaseBatchFromQuarantine(venueId, lote.id, 'estaban bien')
    await deshacerProduccion(venueId, undefined, corrida.runId)
    expect(await cuadre(id)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
  })

  it('Codex r5 #8: una venta tiene tomado el lote cuando el gerente deshace → se reintenta sola y sale UNA vez', async () => {
    const id = await piezaHorneada()
    const corrida = await registrarProduccion(venueId, undefined, {
      idempotencyKey: `prod-cruce-${tag()}`,
      items: [{ rawMaterialId: id, quantity: 20, lastSeenProductionRunId: null }],
    })
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: id } })
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: () => void = () => undefined
    const tomado = new Promise<void>(r => (avisar = r))
    // La «venta»: toma el lote (como su FOR UPDATE NOWAIT) y tarda en terminar.
    const venta = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${lote.id} FOR UPDATE`
        avisar()
        await puedeSoltar
      },
      { timeout: 10_000 },
    )
    await tomado
    const deshacer = deshacerProduccion(venueId, undefined, corrida.runId)
    setTimeout(() => soltar(), 150)
    await venta
    const r = await deshacer

    expect(r.alreadyUndone).toBe(false)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: `deshacer-produccion:${corrida.runId}` } })).toBe(1)
    expect(await cuadre(id)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
  })
})
