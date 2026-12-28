/** hz:39ee10e9:D9 · `adjust_raw_material_stock` y `quarantine_batch`: cuánto entra o sale, a qué costo, cuándo caduca y qué aviso se enciende. */
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import type { Prisma } from '@prisma/client'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import type { Fila } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const DIA = 86_400_000
const limpiar = async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.lowStockAlert.deleteMany({ where })
  await prisma.notification.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('ajuste', registerInventoryTools)
beforeEach(limpiar)

let n = 0
type Lote = Partial<Prisma.StockBatchUncheckedCreateInput> & { remainingQuantity: number }
const insumo = async (
  name: string,
  currentStock: number,
  costPerUnit: number,
  lotes: Lote[],
  mas: Partial<Prisma.RawMaterialUncheckedCreateInput> = {},
) => {
  const { venueId } = mundo.m
  const r = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name, sku: `A-${++n}`, category: 'OTHER', unit: 'KILOGRAM', unitType: 'WEIGHT' },
      ...{ currentStock, minimumStock: 0, reorderPoint: 0, costPerUnit, avgCostPerUnit: costPerUnit },
      ...mas,
    },
  })
  const ids: string[] = []
  for (const [i, l] of lotes.entries()) {
    const { id } = await prisma.stockBatch.create({
      data: {
        ...{
          venueId,
          rawMaterialId: r.id,
          batchNumber: `LOTE-${n}-${i + 1}`,
          unit: 'KILOGRAM',
          costPerUnit,
          initialQuantity: l.remainingQuantity,
        },
        ...{ receivedDate: new Date(Date.now() - (9 - i) * DIA), ...l },
      },
    })
    ids.push(id)
  }
  return { ...r, lotes: ids }
}
const fecha = (f: Date) => formatInTimeZone(f, 'America/Mexico_City', "d 'de' MMMM 'de' yyyy", { locale: es })

const interno: Caso['interno'] = {
  'RawMaterialMovement.createdBy': 'quien lo pide',
  'RawMaterialMovement.batchId': 'el lote que se mueve',
  'RawMaterialMovement.reference': 'de qué lote es',
  'StockBatch.batchNumber': 'el número que le toca',
  'StockBatch.receivedDate': 'cuándo entró',
  'StockBatch.depletedAt': 'cuándo se acabó',
}
const mueve = (r: { id: string }, de: number, delta: number, tipo: string, reason: string, mas: Fila = {}): Efecto[] => [
  { tabla: 'RawMaterial', es: { id: r.id }, de: { currentStock: de }, a: { currentStock: de + delta } },
  {
    ...{ tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id, type: tipo, unit: 'KILOGRAM', reason, ...mas } },
    a: { quantity: delta, previousStock: de, newStock: de + delta },
  },
]
const lote = (id: string, de: Fila, a: Fila): Efecto => ({ tabla: 'StockBatch', es: { id }, de, a })

ensena(
  'adjust_raw_material_stock',
  'una compra de un perecedero que estaba en negativo',
  ['venueId', 'rawMaterialId', 'delta', 'unit=KILOGRAM', 'type=PURCHASE', 'reason'],
  async () => {
    const r = await insumo('Crema', -2, 40, [], { perishable: true, shelfLifeDays: 5 })
    const pedir = {
      venueId: mundo.m.venueId,
      rawMaterialId: r.id,
      delta: 10,
      unit: 'KILOGRAM',
      type: 'PURCHASE',
      reason: 'Llegó el pedido',
    }
    return {
      ...{ c: mundo.c, pedir, conocidos: [mundo.m.venueId, 'OTHER'] },
      interno: { ...interno, 'StockBatch.expirationDate': 'el día que se dice, a la hora en que entró' },
      mensaje: [
        {
          dice: 'Entran 10 kg de «Crema»: hoy hay -2 y quedarían 8.',
          guarda: [
            ...mueve(r, -2, 10, 'PURCHASE', 'Llegó el pedido'),
            {
              tabla: 'StockBatch',
              es: { rawMaterialId: r.id, venueId: mundo.m.venueId, unit: 'KILOGRAM' },
              a: { initialQuantity: 10, status: 'ACTIVE' },
            },
          ],
        },
        {
          dice: '2 kg cubren lo que ya había salido sin existencia.',
          guarda: { tabla: 'StockBatch', es: { rawMaterialId: r.id, initialQuantity: 10 }, a: { remainingQuantity: 8 } },
        },
        {
          dice: 'Su costo es de $400.00.',
          guarda: [
            { tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id }, a: { costImpact: 400 } },
            { tabla: 'StockBatch', es: { rawMaterialId: r.id }, a: { costPerUnit: 40 } },
          ],
        },
        {
          dice: `Su caducidad es el ${fecha(new Date(Date.now() + 5 * DIA))}.`,
          guarda: { tabla: 'StockBatch', es: { rawMaterialId: r.id }, a: {} },
        },
        {
          dice: 'Se anota como compra. Motivo: «Llegó el pedido».',
          guarda: { tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id }, a: { type: 'PURCHASE', reason: 'Llegó el pedido' } },
        },
      ],
      datos: {
        venueId: mundo.m.venueId,
        change: { rawMaterialId: r.id, ingredient: 'Crema', unit: 'KILOGRAM', from: -2, delta: 10, to: 8 },
      },
      contesta: {
        ...{ ok: true, venueId: mundo.m.venueId, rawMaterialId: r.id, ingredient: 'Crema', unit: 'KILOGRAM', delta: 10, newStock: 8 },
        message: 'Listo. Entraron 10 kg de «Crema»: quedan 8. 2 kg cubrieron lo que ya había salido sin existencia.',
      },
    }
  },
)

