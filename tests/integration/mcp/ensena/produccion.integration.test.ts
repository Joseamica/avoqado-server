/** hz:39ee10e9:D9 · `register_production` y `undo_production`: qué entra o sale, a qué costo, cuándo caduca y qué ya no se puede quitar. */
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import type { Prisma } from '@prisma/client'
import { registerProductionTools } from '@/mcp/tools/produccion'
import { registrarProduccion } from '@/services/inventory/produccion.service'
import { markExpiredBatches } from '@/services/dashboard/fifoBatch.service'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import type { Fila } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, laFila, mundoDelAsistente } from './_mundo'

const DIA = 86_400_000
const limpiar = async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.inventoryProductionRun.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('produccion', registerProductionTools)
beforeEach(limpiar)

let n = 0
/** Un insumo «Lo hacemos aquí». Lo que ya había va en un lote. */
const horneada = (name: string, currentStock: number, costPerUnit: number, mas: Partial<Prisma.RawMaterialUncheckedCreateInput> = {}) => {
  const venueId = mundo.m.venueId
  return prisma.rawMaterial.create({
    data: {
      ...{ venueId, name, sku: `H-${++n}`, category: 'BREAD', unit: 'PIECE', unitType: 'COUNT', producedInHouse: true },
      ...{ currentStock, minimumStock: 0, reorderPoint: 0, costPerUnit, avgCostPerUnit: costPerUnit },
      ...mas,
      ...(currentStock > 0 && {
        batches: {
          create: {
            ...{
              venueId,
              batchNumber: `AYER-${n}`,
              initialQuantity: currentStock,
              remainingQuantity: currentStock,
              unit: 'PIECE',
              costPerUnit,
            },
            receivedDate: new Date(Date.now() - DIA),
          },
        },
      }),
    },
  })
}
const producir = (rawMaterialId: string, quantity: number, lastSeenProductionRunId: string | null = null) =>
  registrarProduccion(mundo.m.venueId, mundo.m.owner, {
    idempotencyKey: `antes-${++n}-${Date.now()}`,
    items: [{ rawMaterialId, quantity, lastSeenProductionRunId }],
  })
const enSuZona = (fecha: Date, forma: string) => formatInTimeZone(fecha, 'America/Mexico_City', forma, { locale: es })
const hora = (fecha: Date) => fecha.toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Mexico_City' })
const laDuena = async () => {
  const s = await prisma.staff.findUniqueOrThrow({ where: { id: mundo.m.owner }, select: { firstName: true, lastName: true } })
  return `${s.firstName} ${s.lastName}`.trim()
}

const interno: Caso['interno'] = {
  'InventoryProductionRun.idempotencyKey': 'la clave, que va en los datos',
  'InventoryProductionRun.requestHash': 'la huella de lo pedido',
  'InventoryProductionRun.result': 'el comprobante, con lo mismo que ya se dijo',
  'InventoryProductionRun.createdById': [expect.any(String), 'quien lo pide'],
  'RawMaterialMovement.createdBy': 'quien lo pide',
  'RawMaterialMovement.reference': 'de qué producción es',
  'RawMaterialMovement.batchId': 'el lote que nace con la producción',
  'RawMaterial.lastProductionRunId': 'cuál fue su última producción',
  'StockBatch.batchNumber': 'el número que le toca',
  'StockBatch.receivedDate': 'cuándo entró',
  'StockBatch.depletedAt': 'cuándo se acabó',
}
const entra = (r: { id: string }, de: number, q: number, costo: number, lote: Fila): Efecto[] => [
  { tabla: 'RawMaterial', es: { id: r.id }, de: { currentStock: de }, a: { currentStock: de + q } },
  {
    ...{ tabla: 'RawMaterialMovement', es: { rawMaterialId: r.id, type: 'ADJUSTMENT', unit: 'PIECE', reason: 'Producción' } },
    a: { quantity: q, previousStock: de, newStock: de + q },
  },
  { tabla: 'StockBatch', es: { rawMaterialId: r.id, unit: 'PIECE' }, a: { initialQuantity: q, costPerUnit: costo, ...lote } },
]

