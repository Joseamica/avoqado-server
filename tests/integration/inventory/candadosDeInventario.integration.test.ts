/**
 * Dos toques casi al mismo tiempo sobre el mismo inventario (hz:a66e7173:D1).
 *
 * Cinco escritores leían sin candado antes de escribir: retener o liberar un lote de cuarentena, confirmar o cambiar la
 * recepción de un renglón de una orden de compra, cancelar un pedido de delivery mientras su venta se aplica, y recibir un
 * traslado (orden de candados al revés que la venta). Cada caso se fuerza aquí de forma DETERMINISTA contra Postgres real:
 * una transacción «estorbo» toma el candado que importa y se queda quieta, los toques arrancan, se COMPRUEBA en
 * `pg_stat_activity` que están esperando, y sólo entonces se suelta. Nada depende de tiempos.
 */
import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { deductStockFIFOInTx, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { applyItemReceiveStatusInTx, updatePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { applySalePosting } from '@/services/inventory/inventoryPosting.service'
import { PostingFenceLostError } from '@/services/inventory/postingFence'
import {
  approveInterVenueTransfer,
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
/** El `skipReason` de un vale SALE cancelado antes de terminar (`VENTA_CANCELADA` del servicio; aquí escrito, para que la prueba compile también sin el arreglo). */
const VENTA_CANCELADA = 'ORDER_CANCELLED'
const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

/** Una transacción que hace `cuerpo` (toma sus candados) y se queda quieta, sin commit, hasta `soltar()`. */
function estorbo(cuerpo: (tx: Prisma.TransactionClient) => Promise<void>) {
  let soltar: () => void = () => undefined
  const puedeTerminar = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  const fin = prisma.$transaction(
    async tx => {
      await cuerpo(tx)
      const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puedeTerminar
    },
    { timeout: 45_000 },
  )
  // Si el cuerpo truena, `pid` nunca llega: que la prueba lo diga en vez de colgarse.
  fin.catch(() => avisar(-1))
  return { pid: aTiempo(pid, 10_000, 'el estorbo no tomó su candado'), soltar: () => soltar(), fin }
}

/**
 * Espera a que los DOS toques estén formados detrás del estorbo: el primero esperando un candado que tiene el estorbo y el
 * segundo esperando al estorbo o al primero. Se comprueba por pid en `pg_blocking_pids`: dos esperas ajenas de la misma base
 * no cuentan (Codex r2 de D1).
 */
async function esperarDosFormados(pidEstorbo: number): Promise<boolean> {
  const primero = await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /./ })
  if (!primero) return false
  const segundo = await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo, primero.pid], consulta: /./, excepto: [primero.pid] })
  return segundo !== null
}