ensena(
  'adjust_raw_material_stock',
  'una salida de dos lotes que lo deja en su punto de reorden',
  ['venueId', 'rawMaterialId', 'delta', 'unit=KILOGRAM', 'type=ADJUSTMENT', 'reason'],
  async () => {
    const r = await insumo('Harina', 10, 20, [{ remainingQuantity: 4, costPerUnit: 15 }, { remainingQuantity: 6 }], { reorderPoint: 5 })
    const pedir = { venueId: mundo.m.venueId, rawMaterialId: r.id, delta: -7, unit: 'KILOGRAM', type: 'ADJUSTMENT', reason: 'Se mojó' }
    const cual = 'su aviso de existencia baja para gerentes y dueños'
    return {
      ...{ c: mundo.c, pedir, conocidos: [mundo.m.venueId, 'OTHER', '$120.00', 7] },
      interno: {
        ...interno,
        'Notification.recipientId': [expect.any(String), 'a quien le llega'],
        'Notification.priority': ['HIGH', 'qué tan arriba sale'],
        'Notification.title': 'el texto del aviso',
        'Notification.message': 'el texto del aviso',
        'Notification.actionUrl': 'a dónde lleva',
        'Notification.actionLabel': 'su botón',
        'Notification.metadata': 'de qué insumo es',
        'Notification.entityType': 'de qué es',
        'Notification.entityId': 'de qué insumo es',
        'Notification.channels': 'por dónde llega',
        'Notification.sentAt': 'cuándo salió',
      },
      mensaje: [
        {
          dice: 'Salen 7 kg de «Harina»: hoy hay 10 y quedarían 3.',
          guarda: [
            { tabla: 'RawMaterial', es: { id: r.id }, de: { currentStock: 10 }, a: { currentStock: 3 } },
            { ...mueve(r, 10, -4, 'ADJUSTMENT', 'Se mojó', { batchId: r.lotes[0] })[1] },
            { ...mueve(r, 6, -3, 'ADJUSTMENT', 'Se mojó', { batchId: r.lotes[1] })[1] },
            lote(r.lotes[0], { remainingQuantity: 4, status: 'ACTIVE' }, { remainingQuantity: 0, status: 'DEPLETED' }),
            lote(r.lotes[1], { remainingQuantity: 6 }, { remainingQuantity: 3 }),
          ],
        },
        {
          // 4 × $15 + 3 × $20
          dice: 'Su costo es de $120.00.',
          guarda: [
            { tabla: 'RawMaterialMovement', es: { batchId: r.lotes[0] }, a: { costImpact: -60 } },
            { tabla: 'RawMaterialMovement', es: { batchId: r.lotes[1] }, a: { costImpact: -60 } },
          ],
        },
        {
          dice: `Queda en su punto de reorden (5 kg) o menos: después de guardar sale ${cual}.`,
          guarda: [
            {
              tabla: 'LowStockAlert',
              es: { venueId: mundo.m.venueId, rawMaterialId: r.id },
              a: { alertType: 'LOW_STOCK', threshold: 5, currentLevel: 3, status: 'ACTIVE' },
            },
            { tabla: 'Notification', es: { venueId: mundo.m.venueId, type: 'LOW_INVENTORY' }, a: {}, cuantas: await cuantosEncargados() },
          ],
        },
        {
          dice: 'Se anota como ajuste. Motivo: «Se mojó».',
          guarda: { tabla: 'RawMaterialMovement', es: { batchId: r.lotes[0] }, a: { type: 'ADJUSTMENT', reason: 'Se mojó' } },
        },
      ],
      datos: {
        venueId: mundo.m.venueId,
        change: { rawMaterialId: r.id, ingredient: 'Harina', unit: 'KILOGRAM', from: 10, delta: -7, to: 3 },
      },
      contesta: {
        ...{ ok: true, venueId: mundo.m.venueId, rawMaterialId: r.id, ingredient: 'Harina', unit: 'KILOGRAM', delta: -7, newStock: 3 },
        message: `Listo. Salieron 7 kg de «Harina»: quedan 3. Quedó en su punto de reorden (5 kg) o menos: ${cual} sale aparte, y aquí no se confirma que haya llegado.`,
      },
    }
  },
)
const cuantosEncargados = () =>
  prisma.staffVenue.count({ where: { venueId: mundo.m.venueId, active: true, role: { in: ['MANAGER', 'ADMIN', 'OWNER'] } } })