ensena(
  'register_production',
  'dos insumos: uno perecedero y otro en negativo, sin costo',
  ['venueId', 'items[].rawMaterialId', 'items[].quantity'],
  async () => {
    const concha = await horneada('Concha', 5, 4, { perishable: true, shelfLifeDays: 2 })
    const bolillo = await horneada('Bolillo', -3, 0)
    const primera = await producir(concha.id, 10)
    const { createdAt } = await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: primera.runId } })
    const caduca = new Date(Date.now() + 2 * DIA)
    return {
      ...{ c: mundo.c, conocidos: [mundo.m.venueId, 'BREAD'] },
      interno: { ...interno, 'StockBatch.expirationDate': 'el día que se dice, a la hora en que entró' },
      pedir: {
        venueId: mundo.m.venueId,
        items: [
          { rawMaterialId: concha.id, quantity: 40 },
          { rawMaterialId: bolillo.id, quantity: 20.5 },
        ],
      },
      mensaje: [
        {
          dice: `Entran 40 piezas de «Concha» (SKU ${concha.sku}): hoy hay 15 y quedarían 55.`,
          guarda: [
            { tabla: 'InventoryProductionRun', es: { venueId: mundo.m.venueId }, a: {} },
            ...entra(concha, 15, 40, 4, { remainingQuantity: 40, status: 'ACTIVE' }),
          ],
        },
        {
          dice: 'Su costo es de $160.00.',
          guarda: { tabla: 'RawMaterialMovement', es: { rawMaterialId: concha.id, quantity: 40 }, a: { costImpact: 160 } },
        },
        {
          dice: `Su caducidad es el ${enSuZona(caduca, "d 'de' MMMM 'de' yyyy")}.`,
          guarda: { tabla: 'StockBatch', es: { rawMaterialId: concha.id }, a: {} },
        },
        {
          dice: `La última producción fue de 10 piezas (${hora(createdAt)}, ${await laDuena()}).`,
          sigueIgual: { tabla: 'InventoryProductionRun', es: { id: primera.runId } },
        },
        {
          dice: `Entran 20.5 piezas de «Bolillo» (SKU ${bolillo.sku}): hoy hay -3 y quedarían 17.5.`,
          guarda: entra(bolillo, -3, 20.5, 0, { status: 'ACTIVE' }),
        },
        {
          dice: '3 piezas cubren lo que ya había salido sin existencia.',
          guarda: { tabla: 'StockBatch', es: { rawMaterialId: bolillo.id, initialQuantity: 20.5 }, a: { remainingQuantity: 17.5 } },
        },
        {
          dice: 'Su costo es de $0.00.',
          guarda: { tabla: 'RawMaterialMovement', es: { rawMaterialId: bolillo.id, quantity: 20.5 }, a: { costImpact: 0 } },
        },
        { dice: 'Es su primera producción.', regla: 'no tenía ninguna' },
        { dice: 'No se descuentan los ingredientes con que se hizo.', regla: 'producir sólo suma lo producido' },
      ],
      datos: {
        ...{ venueId: mundo.m.venueId, idempotencyKey: expect.stringMatching(/^prod-/) },
        expectedLastProductions: { [concha.id]: primera.runId, [bolillo.id]: null },
        items: [
          {
            ...{ rawMaterialId: concha.id, name: 'Concha', sku: concha.sku, unit: 'PIECE', from: 15, quantity: 40, to: 55 },
            lastProduction: { quantity: '10', createdAt: createdAt.toISOString(), createdByName: await laDuena(), undoneAt: null },
          },
          {
            rawMaterialId: bolillo.id,
            name: 'Bolillo',
            sku: bolillo.sku,
            unit: 'PIECE',
            from: -3,
            quantity: 20.5,
            to: 17.5,
            lastProduction: null,
          },
        ],
      },
      contesta: guardado => {
        const lote = (id: string) => guardado.find(x => x.tabla === 'StockBatch' && x.fila.rawMaterialId === id)!.fila.id
        return {
          ...{ ok: true, venueId: mundo.m.venueId, runId: laFila(guardado, 'InventoryProductionRun').id, replayed: false },
          idempotencyKey: laFila(guardado, 'InventoryProductionRun').idempotencyKey,
          items: [concha, bolillo]
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .map(({ id, name }) => ({
              ...{ rawMaterialId: id, name, unit: 'PIECE', batchId: lote(id) },
              ...(id === concha.id
                ? { quantity: '40', newStock: '55', previousRunId: primera.runId }
                : { quantity: '20.5', newStock: '17.5', previousRunId: null }),
            })),
          message: `Listo: quedó registrada la producción. ${[concha, bolillo]
            .sort((a, b) => (a.id < b.id ? -1 : 1))
            .map(i => (i === concha ? 'Entraron 40 piezas de «Concha»: quedan 55.' : 'Entraron 20.5 piezas de «Bolillo»: quedan 17.5.'))
            .join(' ')}`,
        }
      },
      alRepetir: {
        alreadyRegistered: true,
        idempotencyKey: undefined,
        replayed: true,
        undoneAt: null,
        undoneByName: null,
        venueId: undefined,
        message: 'Esta producción ya estaba registrada; no se sumó otra vez.',
      },
    }
  },
)

