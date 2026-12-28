/** hz:39ee10e9:D9 · `log_waste`: cuánto se descuenta de verdad, cuánto queda «sin existencia», cuánto cuesta y qué aviso se enciende. */
import type { Prisma } from '@prisma/client'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : jest.fn().mockResolvedValue(true)) }),
}))

import { registerInventoryWasteTools } from '@/mcp/tools/inventoryWaste'
import prisma from '@/utils/prismaClient'
import { type Caso, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { categoria } from '../../commission/_mundoComisiones'
import type { Cambio, Fila } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, laFila, mundoDelAsistente } from './_mundo'

const limpiar = async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.notification.deleteMany({ where })
  await prisma.inventoryMovement.deleteMany({ where: { inventory: where } })
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.inventoryWasteReport.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
  await prisma.product.deleteMany({ where })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('merma', registerInventoryWasteTools)
beforeEach(limpiar)

let n = 0
/** «Vela», que se cuenta por pieza. */
const vela = async (currentStock: number, cost: number | null = 10) =>
  prisma.product.create({
    data: {
      ...{ venueId: mundo.m.venueId, categoryId: await categoria(mundo.m), sku: `vela-${++n}`, name: 'Vela', price: 50, cost },
      ...{ trackInventory: true, inventoryMethod: 'QUANTITY' },
      inventory: { create: { venueId: mundo.m.venueId, currentStock, minimumStock: 0 } },
    },
    include: { inventory: true },
  })
/** «Leche», por litro, con sus lotes: `[litros, costo por litro, días para caducar]`. */
const leche = (lotes: [number, number, number][], mas: Partial<Prisma.RawMaterialUncheckedCreateInput> = {}) => {
  const venueId = mundo.m.venueId
  return prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Leche', sku: `leche-${++n}`, category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ currentStock: lotes.reduce((s, [q]) => s + q, 0), minimumStock: 0, reorderPoint: 1, costPerUnit: 20, avgCostPerUnit: 20 },
      ...mas,
      batches: {
        create: lotes.map(([q, costPerUnit, dias], i) => ({
          ...{ venueId, batchNumber: `L-${i + 1}`, initialQuantity: q, remainingQuantity: q, unit: 'LITER' as const, costPerUnit },
          receivedDate: new Date(Date.now() - (9 - i) * 86_400_000),
          expirationDate: new Date(Date.now() + dias * 86_400_000),
        })),
      },
    },
    include: { batches: { orderBy: { batchNumber: 'asc' } } },
  })
}

const interno: Caso['interno'] = {
  'InventoryWasteReport.idempotencyKey': 'el folio, que va en `preview`',
  'InventoryWasteReport.payloadHash': 'la huella de lo pedido',
  'InventoryWasteReport.reportedByStaffId': [expect.any(String), 'quien lo pide'],
  'InventoryWasteReport.status': ['APPLIED', 'quedó registrada'],
  'InventoryMovement.createdBy': 'quien lo pide',
  'RawMaterialMovement.createdBy': 'quien lo pide',
  'StockBatch.depletedAt': 'cuándo se acabó el lote',
}
/** El mismo folio no resta dos veces. */
const alRepetir = { message: 'Esta merma ya estaba registrada: no se descontó otra vez.' }
const FIN = { dice: 'No se puede deshacer desde aquí.', regla: 'no hay herramienta que la deshaga' }
const PREVIA = (preview: object) => ({ preview: { sku: expect.any(String), nota: null, folio: expect.any(String), ...preview } })
const reporte = (es: Fila, a: Fila): Efecto => ({
  tabla: 'InventoryWasteReport',
  es: { venueId: mundo.m.venueId, source: 'MCP', ...es },
  a,
})
const contesta = (declared: string, deducted: string, unrecorded: string, message: string) => (guardado: Cambio[]) => ({
  ...{ ok: true, message },
  report: { reportId: laFila(guardado, 'InventoryWasteReport').id, declared, deducted, unrecorded },
})