ensena(
  'adjust_raw_material_stock',
  'un conteo que no cambia nada',
  ['venueId', 'rawMaterialId', 'delta', 'unit=KILOGRAM', 'type=COUNT', 'reason'],
  async () => {
    const r = await insumo('Azúcar', 6, 20, [{ remainingQuantity: 6 }])
    return {
      ...{ c: mundo.c, conocidos: [mundo.m.venueId, 'OTHER'], interno: {} },
      pedir: { venueId: mundo.m.venueId, rawMaterialId: r.id, delta: 0, unit: 'KILOGRAM', type: 'COUNT', reason: 'Conteo del lunes' },
      mensaje: [
        {
          dice: 'No cambia la existencia de «Azúcar»: hoy hay 6.',
          sigueIgual: { tabla: 'RawMaterial', es: { id: r.id, currentStock: 6 } },
        },
        {
          dice: 'Se anota como conteo de hoy. Motivo: «Conteo del lunes».',
          guarda: { tabla: 'RawMaterial', es: { id: r.id }, de: { lastCountAt: null }, a: { lastCountAt: expect.any(String) } },
        },
      ],
      datos: {
        venueId: mundo.m.venueId,
        change: { rawMaterialId: r.id, ingredient: 'Azúcar', unit: 'KILOGRAM', from: 6, delta: 0, to: 6 },
      },
      contesta: {
        ...{ ok: true, venueId: mundo.m.venueId, rawMaterialId: r.id, ingredient: 'Azúcar', unit: 'KILOGRAM', delta: 0, newStock: 6 },
        message: 'Listo. La existencia de «Azúcar» no cambió: hay 6.',
      },
    }
  },
)

const estado = (id: string, de: string, a: string) => lote(id, { status: de }, { status: a })
const pedirLote = (batchId: string, accion: 'retener' | 'liberar', motivo: string) => ({
  venueId: mundo.m.venueId,
  batchId,
  accion,
  motivo,
})
const anotado = (r: { id: string }, reason: string) => ({ tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id }, a: { reason } })

ensena('quarantine_batch', 'retener un lote en uso', ['venueId', 'batchId', 'motivo', 'accion=retener'], async () => {
  const r = await insumo('Queso', 12, 100, [{ remainingQuantity: 5, costPerUnit: 90 }, { remainingQuantity: 7 }])
  const nombre = `LOTE-${n}-1`
  return {
    ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
    pedir: pedirLote(r.lotes[0], 'retener', 'Olor raro'),
    mensaje: [
      {
        dice: `Se retiene el lote ${nombre} de «Queso»: no se usa hasta que lo liberen.`,
        guarda: estado(r.lotes[0], 'ACTIVE', 'QUARANTINED'),
      },
      {
        dice: 'Salen 5 kg de existencias: hoy hay 12 y quedarían 7.',
        guarda: mueve(r, 12, -5, 'SPOILAGE', 'Lote retenido: Olor raro', { batchId: r.lotes[0] }),
      },
      { dice: 'Su costo es de $450.00.', guarda: { tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id }, a: { costImpact: -450 } } },
      { dice: 'Motivo: «Olor raro».', guarda: anotado(r, 'Lote retenido: Olor raro') },
    ],
    datos: { change: { insumo: 'Queso', lote: nombre, label: 'Estado del lote', from: 'Activo', to: 'Retenido' } },
    contesta: {
      ...{ ok: true, lote: nombre, insumo: 'Queso', estado: 'Retenido' },
      message: `Listo. Quedó retenido el lote ${nombre} de «Queso»: no se usa hasta que lo liberen. Salieron 5 kg de existencias: quedan 7.`,
    },
  }
})