const sale = (id: string, lote: string, de: number, q: number, quedaEnLote: number, costImpact: number): Efecto[] => [
  { tabla: 'RawMaterial', es: { id }, de: { currentStock: de }, a: { currentStock: de - q } },
  {
    ...{
      tabla: 'RawMaterialMovement',
      es: { rawMaterialId: id, batchId: lote, type: 'ADJUSTMENT', unit: 'PIECE', reason: 'Producción deshecha' },
    },
    a: { quantity: -q, previousStock: de, newStock: de - q, costImpact },
  },
  {
    ...{ tabla: 'StockBatch', es: { id: lote }, de: { remainingQuantity: quedaEnLote + q, status: 'ACTIVE' } },
    a: { remainingQuantity: quedaEnLote, status: quedaEnLote ? 'ACTIVE' : 'DEPLETED' },
  },
]
const QUEDA_MARCADA = (runId: string) => ({
  dice: 'Queda marcada como deshecha, y eso no se puede revertir.',
  guarda: {
    tabla: 'InventoryProductionRun',
    es: { id: runId },
    de: { undoneAt: null, undoneById: null },
    a: { undoneById: mundo.m.owner },
  },
})

ensena('undo_production', 'completa: sigue todo ahí', ['venueId', 'runId'], async () => {
  const concha = await horneada('Concha', 5, 4)
  const { runId, items } = await producir(concha.id, 40)
  const { createdAt } = await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: runId } })
  return {
    ...{ c: mundo.c, conocidos: [mundo.m.venueId] },
    interno: { ...interno, 'InventoryProductionRun.undoneAt': 'cuándo' },
    pedir: { venueId: mundo.m.venueId, runId },
    mensaje: [
      { dice: `Se deshace la producción del ${hora(createdAt)} (${await laDuena()}).`, regla: 'cuál es' },
      { dice: 'Se quitan 40 piezas de «Concha»: hoy hay 45 y quedarían 5.', guarda: sale(concha.id, items[0].batchId!, 45, 40, 0, -160) },
      QUEDA_MARCADA(runId),
    ],
    datos: {
      ...{ venueId: mundo.m.venueId, runId },
      items: [{ rawMaterialId: concha.id, name: 'Concha', unit: 'PIECE', quantity: '40', stockNow: 45 }],
    },
    contesta: {
      ...{ ok: true, venueId: mundo.m.venueId, runId, alreadyUndone: false, undoneAt: expect.any(String) },
      items: [{ rawMaterialId: concha.id, name: 'Concha', unit: 'PIECE', quantity: '40', newStock: '5' }],
      message: 'Listo: la producción quedó deshecha. Se quitaron 40 piezas de «Concha»: quedan 5.',
    },
    alRepetir: { alreadyUndone: true, message: 'Esa producción ya estaba deshecha; no se quitó nada otra vez.' },
  }
})