ensena('log_waste', 'alcanza', ['venueId', 'name', 'quantity', 'reasonCode=DROPPED', 'note'], async () => {
  const p = await vela(8)
  const reason = 'Se cayó / derramó: en la bodega'
  return {
    ...{ c: mundo.c, interno, alRepetir, conocidos: [mundo.m.venueId, p.id] },
    pedir: { venueId: mundo.m.venueId, name: 'vela', quantity: 5, reasonCode: 'DROPPED', note: 'en la bodega' },
    mensaje: [
      {
        dice: 'Se registra una merma de 5 unidades de «Vela» (producto). Motivo: Se cayó / derramó.',
        guarda: reporte({ productId: p.id, itemType: 'PRODUCT', unit: 'UNIT' }, { declaredQuantity: 5, reasonCode: 'DROPPED' }),
      },
      { dice: 'Nota: «en la bodega».', guarda: reporte({ productId: p.id }, { note: 'en la bodega' }) },
      {
        dice: 'Se descuentan 5 unidades de existencias: hoy quedarían 3 unidades.',
        guarda: [
          { tabla: 'Inventory', es: { productId: p.id }, de: { currentStock: 8 }, a: { currentStock: 3 } },
          {
            tabla: 'InventoryMovement',
            es: { inventoryId: p.inventory!.id, type: 'LOSS', reason },
            a: { quantity: -5, previousStock: 8, newStock: 3 },
          },
          reporte({ productId: p.id }, { deductedQuantity: 5 }),
        ],
      },
      {
        dice: 'En el reporte de mermas suma $50.00.',
        guarda: [
          reporte({ productId: p.id }, { costImpact: 50, costState: 'KNOWN', unitCostSnapshot: 10 }),
          { tabla: 'InventoryMovement', es: { inventoryId: p.inventory!.id }, a: { unitCost: 10 } },
        ],
      },
      FIN,
    ],
    datos: PREVIA({ articulo: 'Vela', tipo: 'Producto', cantidad: '5 unidades', motivo: 'Se cayó / derramó', nota: 'en la bodega' }),
    contesta: contesta(
      '5',
      '5',
      '0',
      'Listo: quedó registrada la merma de 5 unidades de «Vela». Se descontaron 5 unidades de existencias: hoy quedan 3 unidades. En el reporte de mermas suma $50.00.',
    ),
  }
})

ensena('log_waste', 'no alcanza', ['venueId', 'itemType=PRODUCT', 'itemId', 'unit', 'quantity', 'reasonCode=DEFECTIVE'], async () => {
  const p = await vela(3)
  return {
    ...{ c: mundo.c, interno, alRepetir, conocidos: [mundo.m.venueId] },
    pedir: { venueId: mundo.m.venueId, itemType: 'PRODUCT', itemId: p.id, unit: 'UNIT', quantity: 5, reasonCode: 'DEFECTIVE' },
    mensaje: [
      {
        dice: 'Se registra una merma de 5 unidades de «Vela» (producto). Motivo: Dañado / roto.',
        guarda: reporte({ productId: p.id, itemType: 'PRODUCT', unit: 'UNIT' }, { declaredQuantity: 5, reasonCode: 'DEFECTIVE' }),
      },
      {
        dice: 'Se descuentan 3 unidades de existencias: hoy quedarían 0 unidades.',
        guarda: [
          { tabla: 'Inventory', es: { productId: p.id }, de: { currentStock: 3 }, a: { currentStock: 0 } },
          {
            tabla: 'InventoryMovement',
            es: { inventoryId: p.inventory!.id, type: 'LOSS', reason: 'Dañado / roto' },
            a: { quantity: -3, previousStock: 3, newStock: 0 },
          },
          reporte({ productId: p.id }, { deductedQuantity: 3 }),
        ],
      },
      {
        dice: 'No hay más: 2 unidades se anotan como «sin existencia».',
        guarda: reporte({ productId: p.id }, { unrecordedQuantity: 2 }),
      },
      {
        dice: 'En el reporte de mermas suma $30.00; lo demás va sin costo.',
        guarda: [
          reporte({ productId: p.id }, { costImpact: 30, costState: 'PARTIAL', unitCostSnapshot: 10 }),
          { tabla: 'InventoryMovement', es: { inventoryId: p.inventory!.id }, a: { unitCost: 10 } },
        ],
      },
      FIN,
    ],
    datos: PREVIA({ articulo: 'Vela', tipo: 'Producto', cantidad: '5 unidades', motivo: 'Dañado / roto' }),
    contesta: contesta(
      '5',
      '3',
      '2',
      'Listo: quedó registrada la merma de 5 unidades de «Vela». Se descontaron 3 unidades de existencias: hoy quedan 0 unidades. No había más: 2 unidades se anotaron como «sin existencia». En el reporte de mermas suma $30.00; lo demás va sin costo.',
    ),
  }
})