ensena('quarantine_batch', 'retener un lote ya caducado', ['venueId', 'batchId', 'motivo', 'accion=retener'], async () => {
  const r = await insumo('Queso', 7, 100, [{ remainingQuantity: 5, status: 'EXPIRED' }, { remainingQuantity: 7 }])
  const nombre = `LOTE-${n}-1`
  return {
    ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
    pedir: pedirLote(r.lotes[0], 'retener', 'Olor raro'),
    mensaje: [
      {
        dice: `Se retiene el lote ${nombre} de «Queso»: no se usa hasta que lo liberen.`,
        guarda: estado(r.lotes[0], 'EXPIRED', 'QUARANTINED'),
      },
      {
        dice: 'No cambia las existencias: ese lote ya estaba caducado.',
        sigueIgual: { tabla: 'RawMaterial', es: { id: r.id, currentStock: 7 } },
      },
      { dice: 'Motivo: «Olor raro».', regla: 'queda en la bitácora' },
    ],
    datos: { change: { insumo: 'Queso', lote: nombre, label: 'Estado del lote', from: 'Caducado', to: 'Retenido' } },
    contesta: {
      ...{ ok: true, lote: nombre, insumo: 'Queso', estado: 'Retenido' },
      message: `Listo. Quedó retenido el lote ${nombre} de «Queso»: no se usa hasta que lo liberen. No cambió las existencias: ese lote ya estaba caducado.`,
    },
  }
})

ensena('quarantine_batch', 'liberar un lote con el insumo en negativo', ['venueId', 'batchId', 'motivo', 'accion=liberar'], async () => {
  const r = await insumo('Queso', -2, 100, [{ remainingQuantity: 5, status: 'QUARANTINED' }])
  const nombre = `LOTE-${n}-1`
  return {
    ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
    pedir: pedirLote(r.lotes[0], 'liberar', 'Pasó la revisión'),
    mensaje: [
      { dice: `Se libera el lote ${nombre} de «Queso».`, guarda: estado(r.lotes[0], 'QUARANTINED', 'ACTIVE') },
      {
        dice: 'Regresan 5 kg a existencias: hoy hay -2 y quedarían 3.',
        guarda: mueve(r, -2, 5, 'ADJUSTMENT', 'Lote liberado de cuarentena: Pasó la revisión', { batchId: r.lotes[0] }),
      },
      {
        dice: '2 kg cubren lo que ya había salido sin existencia.',
        guarda: lote(r.lotes[0], { remainingQuantity: 5 }, { remainingQuantity: 3 }),
      },
      { dice: 'Su costo es de $500.00.', guarda: { tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id }, a: { costImpact: 500 } } },
      { dice: 'Motivo: «Pasó la revisión».', guarda: anotado(r, 'Lote liberado de cuarentena: Pasó la revisión') },
    ],
    datos: { change: { insumo: 'Queso', lote: nombre, label: 'Estado del lote', from: 'Retenido', to: 'Activo' } },
    contesta: {
      ...{ ok: true, lote: nombre, insumo: 'Queso', estado: 'Activo', disponible: 3, cubrioDeuda: 2 },
      message: `Listo. Quedó liberado el lote ${nombre} de «Queso». Regresaron 5 kg a existencias: quedan 3. 2 kg cubrieron lo que ya había salido sin existencia.`,
    },
  }
})