ensena('undo_production', 'una parte ya caducó y otra ya se vendió', ['venueId', 'runId'], async () => {
  const concha = await horneada('Concha', 0, 4, { perishable: true, shelfLifeDays: 2 })
  const bolillo = await horneada('Bolillo', 0, 2)
  const r = await registrarProduccion(mundo.m.venueId, mundo.m.owner, {
    idempotencyKey: `antes-${++n}-${Date.now()}`,
    items: [concha, bolillo].map(({ id }) => ({ rawMaterialId: id, quantity: 10, lastSeenProductionRunId: null })),
  })
  const lote = (id: string) => r.items.find(i => i.rawMaterialId === id)!.batchId!
  const { createdAt } = await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: r.runId } })
  // De las conchas se vendieron 4 y las otras 6 caducaron; de los bolillos se vendieron 7.
  await prisma.stockBatch.update({
    where: { id: lote(concha.id) },
    data: { remainingQuantity: 6, expirationDate: new Date(Date.now() - DIA) },
  })
  await prisma.rawMaterial.update({ where: { id: concha.id }, data: { currentStock: 6 } })
  await markExpiredBatches(mundo.m.venueId)
  await prisma.stockBatch.update({ where: { id: lote(bolillo.id) }, data: { remainingQuantity: 3 } })
  await prisma.rawMaterial.update({ where: { id: bolillo.id }, data: { currentStock: 3 } })
  const orden = [concha, bolillo].sort((a, b) => (a.id < b.id ? -1 : 1))
  const dice = (ya: boolean) => ({
    [concha.id]: `${ya ? 'Se quitaron 4 piezas de «Concha»: quedan -4' : 'Se quitan 4 piezas de «Concha»: hoy hay 0 y quedarían -4'}. De esa producción ya habían salido 4 piezas: por eso ${ya ? 'queda' : 'quedaría'} en negativo. Ya habían caducado 6 piezas, que no se ${ya ? 'volvieron' : 'vuelven'} a quitar.`,
    [bolillo.id]: `${ya ? 'Se quitaron 10 piezas de «Bolillo»: quedan -7' : 'Se quitan 10 piezas de «Bolillo»: hoy hay 3 y quedarían -7'}. De esa producción ya habían salido 7 piezas: por eso ${ya ? 'queda' : 'quedaría'} en negativo.`,
  })
  const deshecha = { rawMaterialId: expect.any(String), type: 'ADJUSTMENT', unit: 'PIECE', reason: 'Producción deshecha' }
  const efectos: Record<string, Efecto[]> = {
    [concha.id]: [
      { tabla: 'RawMaterial', es: { id: concha.id }, de: { currentStock: 0 }, a: { currentStock: -4 } },
      {
        ...{ tabla: 'RawMaterialMovement', es: { ...deshecha, rawMaterialId: concha.id } },
        a: { quantity: -4, previousStock: 0, newStock: -4, costImpact: -16 },
      },
    ],
    [bolillo.id]: [
      { tabla: 'RawMaterial', es: { id: bolillo.id }, de: { currentStock: 3 }, a: { currentStock: -7 } },
      {
        ...{ tabla: 'RawMaterialMovement', es: { ...deshecha, rawMaterialId: bolillo.id, batchId: lote(bolillo.id) } },
        a: { quantity: -3, previousStock: 3, newStock: 0, costImpact: -6 },
      },
      {
        ...{ tabla: 'RawMaterialMovement', es: { ...deshecha, rawMaterialId: bolillo.id, batchId: null } },
        a: { quantity: -7, previousStock: 0, newStock: -7, costImpact: -14 },
      },
      {
        ...{ tabla: 'StockBatch', es: { id: lote(bolillo.id) }, de: { remainingQuantity: 3, status: 'ACTIVE' } },
        a: { remainingQuantity: 0, status: 'DEPLETED' },
      },
    ],
  }
  return {
    ...{ c: mundo.c, conocidos: [mundo.m.venueId] },
    interno: { ...interno, 'InventoryProductionRun.undoneAt': 'cuándo' },
    pedir: { venueId: mundo.m.venueId, runId: r.runId },
    mensaje: [
      { dice: `Se deshace la producción del ${hora(createdAt)} (${await laDuena()}).`, regla: 'cuál es' },
      ...orden.map(({ id }) => ({ dice: dice(false)[id], guarda: efectos[id] })),
      QUEDA_MARCADA(r.runId),
    ],
    datos: {
      ...{ venueId: mundo.m.venueId, runId: r.runId },
      items: expect.arrayContaining([
        { rawMaterialId: concha.id, name: 'Concha', unit: 'PIECE', quantity: '10', stockNow: 0 },
        { rawMaterialId: bolillo.id, name: 'Bolillo', unit: 'PIECE', quantity: '10', stockNow: 3 },
      ]),
    },
    contesta: {
      ...{
        ok: true,
        venueId: mundo.m.venueId,
        runId: r.runId,
        alreadyUndone: false,
        undoneAt: expect.any(String),
        items: orden.map(({ id, name }) => ({
          ...{ rawMaterialId: id, name, unit: 'PIECE', quantity: '10' },
          ...(id === concha.id ? { newStock: '-4', alreadyExpired: '6' } : { newStock: '-7' }),
        })),
      },
      message: ['Listo: la producción quedó deshecha.', ...orden.map(({ id }) => dice(true)[id])].join(' '),
    },
    alRepetir: { alreadyUndone: true, message: 'Esa producción ya estaba deshecha; no se quitó nada otra vez.' },
  }
})