ensena(
  'log_waste',
  'caducó: sale del lote que caduca primero, a su costo, y enciende el aviso',
  ['venueId', 'itemType=RAW_MATERIAL', 'itemId', 'quantity', 'reasonCode=EXPIRED'],
  async () => {
    // El primero en llegar costó $20; el que caduca antes, $30.
    const r = await leche(
      ...([
        [
          [2, 20, 30],
          [1, 30, 1],
        ],
        { reorderPoint: 2, notifyOnLowStock: true },
      ] as Parameters<typeof leche>),
    )
    const [, porCaducar] = r.batches
    return {
      ...{ c: mundo.c, alRepetir, conocidos: [mundo.m.venueId, mundo.m.owner], llegaDespues: ['LowStockAlert', 'Notification'] },
      interno: {
        ...interno,
        'Notification.title': 'el texto del aviso',
        'Notification.message': 'el texto del aviso',
        'Notification.actionUrl': 'a dónde lleva el aviso',
        'Notification.actionLabel': 'a dónde lleva el aviso',
        'Notification.metadata': 'los datos del aviso',
        'Notification.channels': 'por dónde llega',
        'Notification.priority': 'cómo se pinta',
        'Notification.type': 'de qué es',
        'Notification.sentAt': 'cuándo salió',
      },
      pedir: { venueId: mundo.m.venueId, itemType: 'RAW_MATERIAL', itemId: r.id, quantity: '1', reasonCode: 'EXPIRED' },
      mensaje: [
        {
          dice: 'Se registra una merma de 1 L de «Leche» (insumo). Motivo: Caducó.',
          guarda: reporte({ rawMaterialId: r.id, itemType: 'RAW_MATERIAL', unit: 'LITER' }, { declaredQuantity: 1, reasonCode: 'EXPIRED' }),
        },
        {
          dice: 'Se descuenta 1 L de existencias: hoy quedarían 2 L.',
          guarda: [
            { tabla: 'RawMaterial', es: { id: r.id }, de: { currentStock: 3 }, a: { currentStock: 2 } },
            {
              tabla: 'RawMaterialMovement',
              es: { rawMaterialId: r.id, type: 'SPOILAGE', unit: 'LITER', reason: 'Caducó' },
              a: { quantity: -1, previousStock: 3, newStock: 2 },
            },
            reporte({ rawMaterialId: r.id }, { deductedQuantity: 1 }),
          ],
        },
        {
          dice: 'En el reporte de mermas suma $30.00.',
          guarda: [
            reporte({ rawMaterialId: r.id }, { costImpact: 30, costState: 'KNOWN' }),
            { tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id, batchId: porCaducar.id }, a: { costImpact: -30 } },
            {
              ...{ tabla: 'StockBatch', es: { id: porCaducar.id } },
              ...{ de: { remainingQuantity: 1, status: 'ACTIVE' }, a: { remainingQuantity: 0, status: 'DEPLETED' } },
            },
          ],
        },
        {
          dice: 'Queda en su punto de reorden (2 L) o menos: después de guardar sale su aviso de existencia baja para gerentes y dueños.',
          guarda: [
            {
              tabla: 'LowStockAlert',
              es: { venueId: mundo.m.venueId, rawMaterialId: r.id },
              a: { alertType: 'LOW_STOCK', threshold: 2, currentLevel: 2, status: 'ACTIVE' },
            },
            {
              tabla: 'Notification',
              es: { venueId: mundo.m.venueId, recipientId: mundo.m.owner, entityType: 'RawMaterial', entityId: r.id },
              a: {},
            },
          ],
        },
        FIN,
      ],
      datos: PREVIA({ articulo: 'Leche', tipo: 'Insumo', cantidad: '1 L', motivo: 'Caducó' }),
      contesta: contesta(
        '1',
        '1',
        '0',
        'Listo: quedó registrada la merma de 1 L de «Leche». Se descontó 1 L de existencias: hoy quedan 2 L. En el reporte de mermas suma $30.00. Quedó en su punto de reorden (2 L) o menos: su aviso de existencia baja para gerentes y dueños sale aparte, y aquí no se confirma que haya llegado.',
      ),
    }
  },
)