ensena(
  'quarantine_batch',
  'liberar un lote que caducó mientras estaba retenido',
  ['venueId', 'batchId', 'motivo', 'accion=liberar'],
  async () => {
    const caduco = new Date(Date.now() - 2 * DIA)
    const r = await insumo('Queso', 7, 100, [
      { remainingQuantity: 5, status: 'QUARANTINED', expirationDate: caduco },
      { remainingQuantity: 7 },
    ])
    const nombre = `LOTE-${n}-1`
    return {
      ...{ c: mundo.c, interno, conocidos: [mundo.m.venueId] },
      pedir: pedirLote(r.lotes[0], 'liberar', 'Terminó la revisión'),
      mensaje: [
        { dice: `Se libera el lote ${nombre} de «Queso».`, guarda: estado(r.lotes[0], 'QUARANTINED', 'EXPIRED') },
        {
          dice: `Caducó el ${fecha(caduco)}: queda como caducado y no regresa nada a existencias (le quedaban 5 kg).`,
          sigueIgual: { tabla: 'RawMaterial', es: { id: r.id, currentStock: 7 } },
        },
        { dice: 'Motivo: «Terminó la revisión».', regla: 'queda en la bitácora' },
      ],
      datos: { change: { insumo: 'Queso', lote: nombre, label: 'Estado del lote', from: 'Retenido', to: 'Caducado' } },
      contesta: {
        ...{ ok: true, lote: nombre, insumo: 'Queso', estado: 'Caducado' },
        message: `Listo. Quedó liberado el lote ${nombre} de «Queso». Caducó el ${fecha(caduco)}: quedó como caducado y no regresó nada a existencias (le quedaban 5 kg).`,
      },
    }
  },
)

describe('entre la vista previa y el «sí»', () => {
  const movimientos = () => prisma.rawMaterialMovement.count({ where: { venueId: mundo.m.venueId } })
  const ajuste = (rawMaterialId: string, delta: number) => ({
    venueId: mundo.m.venueId,
    rawMaterialId,
    delta,
    unit: 'KILOGRAM',
    reason: 'Prueba',
  })

  it('🔴 ajuste: cambió su costo y se detiene; si sólo se vendió, se guarda', async () => {
    const r = await insumo('Harina', 10, 20, [{ remainingQuantity: 10 }])
    const cambiarCosto = () => prisma.rawMaterial.update({ where: { id: r.id }, data: { costPerUnit: 25 } })
    await comprobarQueSeDetiene(mundo.c, 'adjust_raw_material_stock', { pedir: ajuste(r.id, 5), entretanto: cambiarCosto })
    expect(await movimientos()).toBe(0)
    const vista = await mundo.c.call('adjust_raw_material_stock', ajuste(r.id, 5))
    await prisma.rawMaterial.update({ where: { id: r.id }, data: { currentStock: 8 } })
    const hecho = await mundo.c.call('adjust_raw_material_stock', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(hecho).toMatchObject({ ok: true, newStock: 13, message: 'Listo. Entraron 5 kg de «Harina»: quedan 13.' })
  })

  it('🔴 ajuste: su costo cambia justo mientras se guarda y no entra a otro costo', async () => {
    const r = await insumo('Harina', 10, 20, [{ remainingQuantity: 10 }])
    const vista = await mundo.c.call('adjust_raw_material_stock', ajuste(r.id, 5))
    const contesto = await confirmarMientras(mundo.c, 'adjust_raw_material_stock', vista, tx =>
      tx.rawMaterial.update({ where: { id: r.id }, data: { costPerUnit: 25 } }),
    )
    expect(contesto).toMatchObject({ ok: false, stale: true })
    expect(await movimientos()).toBe(0)
  })

  it('🔴 lote: usaron una parte, o caducó, y se detiene', async () => {
    const r = await insumo('Queso', 5, 100, [{ remainingQuantity: 5 }])
    await comprobarQueSeDetiene(mundo.c, 'quarantine_batch', {
      pedir: pedirLote(r.lotes[0], 'retener', 'Olor raro'),
      entretanto: () => prisma.stockBatch.update({ where: { id: r.lotes[0] }, data: { remainingQuantity: 4 } }),
    })
    const q = await insumo('Jamón', 0, 100, [{ remainingQuantity: 5, status: 'QUARANTINED' }])
    await comprobarQueSeDetiene(mundo.c, 'quarantine_batch', {
      pedir: pedirLote(q.lotes[0], 'liberar', 'Pasó la revisión'),
      entretanto: () => prisma.stockBatch.update({ where: { id: q.lotes[0] }, data: { expirationDate: new Date(Date.now() - DIA) } }),
    })
    expect(await movimientos()).toBe(0)
  })
})