describe('candados de inventario: dos toques a la vez cuentan una sola vez (hz:a66e7173:D1)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  let featureId: string

  async function negocio(nombre: string) {
    const s = sufijo()
    const org = await prisma.organization.create({
      data: { name: `Org candados ${nombre} ${s}`, email: `candados-${s}@avoqado.test`, phone: '5550000000' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `Candados ${nombre} ${s}`, slug: `candados-${nombre}-${s}`, status: 'ACTIVE' },
    })
    venueIds.push(venue.id)
    return { orgId: org.id, venueId: venue.id }
  }

  async function insumo(venueId: string, stock: number) {
    return prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Harina ${sufijo()}`,
        sku: `HAR-${sufijo()}`,
        currentStock: N(stock),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
  }

  async function lote(
    venueId: string,
    rawMaterialId: string,
    restante: number,
    status: BatchStatus,
    extra: Partial<Prisma.StockBatchUncheckedCreateInput> = {},
  ) {
    return prisma.stockBatch.create({
      data: {
        venueId,
        rawMaterialId,
        batchNumber: `L-${sufijo()}`,
        initialQuantity: N(restante),
        remainingQuantity: N(restante),
        unit: Unit.KILOGRAM,
        costPerUnit: N(10),
        receivedDate: new Date('2026-11-01T12:00:00Z'),
        status,
        ...extra,
      },
    })
  }

  const saldo = async (rawMaterialId: string) =>
    (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()

  beforeAll(async () => {
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    featureId = feature.id
  })

  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.interVenueTransfer.deleteMany({ where: { organizationId: { in: orgIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: { in: venueIds } } } })
      await prisma.inventoryPosting.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.order.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  describe('cuarentena', () => {
    it('🔴 «Liberar» dos veces a la vez suma el remanente UNA sola vez', async () => {
      const { venueId } = await negocio('liberar')
      const mp = await insumo(venueId, 700)
      const retenido = await lote(venueId, mp.id, 300, BatchStatus.QUARANTINED, { expirationDate: new Date(Date.now() + 30 * 86_400_000) })

      const e = estorbo(async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${retenido.id} FOR UPDATE`
      })
      const pidEstorbo = await e.pid
      const toques = [
        releaseBatchFromQuarantine(venueId, retenido.id, 'certificado recibido', 'staff-a'),
        releaseBatchFromQuarantine(venueId, retenido.id, 'certificado recibido', 'staff-b'),
      ]
      // El resultado se escucha desde ya: un rechazo temprano no queda sin atender mientras se espera.
      const resultados = Promise.allSettled(toques)
      try {
        expect(await esperarDosFormados(pidEstorbo)).toBe(true)
      } finally {
        e.soltar()
      }
      await e.fin
      const r = await resultados

      expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      expect(r.filter(x => x.status === 'rejected').map(x => (x as PromiseRejectedResult).reason?.statusCode)).toEqual([409])
      expect(await saldo(mp.id)).toBe('1000') // 700 + 300, no 1300
      expect((await prisma.stockBatch.findUniqueOrThrow({ where: { id: retenido.id } })).status).toBe(BatchStatus.ACTIVE)
      expect(await prisma.rawMaterialMovement.count({ where: { batchId: retenido.id, type: RawMaterialMovementType.ADJUSTMENT } })).toBe(1)
    })

    it('🔴 «Retener» dos veces a la vez resta el remanente UNA sola vez', async () => {
      const { venueId } = await negocio('retener')
      const mp = await insumo(venueId, 700)
      const activo = await lote(venueId, mp.id, 300, BatchStatus.ACTIVE)

      // El estorbo tiene el INSUMO (Codex r3 #6): desde D14, «Retener» toma el insumo esperando y el lote SIN esperar, así que con
      // el lote ocupado contestaría 409 al instante y nadie se formaría (ese caso va en la prueba de abajo).
      const e = estorbo(async tx => {
        await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${mp.id} FOR UPDATE`
      })
      const pidEstorbo = await e.pid
      const toques = [
        quarantineBatch(venueId, activo.id, 'empaque dañado', 'staff-a'),
        quarantineBatch(venueId, activo.id, 'empaque dañado', 'staff-b'),
      ]
      // El resultado se escucha desde ya: un rechazo temprano no queda sin atender mientras se espera.
      const resultados = Promise.allSettled(toques)
      try {
        expect(await esperarDosFormados(pidEstorbo)).toBe(true)
      } finally {
        e.soltar()
      }
      await e.fin
      const r = await resultados

      expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      expect(r.filter(x => x.status === 'rejected').map(x => (x as PromiseRejectedResult).reason?.statusCode)).toEqual([409])
      expect(await saldo(mp.id)).toBe('400') // 700 − 300, no 100
      expect(await prisma.rawMaterialMovement.count({ where: { batchId: activo.id, type: RawMaterialMovementType.SPOILAGE } })).toBe(1)
    })
    it('«Retener» con el lote ocupado (una venta en curso) contesta 409 al instante y no toca nada (D14)', async () => {
      const { venueId } = await negocio('retener-ocupado')
      const mp = await insumo(venueId, 700)
      const activo = await lote(venueId, mp.id, 300, BatchStatus.ACTIVE)

      const e = estorbo(async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${activo.id} FOR UPDATE`
      })
      await e.pid
      try {
        await expect(quarantineBatch(venueId, activo.id, 'empaque dañado', 'staff-a')).rejects.toMatchObject({ statusCode: 409 })
      } finally {
        e.soltar()
      }
      await e.fin

      expect(await saldo(mp.id)).toBe('700')
      expect((await prisma.stockBatch.findUniqueOrThrow({ where: { id: activo.id } })).status).toBe(BatchStatus.ACTIVE)
      expect(await prisma.rawMaterialMovement.count({ where: { batchId: activo.id } })).toBe(0)
    })
  })

  describe('recepción de una orden de compra', () => {
    async function ordenDeCompra(venueId: string, rawMaterialId: string) {
      const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${sufijo()}` } })
      return prisma.purchaseOrder.create({
        data: {
          venueId,
          supplierId: supplier.id,
          orderNumber: `OC-${sufijo()}`,
          status: PurchaseOrderStatus.CONFIRMED,
          orderDate: new Date(),
          subtotal: N(100),
          total: N(100),
          items: {
            create: {
              rawMaterialId,
              quantityOrdered: N(10),
              quantityReceived: N(0),
              unit: 'KILOGRAM',
              unitPrice: N(10),
              total: N(100),
            },
          },
        },
        include: { items: true },
      })
    }

    it('🔴 confirmar «Recibido 5» dos veces a la vez deja 5, no 10', async () => {
      const { venueId } = await negocio('oc-doble')
      const mp = await insumo(venueId, 0)
      const oc = await ordenDeCompra(venueId, mp.id)
      const renglon = oc.items[0].id

      // El estorbo tiene el insumo: los dos toques llegan hasta ahí (o hasta la orden) y se forman.
      const e = estorbo(async tx => {
        await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${mp.id} FOR UPDATE`
      })
      const pidEstorbo = await e.pid
      const recibir = () =>
        updatePurchaseOrderItemStatus(venueId, oc.id, renglon, { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 })
      const toques = [recibir(), recibir()]
      // El resultado se escucha desde ya: un rechazo temprano no queda sin atender mientras se espera.
      const resultados = Promise.allSettled(toques)
      try {
        expect(await esperarDosFormados(pidEstorbo)).toBe(true)
      } finally {
        e.soltar()
      }
      await e.fin
      const r = await resultados

      expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled']) // el segundo ve el lote del primero: delta 0
      expect(await saldo(mp.id)).toBe('5')
      expect(await prisma.stockBatch.count({ where: { purchaseOrderItemId: renglon } })).toBe(1)
      expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId: mp.id, type: RawMaterialMovementType.PURCHASE } })).toBe(1)
    })

    it('🔴 el panel guarda con lo que vio al abrir: si otro recibió el renglón en medio, 409 y no le quita lo que entró (D14)', async () => {
      const { venueId } = await negocio('oc-visto')
      const mp = await insumo(venueId, 0)
      const oc = await ordenDeCompra(venueId, mp.id)
      const renglon = oc.items[0].id
      const visto = { quantityReceivedVisto: 0, receiveStatusVisto: PurchaseOrderItemStatus.PENDING }

      // Dos guardados que vieron el renglón vacío llegan a la vez; el estorbo tiene la orden y los dos se forman detrás.
      const e = estorbo(async tx => {
        await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${oc.id} FOR UPDATE`
      })
      const pidEstorbo = await e.pid
      const guardar = (cantidad: number) =>
        updatePurchaseOrderItemStatus(venueId, oc.id, renglon, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: cantidad,
          ...visto,
        })
      const resultados = Promise.allSettled([guardar(5), guardar(3)])
      try {
        expect(await esperarDosFormados(pidEstorbo)).toBe(true)
      } finally {
        e.soltar()
      }
      await e.fin
      const r = await resultados

      const ganador = r.findIndex(x => x.status === 'fulfilled')
      expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      expect((r[1 - ganador] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_ITEM_CHANGED' })
      const entro = ganador === 0 ? '5' : '3'
      expect(await saldo(mp.id)).toBe(entro)
      expect((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: renglon } })).quantityReceived.toString()).toBe(entro)
      expect(await prisma.stockBatch.count({ where: { purchaseOrderItemId: renglon } })).toBe(1)

      // Otro gerente que vio el renglón vacío y pide justo lo que ya quedó también choca: su entrega es otra (Codex r2 #2).
      await expect(guardar(Number(entro))).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_ITEM_CHANGED' })
      expect(await saldo(mp.id)).toBe(entro)
      expect(await prisma.stockBatch.count({ where: { purchaseOrderItemId: renglon } })).toBe(1)
    })

    it('🔴 marcar «Dañado» mientras una venta consume el mismo lote no devuelve lo que la venta tomó', async () => {
      const { venueId } = await negocio('oc-danado')
      const mp = await insumo(venueId, 0)
      const oc = await ordenDeCompra(venueId, mp.id)
      const renglon = oc.items[0].id
      await updatePurchaseOrderItemStatus(venueId, oc.id, renglon, { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 })
      expect(await saldo(mp.id)).toBe('5')

      // Una venta descuenta 2 del lote de la recepción y se queda sin commit.
      const venta = estorbo(async tx => {
        await deductStockFIFOInTx(tx, venueId, mp.id, 2, RawMaterialMovementType.USAGE, { reason: 'venta' })
      })
      await venta.pid
      const danado = updatePurchaseOrderItemStatus(venueId, oc.id, renglon, { receiveStatus: PurchaseOrderItemStatus.DAMAGED })
      const errorDeDanado = danado.then(
        () => null,
        (error: unknown) => error,
      )
      try {
        const pid = await venta.pid
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StockBatch/ })).not.toBeNull()
      } finally {
        venta.soltar()
      }
      await venta.fin

      // Con el lote bloqueado y releído, «Dañado» ve las 2 consumidas y lo dice (no puede quedar en 0 sin un ajuste manual).
      expect(await errorDeDanado).toMatchObject({ statusCode: 400 })
      expect(await saldo(mp.id)).toBe('3') // 5 − 2 de la venta; nada se devolvió ni se restó de más
      const [elLote] = await prisma.stockBatch.findMany({ where: { purchaseOrderItemId: renglon }, take: 1 })
      expect(elLote.remainingQuantity.toString()).toBe('3')
    })

    it('🔴 editar los renglones mientras una recepción está en curso: espera la orden y no borra lo recibido', async () => {
      const { venueId } = await negocio('oc-editar')
      const mp = await insumo(venueId, 0)
      const oc = await ordenDeCompra(venueId, mp.id)
      const renglon = oc.items[0].id

      // Una recepción de 5 hecha y todavía sin commit (con la orden bloqueada, como toda recepción).
      const recepcion = estorbo(async tx => {
        await applyItemReceiveStatusInTx(
          tx,
          venueId,
          oc.id,
          renglon,
          { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 },
          undefined,
          [],
        )
      })
      const pid = await recepcion.pid
      // La edición vio «nada recibido» antes de su transacción.
      const editar = updatePurchaseOrder(venueId, oc.id, {
        items: [{ rawMaterialId: mp.id, quantityOrdered: 20, unit: 'KILOGRAM', unitPrice: 10 }],
      } as never)
      const errorDeEditar = editar.then(
        () => null,
        (error: unknown) => error,
      )
      try {
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /PurchaseOrder/ })).not.toBeNull()
      } finally {
        recepcion.soltar()
      }
      await recepcion.fin

      // Con la orden bloqueada ve el renglón recibido y se niega: lo que llegó sigue ligado a su renglón.
      expect(await errorDeEditar).toMatchObject({ statusCode: 400 })
      expect(await prisma.purchaseOrderItem.count({ where: { id: renglon } })).toBe(1)
      expect(await prisma.stockBatch.count({ where: { purchaseOrderItemId: renglon } })).toBe(1)
      expect(await saldo(mp.id)).toBe('5')
    })
  })

  describe('cancelar un pedido de delivery mientras su venta se aplica', () => {
    async function ventaConVale(venueId: string, rawMaterialId: string, status: 'PENDING' | 'APPLYING') {
      const order = await prisma.order.create({
        data: { venueId, orderNumber: `DLV-${sufijo()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
      })
      const vale = await prisma.inventoryPosting.create({
        data: { venueId, sourceKind: 'ORDER', sourceId: order.id, effectKind: 'SALE', orderId: order.id, status },
      })
      const [l1, l2] = await Promise.all(
        ['l1', 'l2'].map(effectKey =>
          prisma.inventoryPostingLine.create({ data: { postingId: vale.id, effectKey, expectedQuantityBase: N(2) } }),
        ),
      )
      return { orderId: order.id, valeId: vale.id, claimStamp: vale.updatedAt, l1: l1.id, l2: l2.id, rawMaterialId }
    }

    it('🔴 espera al descuento en curso, devuelve lo descontado y el resto ya no se descuenta', async () => {
      const { venueId } = await negocio('delivery-aplicando')
      const mp = await insumo(venueId, 10)
      await lote(venueId, mp.id, 10, BatchStatus.ACTIVE)
      const v = await ventaConVale(venueId, mp.id, 'APPLYING')
      const cerca = { postingId: v.valeId, claimStamp: v.claimStamp }

      // El aplicador descuenta el primer renglón (con su cerca: bloquea el vale) y se queda sin commit.
      const aplicador = estorbo(async tx => {
        await deductStockFIFOInTx(tx, venueId, mp.id, 2, RawMaterialMovementType.USAGE, { postingLineId: v.l1, fence: cerca })
      })
      const pid = await aplicador.pid
      const cancelar = reverseSalePosting({ venueId, orderId: v.orderId, reason: 'cancelado por la plataforma' })
      try {
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /InventoryPosting/ })).not.toBeNull()
      } finally {
        aplicador.soltar()
      }
      await aplicador.fin

      const r = await cancelar
      expect(r).toEqual({ outcome: 'REVERSED', movements: 1 })
      expect(await saldo(mp.id)).toBe('10') // lo descontado regresó

      const vale = await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: v.valeId }, include: { lines: true } })
      expect(vale.status).toBe('SKIPPED')
      expect(vale.skipReason).toBe(VENTA_CANCELADA)
      expect(vale.lines.find(l => l.id === v.l2)?.status).toBe('SKIPPED')

      // El aplicador sigue con el segundo renglón: su cerca ya no vale y no descuenta nada.
      await expect(
        prisma.$transaction(tx =>
          deductStockFIFOInTx(tx, venueId, mp.id, 2, RawMaterialMovementType.USAGE, { postingLineId: v.l2, fence: cerca }),
        ),
      ).rejects.toBeInstanceOf(PostingFenceLostError)
      // Y ni el reclamo ni el barrido lo vuelven a tomar.
      expect(await applySalePosting(v.valeId)).toBeNull()
      expect(await saldo(mp.id)).toBe('10')
    })

    it('un vale que todavía no empezaba se cancela: nada que devolver y nunca descuenta', async () => {
      const { venueId } = await negocio('delivery-pendiente')
      const mp = await insumo(venueId, 10)
      await lote(venueId, mp.id, 10, BatchStatus.ACTIVE)
      const v = await ventaConVale(venueId, mp.id, 'PENDING')

      expect(await reverseSalePosting({ venueId, orderId: v.orderId, reason: 'cancelado' })).toEqual({
        outcome: 'NOTHING_TO_REVERSE',
        movements: 0,
      })
      const vale = await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: v.valeId } })
      expect(vale.status).toBe('SKIPPED')
      expect(vale.skipReason).toBe(VENTA_CANCELADA)
      expect(await applySalePosting(v.valeId)).toBeNull()
      expect(await saldo(mp.id)).toBe('10')
      // Repetir la cancelación (los avisos llegan más de una vez) no cambia nada.
      expect((await reverseSalePosting({ venueId, orderId: v.orderId, reason: 'cancelado' })).outcome).toBe('NOTHING_TO_REVERSE')
    })
  })

  describe('recibir un traslado', () => {
    it('🔴 toma los lotes destino ANTES que el insumo, como la venta: una venta con el lote tomado ya no se traba con la recepción', async () => {
      const { orgId } = await negocio('traslado-origen')
      const s = sufijo()
      const origen = venueIds[venueIds.length - 1]
      const destino = (
        await prisma.venue.create({
          data: { organizationId: orgId, name: `Destino ${s}`, slug: `candados-destino-${s}`, status: 'ACTIVE' },
        })
      ).id
      venueIds.push(destino)
      await prisma.venueFeature.createMany({
        data: [
          { venueId: origen, featureId, monthlyPrice: 0 },
          { venueId: destino, featureId, monthlyPrice: 0 },
        ],
      })
      const mpOrigen = await insumo(origen, 5)
      await lote(origen, mpOrigen.id, 5, BatchStatus.ACTIVE)
      const mpDestino = await insumo(destino, 0)

      const t = await createInterVenueTransfer(
        destino,
        {
          mode: InterVenueTransferMode.PULL,
          sourceVenueId: origen,
          destinationVenueId: destino,
          items: [{ sourceRawMaterialId: mpOrigen.id, destinationRawMaterialId: mpDestino.id, quantity: 5 }],
        },
        'staff-pide',
      )
      await approveInterVenueTransfer(origen, t.id, 'staff-aprueba')
      const itemId = t.items[0].id
      await dispatchInterVenueTransfer(
        origen,
        t.id,
        { idempotencyKey: '5b0f2a3e-6a8c-4f7e-9a51-2d0c7e1b9a01', items: [{ itemId, quantity: 5 }] },
        'staff-envia',
      )
      // Primera recepción parcial: nace el lote destino con 2.
      await receiveInterVenueTransfer(
        destino,
        t.id,
        { idempotencyKey: '5b0f2a3e-6a8c-4f7e-9a51-2d0c7e1b9a02', items: [{ itemId, quantity: 2 }] },
        'staff-recibe',
      )
      const [loteDestino] = await prisma.stockBatch.findMany({ where: { rawMaterialId: mpDestino.id }, take: 1 })
      expect(loteDestino).toBeDefined()

      // Una «venta» del destino tiene el lote (como su FOR UPDATE NOWAIT) y todavía no llega al insumo.
      let insumoLibre: boolean | null = null
      let seguir: () => void = () => undefined
      const puedeSeguir = new Promise<void>(r => (seguir = r))
      let avisar: (pid: number) => void = () => undefined
      const pidVenta = new Promise<number>(r => (avisar = r))
      const venta = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${loteDestino.id} FOR UPDATE`
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
          avisar(Number(pid))
          await puedeSeguir
          // Ahora la venta quiere el insumo. Con la recepción tomando el insumo primero, aquí había un bloqueo mutuo.
          try {
            await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${mpDestino.id} FOR UPDATE NOWAIT`
            insumoLibre = true
          } catch {
            insumoLibre = false
          }
        },
        { timeout: 45_000 },
      )
      const pid = await aTiempo(pidVenta, 10_000, 'la venta no tomó el lote')
      const recibir = receiveInterVenueTransfer(
        destino,
        t.id,
        { idempotencyKey: '5b0f2a3e-6a8c-4f7e-9a51-2d0c7e1b9a03', items: [{ itemId, quantity: 3 }] },
        'staff-recibe',
      )
      try {
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StockBatch/ })).not.toBeNull()
      } finally {
        seguir()
      }
      await venta

      expect(insumoLibre).toBe(true) // la recepción espera el lote SIN tener el insumo
      await recibir
      expect(await saldo(mpDestino.id)).toBe('5')
    })
  })
})