ensena(
  'log_waste',
  'no hay nada que descontar',
  ['venueId', 'itemType=RAW_MATERIAL', 'itemId', 'quantity', 'reasonCode=SPOILED'],
  async () => {
    const r = await leche([])
    return {
      ...{ c: mundo.c, interno, alRepetir, conocidos: [mundo.m.venueId] },
      pedir: { venueId: mundo.m.venueId, itemType: 'RAW_MATERIAL', itemId: r.id, quantity: 2.5, reasonCode: 'SPOILED' },
      mensaje: [
        {
          dice: 'Se registra una merma de 2.5 L de «Leche» (insumo). Motivo: Se echó a perder.',
          guarda: reporte(
            { rawMaterialId: r.id, itemType: 'RAW_MATERIAL', unit: 'LITER' },
            { declaredQuantity: 2.5, reasonCode: 'SPOILED' },
          ),
        },
        {
          dice: 'No hay existencia que descontar: 2.5 L se anotan como «sin existencia».',
          guarda: reporte({ rawMaterialId: r.id }, { unrecordedQuantity: 2.5, deductedQuantity: 0, costImpact: null, costState: 'NONE' }),
        },
        FIN,
      ],
      datos: PREVIA({ articulo: 'Leche', tipo: 'Insumo', cantidad: '2.5 L', motivo: 'Se echó a perder' }),
      contesta: contesta(
        '2.5',
        '0',
        '2.5',
        'Listo: quedó registrada la merma de 2.5 L de «Leche». No había existencia que descontar: 2.5 L se anotaron como «sin existencia».',
      ),
    }
  },
)

ensena(
  'log_waste',
  'existencia que no viene de ningún lote: sin costo',
  ['venueId', 'itemType=RAW_MATERIAL', 'itemId', 'quantity', 'reasonCode=OTHER', 'note'],
  async () => {
    const r = await leche([], { currentStock: 5 })
    const reason = 'Otro: se usó para limpiar (ajuste directo, sin lotes)'
    return {
      ...{ c: mundo.c, interno, alRepetir, conocidos: [mundo.m.venueId] },
      pedir: {
        venueId: mundo.m.venueId,
        itemType: 'RAW_MATERIAL',
        itemId: r.id,
        quantity: 2,
        reasonCode: 'OTHER',
        note: 'se usó para limpiar',
      },
      mensaje: [
        {
          dice: 'Se registra una merma de 2 L de «Leche» (insumo). Motivo: Otro.',
          guarda: reporte({ rawMaterialId: r.id, itemType: 'RAW_MATERIAL', unit: 'LITER' }, { declaredQuantity: 2, reasonCode: 'OTHER' }),
        },
        { dice: 'Nota: «se usó para limpiar».', guarda: reporte({ rawMaterialId: r.id }, { note: 'se usó para limpiar' }) },
        {
          dice: 'Se descuentan 2 L de existencias: hoy quedarían 3 L.',
          guarda: [
            { tabla: 'RawMaterial', es: { id: r.id }, de: { currentStock: 5 }, a: { currentStock: 3 } },
            {
              tabla: 'RawMaterialMovement',
              es: { rawMaterialId: r.id, type: 'SPOILAGE', unit: 'LITER', reason },
              a: { quantity: -2, previousStock: 5, newStock: 3 },
            },
            reporte({ rawMaterialId: r.id }, { deductedQuantity: 2 }),
          ],
        },
        {
          dice: 'En el reporte de mermas va sin costo.',
          guarda: reporte({ rawMaterialId: r.id }, { costImpact: null, costState: 'UNKNOWN' }),
        },
        FIN,
      ],
      datos: PREVIA({ articulo: 'Leche', tipo: 'Insumo', cantidad: '2 L', motivo: 'Otro', nota: 'se usó para limpiar' }),
      contesta: contesta(
        '2',
        '2',
        '0',
        'Listo: quedó registrada la merma de 2 L de «Leche». Se descontaron 2 L de existencias: hoy quedan 3 L. En el reporte de mermas va sin costo.',
      ),
    }
  },
)