ensena('undo_production', 'lo que se vendió de ella se quita de la siguiente', ['venueId', 'runId'], async () => {
  const concha = await horneada('Concha', 0, 4)
  const primera = await producir(concha.id, 10)
  const { createdAt } = await prisma.inventoryProductionRun.findUniqueOrThrow({ where: { id: primera.runId } })
  // Se vendieron 4 de la primera, y luego salió otra producción de 10.
  await prisma.stockBatch.update({ where: { id: primera.items[0].batchId! }, data: { remainingQuantity: 6 } })
  await prisma.rawMaterial.update({ where: { id: concha.id }, data: { currentStock: 6 } })
  const segunda = await producir(concha.id, 10, primera.runId)
  const [uno, dos] = [primera, segunda].map(r => r.items[0].batchId!)
  return {
    ...{ c: mundo.c, conocidos: [mundo.m.venueId] },
    interno: { ...interno, 'InventoryProductionRun.undoneAt': 'cuándo' },
    pedir: { venueId: mundo.m.venueId, runId: primera.runId },
    mensaje: [
      { dice: `Se deshace la producción del ${hora(createdAt)} (${await laDuena()}).`, regla: 'cuál es' },
      {
        dice: 'Se quitan 10 piezas de «Concha»: hoy hay 16 y quedarían 6. De esa producción ya habían salido 4 piezas: se quitan de otros lotes.',
        guarda: [
          { tabla: 'RawMaterial', es: { id: concha.id }, de: { currentStock: 16 }, a: { currentStock: 6 } },
          ...sale(concha.id, uno, 16, 6, 0, -24).slice(1),
          sale(concha.id, dos, 10, 4, 6, -16)[1],
          { tabla: 'StockBatch', es: { id: dos }, de: { remainingQuantity: 10 }, a: { remainingQuantity: 6 } },
        ],
      },
      QUEDA_MARCADA(primera.runId),
    ],
    datos: {
      ...{ venueId: mundo.m.venueId, runId: primera.runId },
      items: [{ rawMaterialId: concha.id, name: 'Concha', unit: 'PIECE', quantity: '10', stockNow: 16 }],
    },
    contesta: {
      ...{ ok: true, venueId: mundo.m.venueId, runId: primera.runId, alreadyUndone: false, undoneAt: expect.any(String) },
      items: [{ rawMaterialId: concha.id, name: 'Concha', unit: 'PIECE', quantity: '10', newStock: '6' }],
      message:
        'Listo: la producción quedó deshecha. Se quitaron 10 piezas de «Concha»: quedan 6. De esa producción ya habían salido 4 piezas: se quitaron de otros lotes.',
    },
    alRepetir: { alreadyUndone: true, message: 'Esa producción ya estaba deshecha; no se quitó nada otra vez.' },
  }
})

