/**
 * Recibir EN CAJAS pesando (hz:8c61d087:D1, v4.1 «las cajas cuentan, los kilos pagan»), contra Postgres real.
 *
 * Un renglón de «50 cajas de huevo» (22 kg estimados por caja, $748 la caja = $34 el kilo) se recibe en el panel con su pesada: las cajas
 * suben «Recibido» y el lote nace con los kilos pesados (lo menor entre la nota y la báscula menos el cartón). Desde esa primera entrega
 * pesada el renglón queda marcado: una entrega sin pesar suma cajas × factor y bajar cajas quita el promedio por caja. Los casos con
 * número vienen de Codex r4 (#1 deuda, #2 corrección, #3 reversión, #4 costo, #6 compras).
 */
import { randomUUID } from 'node:crypto'

import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { cerrarLoQueFalta, receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

describe('recibir en cajas pesando (hz:8c61d087:D1, v4.1)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []

  /** Orden de `cajas` cajas de 22 kg a $748 la caja; el insumo arranca con `saldo` kg a `costo` el kilo. */
  async function orden(nombre: string, { cajas = 50, saldo = 0, costo = 34 }: { cajas?: number; saldo?: number; costo?: number } = {}) {
    const s = sufijo()
    const org = await prisma.organization.create({
      data: { name: `Org cajas ${nombre} ${s}`, email: `cajas-${s}@avoqado.test`, phone: '5550000000' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `Cajas ${nombre} ${s}`, slug: `cajas-${nombre}-${s}`, status: 'ACTIVE' },
    })
    venueIds.push(venue.id)
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Huevo ${s}`,
        sku: `HUE-${s}`,
        currentStock: N(saldo),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(costo),
        avgCostPerUnit: N(costo),
      },
    })
    if (saldo > 0) {
      await prisma.stockBatch.create({
        data: {
          venueId: venue.id,
          rawMaterialId: mp.id,
          batchNumber: `INI-${s}`,
          initialQuantity: N(saldo),
          remainingQuantity: N(saldo),
          unit: Unit.KILOGRAM,
          costPerUnit: N(costo),
          receivedDate: new Date(Date.now() - 86_400_000),
        },
      })
    }
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${s}` } })
    const total = cajas * 748
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId: venue.id,
        supplierId: supplier.id,
        orderNumber: `OC-${s}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: N(total),
        // El huevo va a tasa 0 %: sin esto la base pone 16 % y «Cerrar lo que falta» rechaza un impuesto que no sale de su tasa.
        taxRate: N(0),
        total: N(total),
        items: {
          create: {
            rawMaterialId: mp.id,
            quantityOrdered: N(cajas),
            quantityReceived: N(0),
            unit: 'KILOGRAM',
            unitPrice: N(748),
            total: N(total),
            presentationName: 'Caja',
            presentationFactor: N(22),
          },
        },
      },
      include: { items: true },
    })
    return { venueId: venue.id, mpId: mp.id, poId: oc.id, renglon: oc.items[0].id }
  }

  const insumo = (id: string) => prisma.rawMaterial.findUniqueOrThrow({ where: { id } })
  const renglon = (id: string) => prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id } })
  const lotesDe = (renglonId: string) =>
    prisma.stockBatch.findMany({ where: { purchaseOrderItemId: renglonId }, orderBy: [{ receivedDate: 'asc' }, { id: 'asc' }] })
  const compras = (mpId: string) =>
    prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: mpId, type: RawMaterialMovementType.PURCHASE } })
  /** Una entrega pesada: `cajas` cajas, la báscula marca `bruto`, 2 kg de cartón por caja, y la nota. */
  // Sin nota en el caso, una nota que no limita (en cajas la nota es obligatoria).
  const pesada = (cajas: number, bruto: number, nota?: number) => ({ empaques: cajas, bruto, empaqueVacio: cajas * 2, nota: nota ?? 99999 })
  const recibirPesando = (
    o: { poId: string; venueId: string; renglon: string },
    vio: number,
    cajas: number,
    bruto: number,
    nota?: number,
  ) =>
    receiveStock(
      o.poId,
      o.venueId,
      [{ itemId: o.renglon, receivedQuantity: cajas, quantityReceivedBefore: vio, pesadas: [pesada(cajas, bruto, nota)] }],
      'almacen',
    )

  afterEach(() => fijarInterruptorDeLotes(null))
  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) {
      await prisma.idempotencyRequest.deleteMany({ where: { organizationId: { in: orgIds } } })
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    }
    await prisma.$disconnect()
  })

  it('🔴 50 cajas, báscula 1,196.84 − 100 de cartón, nota 1,096: entran 1,096 kg a $34, la orden queda «Recibida»', async () => {
    const o = await orden('cincuenta')
    await recibirPesando(o, 0, 50, 1196.84, 1096)

    const r = await renglon(o.renglon)
    expect(r.quantityReceived.toString()).toBe('50')
    expect(r.receiveStatus).toBe(PurchaseOrderItemStatus.RECEIVED)
    expect(r.weighedAt).not.toBeNull()
    expect(r.total.toString()).toBe('37400') // la orden no cambia
    const [lote] = await lotesDe(o.renglon)
    expect(lote.initialQuantity.toString()).toBe('1096')
    expect(lote.remainingQuantity.toString()).toBe('1096')
    expect(lote.costPerUnit.toNumber()).toBe(34)
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1096')
    const [compra] = await compras(o.mpId)
    expect(compra.quantity.toString()).toBe('1096') // Codex r4 #6: «Compras» suma los kilos que entraron, sin ajuste aparte
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId: o.mpId, type: RawMaterialMovementType.ADJUSTMENT } })).toBe(0)
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)
  })

  it('🔴 la nota trae más (1,105) y la báscula lo confirma (1,107): entran 1,105 kg', async () => {
    const o = await orden('mas')
    await recibirPesando(o, 0, 50, 1207, 1105)
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1105')
    expect((await renglon(o.renglon)).quantityReceived.toString()).toBe('50')
  })

  it('🔴 con lotes con importe: el lote vale los kilos aceptados × $34 (1,094.5 kg = $37,213)', async () => {
    fijarInterruptorDeLotes(new Date())
    const o = await orden('importe')
    await recibirPesando(o, 0, 50, 1194.5)
    // El importe del lote no sale en las lecturas de siempre (`omit` global de D41): se pide explícito.
    const [lote] = await prisma.stockBatch.findMany({
      where: { purchaseOrderItemId: o.renglon },
      select: { initialQuantity: true, remainingValue: true },
    })
    expect(lote.initialQuantity.toString()).toBe('1094.5')
    expect(new Prisma.Decimal(lote.remainingValue!).toString()).toBe('37213')
    const [compra] = await compras(o.mpId)
    expect(new Prisma.Decimal(compra.costImpact!).toString()).toBe('37213')
  })

  it('🔴 Codex r4 #4: el costo promedio se calcula con los kilos que entraron (22 kg a $10 + 20 kg a $34 = 42 kg por $900)', async () => {
    const o = await orden('promedio', { cajas: 1, saldo: 22, costo: 10 })
    await recibirPesando(o, 0, 1, 22) // 22 − 2 de cartón = 20 kg
    const mp = await insumo(o.mpId)
    expect(mp.currentStock.toString()).toBe('42')
    expect(mp.costPerUnit.mul(42).toDecimalPlaces(2).toNumber()).toBeCloseTo(900, 0)
  })

  it('🔴 Codex r4 #1: con el insumo en −21 kg, una caja de 20 kg deja el saldo en −1 y el lote agotado', async () => {
    const o = await orden('deuda', { cajas: 1 })
    await prisma.rawMaterial.update({ where: { id: o.mpId }, data: { currentStock: N(-21) } })
    await recibirPesando(o, 0, 1, 22)
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('-1')
    const [lote] = await lotesDe(o.renglon)
    expect(lote.initialQuantity.toString()).toBe('20')
    expect(lote.remainingQuantity.toString()).toBe('0')
  })

  it('🔴 Codex r4 #3: «Dañado» sobre las 50 cajas pesadas (1,105 kg) retira los 1,105 kg, no 1,100', async () => {
    const o = await orden('danado')
    await recibirPesando(o, 0, 50, 1207, 1105)
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, { receiveStatus: PurchaseOrderItemStatus.DAMAGED })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('0')
  })

  it('🔴 Codex r4 #2: dos cajas de 20 kg pesadas, corregir a una: quedan 20 kg (el promedio por caja)', async () => {
    const o = await orden('corregir', { cajas: 2 })
    await recibirPesando(o, 0, 2, 44) // 44 − 4 de cartón = 40 kg
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, {
      receiveStatus: PurchaseOrderItemStatus.RECEIVED,
      quantityReceived: 1,
    })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('20')
    expect((await renglon(o.renglon)).quantityReceived.toString()).toBe('1')
    // Volver a 0 («No recibido») tampoco reclama consumo ficticio.
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, { receiveStatus: PurchaseOrderItemStatus.PENDING })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('0')
  })

  it('🔴 dos entregas: 30 cajas pesadas (655 kg) y luego 20 sin pesar (tablet): 655 + 440 = 1,095 kg', async () => {
    const o = await orden('mezcla')
    await recibirPesando(o, 0, 30, 715) // 715 − 60 = 655
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 20 }], 'tablet')
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1095')
    expect((await renglon(o.renglon)).quantityReceived.toString()).toBe('50')
  })

  // Con «Cerrar lo que falta» (hz:5e629f81:D1): llegan 48 de 50, se pesan, y COMPRAS cierra las 2 que ya no vienen.
  it('🔴 48 cajas pesadas (1,052 kg) y cerrar las 2 que faltan: la orden queda «Recibida» y los kilos no se mueven', async () => {
    const o = await orden('cerrar')
    await recibirPesando(o, 0, 48, 1150, 1052) // 1,150 − 96 = 1,054; manda la nota
    const antes = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(antes.status).toBe(PurchaseOrderStatus.PARTIAL)
    await cerrarLoQueFalta(
      o.venueId,
      o.poId,
      { itemIds: [o.renglon], version: antes.updatedAt.toISOString(), operationId: randomUUID() },
      undefined,
    )

    const despues = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(despues.status).toBe(PurchaseOrderStatus.RECEIVED)
    expect(despues.total.toString()).toBe('35904') // 48 × $748
    const r = await renglon(o.renglon)
    expect([r.quantityOrdered, r.quantityReceived, r.quantityOrderedOriginal].map(String)).toEqual(['48', '48', '50'])
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1052')
    expect((await lotesDe(o.renglon)).map(l => l.initialQuantity.toString())).toEqual(['1052'])

    // Corregir una caja después de cerrar sigue quitando el promedio pesado (1,052 × 47 ÷ 48), no 22 kg.
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, {
      receiveStatus: PurchaseOrderItemStatus.RECEIVED,
      quantityReceived: 47,
    })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1030.083')
  })

  it('🔴 el mismo envío dos veces (respuesta perdida): una sola entrada y la constancia guarda lo pesado', async () => {
    const o = await orden('llave')
    const envio = () =>
      receiveStock(
        o.poId,
        o.venueId,
        [{ itemId: o.renglon, receivedQuantity: 50, quantityReceivedBefore: 0, pesadas: [pesada(50, 1196.84, 1096)] }],
        'almacen',
        'envio-pesado-1',
      )
    await envio()
    const segunda = await envio()
    expect((segunda as { recepcionYaRegistrada?: boolean }).recepcionYaRegistrada).toBe(true)
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1096')
    expect(await prisma.stockBatch.count({ where: { purchaseOrderItemId: o.renglon } })).toBe(1)
    const constancia = await prisma.idempotencyRequest.findFirst({ where: { idempotencyKey: 'envio-pesado-1' } })
    expect(JSON.stringify(constancia?.responseBody)).toContain('1096')
  })

  it('🔴 Codex r5 #1: con lotes con importe, la ruta POST /receive suma 20 cajas × 22 = 440 kg después de 30 pesadas (655 kg)', async () => {
    fijarInterruptorDeLotes(new Date())
    const o = await orden('rutavieja')
    await recibirPesando(o, 0, 30, 715) // 655 kg
    await receivePurchaseOrder(o.venueId, o.poId, {
      receivedDate: new Date().toISOString(),
      items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 20 }],
    })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('1095')
    const segunda = (await compras(o.mpId)).find(c => c.quantity.toString() === '440')
    expect(segunda).toBeDefined()
    expect(new Prisma.Decimal(segunda!.costImpact!).toString()).toBe('14960')
  })

  it('🔴 Codex r5 #6: bajar cajas no deja cajas recibidas sin peso: 400 y nada cambia', async () => {
    const o = await orden('sinpeso', { cajas: 3 })
    // 3 cajas con 0.001 kg aceptados en total (nota de 0.001).
    await recibirPesando(o, 0, 3, 7, 0.001)
    await expect(
      updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 1 }),
    ).rejects.toThrow(/no queda peso/)
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('0.001')
    expect((await renglon(o.renglon)).quantityReceived.toString()).toBe('3')
  })

  it('🔴 Codex r5 #7: el mismo envío pesado cuando su renglón ya no está en la orden contesta «ya registrada», no 404', async () => {
    const o = await orden('reintento')
    const envio = () =>
      receiveStock(
        o.poId,
        o.venueId,
        [{ itemId: o.renglon, receivedQuantity: 50, quantityReceivedBefore: 0, pesadas: [pesada(50, 1196.84, 1096)] }],
        'almacen',
        'envio-renglon-ido',
      )
    await envio()
    // Otra persona regresa el renglón a pendiente y lo cambia por otro (lo que hace «Editar» al reemplazar los renglones).
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, { receiveStatus: PurchaseOrderItemStatus.PENDING })
    const original = await renglon(o.renglon)
    await prisma.$transaction([
      prisma.stockBatch.deleteMany({ where: { purchaseOrderItemId: o.renglon } }),
      prisma.purchaseOrderItem.delete({ where: { id: o.renglon } }),
      prisma.purchaseOrderItem.create({
        data: {
          purchaseOrderId: o.poId,
          rawMaterialId: original.rawMaterialId,
          quantityOrdered: original.quantityOrdered,
          unit: original.unit,
          unitPrice: original.unitPrice,
          total: original.total,
          presentationName: original.presentationName,
          presentationFactor: original.presentationFactor,
        },
      }),
    ])
    const otra = await envio()
    expect((otra as { recepcionYaRegistrada?: boolean }).recepcionYaRegistrada).toBe(true)
  })

  it('REGRESIÓN: un renglón en cajas sin pesar entra a cajas × factor y no queda marcado', async () => {
    const o = await orden('sinpesar', { cajas: 2 })
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'tablet')
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('44')
    expect((await renglon(o.renglon)).weighedAt).toBeNull()
    await updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, {
      receiveStatus: PurchaseOrderItemStatus.RECEIVED,
      quantityReceived: 1,
    })
    expect((await insumo(o.mpId)).currentStock.toString()).toBe('22')
  })
})