describe('entre la vista previa y el «sí»', () => {
  const pedir = async (itemType: 'PRODUCT' | 'RAW_MATERIAL', itemId: string, quantity: number) =>
    (await mundo.c.call('log_waste', { venueId: mundo.m.venueId, itemType, itemId, quantity, reasonCode: 'DROPPED' })).confirmationPayload
  const cuantas = () => prisma.inventoryWasteReport.count({ where: { venueId: mundo.m.venueId } })

  it('🔴 se vendió y ya no alcanza: se detiene y no guarda nada', async () => {
    const p = await vela(5)
    const payload = await pedir('PRODUCT', p.id, 5)
    await prisma.inventory.update({ where: { id: p.inventory!.id }, data: { currentStock: 4 } })
    expect(await mundo.c.call('log_waste', payload)).toMatchObject({ ok: false, stale: true })
    expect(await cuantas()).toBe(0)
    expect(Number((await prisma.inventory.findUniqueOrThrow({ where: { id: p.inventory!.id } })).currentStock)).toBe(4)
  })

  it('se vendió algo y sigue alcanzando: se guarda y dice cuánto queda de verdad', async () => {
    const p = await vela(8)
    const payload = await pedir('PRODUCT', p.id, 5)
    await prisma.inventory.update({ where: { id: p.inventory!.id }, data: { currentStock: 7 } })
    expect((await mundo.c.call('log_waste', payload)).message).toContain('Se descontaron 5 unidades de existencias: hoy quedan 2 unidades.')
    expect(await cuantas()).toBe(1)
  })

  it('🔴 le cambiaron el costo: se detiene', async () => {
    const p = await vela(8)
    const payload = await pedir('PRODUCT', p.id, 5)
    await prisma.product.update({ where: { id: p.id }, data: { cost: 12 } })
    expect(await mundo.c.call('log_waste', payload)).toMatchObject({ ok: false, stale: true })
    expect(await cuantas()).toBe(0)
  })

  it('🔴 otra persona se lleva el insumo justo mientras se guarda: no se registra otra cosa', async () => {
    const r = await leche([[3, 20, 30]])
    const confirmationArguments = await pedir('RAW_MATERIAL', r.id, 3)
    const contesto = await confirmarMientras(
      mundo.c,
      'log_waste',
      { confirmationArguments, confirmationToken: undefined as never },
      async tx => {
        await tx.rawMaterial.update({ where: { id: r.id }, data: { currentStock: 1 } })
        await tx.stockBatch.update({ where: { id: r.batches[0].id }, data: { remainingQuantity: 1 } })
      },
    )
    expect(contesto).toMatchObject({ ok: false, stale: true })
    expect(await cuantas()).toBe(0)
    expect(Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: r.id } })).currentStock)).toBe(1)
  })
})