describe('entre la vista previa y el «sí»', () => {
  const cuantas = () => prisma.inventoryProductionRun.count({ where: { venueId: mundo.m.venueId } })

  it('🔴 le cambiaron el costo o la caducidad: se detiene y no registra', async () => {
    const concha = await horneada('Concha', 0, 4, { perishable: true, shelfLifeDays: 2 })
    for (const data of [{ costPerUnit: 5 }, { shelfLifeDays: 3 }])
      await comprobarQueSeDetiene(mundo.c, 'register_production', {
        pedir: { venueId: mundo.m.venueId, items: [{ rawMaterialId: concha.id, quantity: 40 }] },
        entretanto: () => prisma.rawMaterial.update({ where: { id: concha.id }, data }),
      })
    expect(await cuantas()).toBe(0)
  })

  it('🔴 cambia el costo justo mientras se guarda: no registra a otro costo', async () => {
    const concha = await horneada('Concha', 0, 4)
    const vista = await mundo.c.call('register_production', {
      venueId: mundo.m.venueId,
      items: [{ rawMaterialId: concha.id, quantity: 40 }],
    })
    const contesto = await confirmarMientras(mundo.c, 'register_production', vista, tx =>
      tx.rawMaterial.update({ where: { id: concha.id }, data: { costPerUnit: 9 } }),
    )
    expect(contesto).toMatchObject({ ok: false, stale: true })
    expect(await cuantas()).toBe(0)
  })

  it('🔴 lo que no se puede registrar o deshacer se dice antes de pedir el «sí»', async () => {
    const oro = await horneada('Pastel', 0, 900_000)
    const mucho = await mundo.c.call('register_production', { venueId: mundo.m.venueId, items: [{ rawMaterialId: oro.id, quantity: 2 }] })
    expect(mucho).toMatchObject({ ok: false, code: 'PRODUCTION_COST_TOO_HIGH' })
    const concha = await horneada('Concha', 0, 4)
    const { runId, items } = await producir(concha.id, 40)
    await prisma.stockBatch.update({ where: { id: items[0].batchId! }, data: { status: 'QUARANTINED' } })
    expect(await mundo.c.call('undo_production', { venueId: mundo.m.venueId, runId })).toMatchObject({
      ok: false,
      code: 'PRODUCTION_BATCH_QUARANTINED',
    })
  })

  it('🔴 caducó una parte antes del «sí»: ya no quitaría lo mismo y se detiene', async () => {
    const concha = await horneada('Concha', 0, 4, { perishable: true, shelfLifeDays: 2 })
    const { runId, items } = await producir(concha.id, 40)
    await comprobarQueSeDetiene(mundo.c, 'undo_production', {
      pedir: { venueId: mundo.m.venueId, runId },
      entretanto: async () => {
        await prisma.stockBatch.update({ where: { id: items[0].batchId! }, data: { expirationDate: new Date(Date.now() - DIA) } })
        await markExpiredBatches(mundo.m.venueId)
      },
    })
  })
})
