/**
 * hz:ddfcd1d0:D4 (dirección B), regla 2 del spec: «Registrar producción» es una corrida con su clave escrita en la MISMA transacción
 * que los lotes. La misma clave con el mismo contenido devuelve lo guardado y no escribe nada; con otro contenido, 409. Sólo
 * insumos del negocio, activos y marcados «Lo hacemos aquí».
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { crearLoteEnTx, deductStockFIFOInTx } from '@/services/dashboard/fifoBatch.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  deshacerProduccion,
  huellaDeProduccion,
  listarInsumosHechosAqui,
  listarProducciones,
  registrarProduccion,
} from '@/services/inventory/produccion.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ crearLoteEnTx: jest.fn(), deductStockFIFOInTx: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const tx = {
  inventoryProductionRun: { create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  $queryRaw: jest.fn(),
  rawMaterial: { update: jest.fn() },
  rawMaterialMovement: { create: jest.fn(), aggregate: jest.fn() },
  stockBatch: { findUnique: jest.fn() },
  staff: { findMany: jest.fn() },
}

jest.mock('@/utils/serializableRetry', () => ({
  withDeadlockRetry: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  withSerializableRetry: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    inventoryProductionRun: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    rawMaterial: { count: jest.fn(), findMany: jest.fn() },
    staff: { findMany: jest.fn() },
  },
}))

const D = (v: string | number) => new Prisma.Decimal(v)
const VENUE = 'cvenue000000000000000000a'
const CONCHA = 'craw0000000000000000000cc'
const CUERNO = 'craw0000000000000000000aa' // id menor: se bloquea y se procesa primero

function fila(id: string, cambios: Record<string, unknown> = {}) {
  return {
    id,
    name: id === CONCHA ? 'Concha horneada' : 'Cuerno horneado',
    unit: 'PIECE',
    active: true,
    deletedAt: null,
    producedInHouse: true,
    costPerUnit: D(0),
    perishable: false,
    shelfLifeDays: null,
    ...cambios,
  }
}

const findUnique = prisma.inventoryProductionRun.findUnique as jest.Mock

async function rechazo(p: Promise<unknown>) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  )
  expect(e).toBeInstanceOf(AppError)
  // `details` llega como `unknown`; aquí se lee lo que el SERVIDOR devolvió.
  return e as AppError & { details: any }
}

describe('registrarProduccion (hz:ddfcd1d0:D4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findUnique.mockResolvedValue(null)
    tx.inventoryProductionRun.create.mockResolvedValue({ id: 'crun00000000000000000000a' })
    tx.inventoryProductionRun.update.mockResolvedValue({})
    tx.$queryRaw.mockResolvedValue([fila(CUERNO), fila(CONCHA)])
    ;(crearLoteEnTx as jest.Mock).mockImplementation(async (_v, id) => ({ id: `lote-${id}`, costPerUnit: D(0), batchNumber: 'B1' }))
    let saldo = 0
    tx.rawMaterial.update.mockImplementation(async ({ where, data }: any) => {
      saldo = data.currentStock.increment
      return { id: where.id, currentStock: D(saldo + 2) }
    })
    tx.rawMaterialMovement.create.mockResolvedValue({})
  })

  it('suma cada insumo una vez, en orden de id, y guarda el resultado en la corrida', async () => {
    const r = await registrarProduccion(VENUE, 'cstaff00000000000000000a', {
      idempotencyKey: 'k-produccion-1',
      items: [
        { rawMaterialId: CONCHA, quantity: 40 },
        { rawMaterialId: CUERNO, quantity: 12 },
      ],
    })

    expect(r.replayed).toBe(false)
    expect(r.runId).toBe('crun00000000000000000000a')
    expect(tx.inventoryProductionRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ venueId: VENUE, idempotencyKey: 'k-produccion-1', createdById: 'cstaff00000000000000000a' }),
      }),
    )
    // Lotes al costo del insumo y en orden de id (el cuerno primero)
    const lotes = (crearLoteEnTx as jest.Mock).mock.calls
    expect(lotes.map(c => c[1])).toEqual([CUERNO, CONCHA])
    expect(lotes[1][2]).toEqual(expect.objectContaining({ quantity: 40, unit: 'PIECE', costPerUnit: 0 }))
    // La corrida queda como la última producción del insumo (dirección A, 7-dic): el siguiente registro la compara.
    expect(tx.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: CONCHA },
        data: { currentStock: { increment: 40 }, lastProductionRunId: 'crun00000000000000000000a' },
      }),
    )
    const mov = tx.rawMaterialMovement.create.mock.calls[1][0].data
    expect(mov).toEqual(
      expect.objectContaining({
        rawMaterialId: CONCHA,
        venueId: VENUE,
        type: 'ADJUSTMENT',
        reason: 'Producción',
        reference: 'produccion:crun00000000000000000000a',
        batchId: `lote-${CONCHA}`,
        createdBy: 'cstaff00000000000000000a',
      }),
    )
    expect(tx.inventoryProductionRun.update).toHaveBeenCalledWith({
      where: { id: 'crun00000000000000000000a' },
      data: { result: expect.objectContaining({ items: expect.any(Array) }) },
    })
    expect(r.items.map(i => i.rawMaterialId)).toEqual([CUERNO, CONCHA])
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'INVENTORY_PRODUCTION_REGISTERED', venueId: VENUE }))
  })

  it('por el MCP: la bitácora lleva su procedencia (qué app lo pidió)', async () => {
    await registrarProduccion(
      VENUE,
      'cstaff00000000000000000a',
      { idempotencyKey: 'k-produccion-mcp', items: [{ rawMaterialId: CONCHA, quantity: 40 }] },
      'MCP',
      { source: 'customer-mcp', mcpClientId: 'cli-1' },
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ source: 'customer-mcp', mcpClientId: 'cli-1', origen: 'MCP' }) }),
    )
  })

  it('misma clave y mismo contenido ya guardada: devuelve lo guardado sin escribir nada', async () => {
    const items = [{ rawMaterialId: CONCHA, quantity: 40 }]
    findUnique.mockResolvedValue({
      id: 'crun-viejo',
      requestHash: huellaDeProduccion(items),
      result: {
        runId: 'crun-viejo',
        items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40', newStock: '40' }],
      },
    })
    const r = await registrarProduccion(VENUE, 'cstaff00000000000000000a', { idempotencyKey: 'k1-repetida', items })
    expect(r).toEqual(expect.objectContaining({ runId: 'crun-viejo', replayed: true }))
    expect(tx.inventoryProductionRun.create).not.toHaveBeenCalled()
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('misma clave con otro contenido: 409 PRODUCTION_KEY_REUSED', async () => {
    findUnique.mockResolvedValue({ id: 'crun-viejo', requestHash: 'otra', result: {} })
    const e = await rechazo(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k1-repetida',
        items: [{ rawMaterialId: CONCHA, quantity: 41 }],
      }),
    )
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('PRODUCTION_KEY_REUSED')
  })

  it('dos envíos a la vez: el segundo choca en el índice y devuelve lo que guardó el primero', async () => {
    const items = [{ rawMaterialId: CONCHA, quantity: 40 }]
    tx.inventoryProductionRun.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
    )
    findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'crun-primero',
      requestHash: huellaDeProduccion(items),
      result: { runId: 'crun-primero', items: [] },
    })
    const r = await registrarProduccion(VENUE, 'cstaff00000000000000000a', { idempotencyKey: 'k-a-la-vez', items })
    expect(r).toEqual(expect.objectContaining({ runId: 'crun-primero', replayed: true }))
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('un P2002 que no es de la clave (no hay corrida guardada) se propaga', async () => {
    const err = new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' })
    tx.inventoryProductionRun.create.mockRejectedValue(err)
    await expect(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k-otro-choque',
        items: [{ rawMaterialId: CONCHA, quantity: 1 }],
      }),
    ).rejects.toBe(err)
  })

  it('un insumo sin «Lo hacemos aquí»: 409 y no se escribe ningún lote', async () => {
    tx.$queryRaw.mockResolvedValue([fila(CONCHA, { producedInHouse: false })])
    const e = await rechazo(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k-no-marcado',
        items: [{ rawMaterialId: CONCHA, quantity: 40 }],
      }),
    )
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('NOT_PRODUCED_IN_HOUSE')
    expect(e.message).toMatch(/Lo hacemos aquí/)
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })

  it.each([
    ['inactivo', { active: false }],
    ['borrado', { deletedAt: new Date() }],
  ])('un insumo %s: 409 RAW_MATERIAL_INACTIVE', async (_n, cambios) => {
    tx.$queryRaw.mockResolvedValue([fila(CONCHA, cambios)])
    const e = await rechazo(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k-inactivo',
        items: [{ rawMaterialId: CONCHA, quantity: 1 }],
      }),
    )
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('RAW_MATERIAL_INACTIVE')
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })

  it('un insumo de otro negocio o que no existe: 404', async () => {
    tx.$queryRaw.mockResolvedValue([fila(CONCHA)])
    const e = await rechazo(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k-ajeno',
        items: [
          { rawMaterialId: CONCHA, quantity: 1 },
          { rawMaterialId: CUERNO, quantity: 1 },
        ],
      }),
    )
    expect(e.statusCode).toBe(404)
    // Con código: el panel sólo da por «no se aplicó» un rechazo identificado (Codex código r1 #4).
    expect(e.code).toBe('RAW_MATERIAL_NOT_FOUND')
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })

  it('un renglón que valdría un millón o más: 400 (ceros de más)', async () => {
    tx.$queryRaw.mockResolvedValue([fila(CONCHA, { costPerUnit: D(100) })])
    const e = await rechazo(
      registrarProduccion(VENUE, 'cstaff00000000000000000a', {
        idempotencyKey: 'k-ceros',
        items: [{ rawMaterialId: CONCHA, quantity: 10000 }],
      }),
    )
    expect(e.statusCode).toBe(400)
    expect(e.code).toBe('PRODUCTION_COST_TOO_HIGH')
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })

  describe('dirección A (7-dic): la última producción que vio el panel', () => {
    const VISTA = 'crunvista000000000000000a'
    const NUEVA = 'crunnueva000000000000000a'

    const OTRA = 'crunotra0000000000000000a'
    const corridaDe = (id: string, cantidad: string, anterior: string | null, quien: string, hora: string) => ({
      id,
      createdAt: new Date(hora),
      createdById: quien,
      undoneAt: null,
      undoneById: null,
      result: {
        runId: id,
        items: [
          { rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: cantidad, newStock: '0', previousRunId: anterior },
        ],
      },
    })

    beforeEach(() => {
      // La cadena: NUEVA (60, de Luis) ← OTRA (40, de Ana) ← VISTA.
      const cadena = new Map([
        [NUEVA, corridaDe(NUEVA, '60', OTRA, 'cstaff00000000000000000c', '2026-12-07T16:35:00Z')],
        [OTRA, corridaDe(OTRA, '40', VISTA, 'cstaff00000000000000000b', '2026-12-07T16:32:00Z')],
      ])
      tx.inventoryProductionRun.findMany.mockImplementation(async ({ where }: any) =>
        where.id.in.map((id: string) => cadena.get(id)).filter(Boolean),
      )
      tx.staff.findMany.mockResolvedValue([
        { id: 'cstaff00000000000000000b', firstName: 'Ana', lastName: 'López' },
        { id: 'cstaff00000000000000000c', firstName: 'Luis', lastName: 'Pérez' },
      ])
    })

    it('hay una más nueva que el panel no vio: 409 PRODUCTION_NEWER_EXISTS con lo que encontró, y no escribe nada', async () => {
      tx.$queryRaw.mockResolvedValue([fila(CUERNO), fila(CONCHA, { lastProductionRunId: NUEVA })])
      const e = await rechazo(
        registrarProduccion(VENUE, 'cstaff00000000000000000a', {
          idempotencyKey: 'k-otra-tanda',
          items: [
            { rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: VISTA },
            { rawMaterialId: CUERNO, quantity: 12, lastSeenProductionRunId: null },
          ],
        }),
      )
      expect(e.statusCode).toBe(409)
      expect(e.code).toBe('PRODUCTION_NEWER_EXISTS')
      // Enseña TODAS las que no vio, de la más nueva a la más vieja (la suya de 40 no queda escondida tras las 60 de Luis).
      expect(e.details).toEqual({
        found: [
          {
            rawMaterialId: CONCHA,
            name: 'Concha horneada',
            unit: 'PIECE',
            lastProductionRunId: NUEVA,
            unseen: [
              { runId: NUEVA, quantity: '60', createdAt: '2026-12-07T16:35:00.000Z', createdByName: 'Luis Pérez', undoneAt: null },
              { runId: OTRA, quantity: '40', createdAt: '2026-12-07T16:32:00.000Z', createdByName: 'Ana López', undoneAt: null },
            ],
            moreUnseen: false,
          },
        ],
      })
      // Sólo lee corridas de esta sucursal.
      expect(tx.inventoryProductionRun.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: [NUEVA] }, venueId: VENUE } }),
      )
      expect(crearLoteEnTx).not.toHaveBeenCalled()
      expect(tx.rawMaterial.update).not.toHaveBeenCalled()
      expect(tx.rawMaterialMovement.create).not.toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    })

    it('el panel no había visto ninguna y ya hay una: también pregunta', async () => {
      tx.inventoryProductionRun.findMany.mockImplementation(async ({ where }: any) =>
        where.id.in.includes(NUEVA) ? [corridaDe(NUEVA, '60', null, 'cstaff00000000000000000c', '2026-12-07T16:35:00Z')] : [],
      )
      tx.$queryRaw.mockResolvedValue([fila(CONCHA, { lastProductionRunId: NUEVA })])
      const e = await rechazo(
        registrarProduccion(VENUE, undefined, {
          idempotencyKey: 'k-primera-vista',
          items: [{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: null }],
        }),
      )
      expect(e.code).toBe('PRODUCTION_NEWER_EXISTS')
      expect(e.details.found[0]).toEqual(
        expect.objectContaining({ unseen: [expect.objectContaining({ runId: NUEVA })], moreUnseen: false }),
      )
    })

    it('más de 10 sin ver: enseña 10 y avisa que hay más', async () => {
      tx.inventoryProductionRun.findMany.mockImplementation(async ({ where }: any) =>
        where.id.in.map((id: string) => corridaDe(id, '1', `${id}x`, 'cstaff00000000000000000b', '2026-12-07T16:35:00Z')),
      )
      tx.$queryRaw.mockResolvedValue([fila(CONCHA, { lastProductionRunId: 'crun-cabeza' })])
      const e = await rechazo(
        registrarProduccion(VENUE, undefined, {
          idempotencyKey: 'k-muchas',
          items: [{ rawMaterialId: CONCHA, quantity: 1, lastSeenProductionRunId: VISTA }],
        }),
      )
      expect(e.details.found[0].unseen).toHaveLength(10)
      expect(e.details.found[0].moreUnseen).toBe(true)
    })

    it('una hoja de 100 insumos sobre las mismas tandas: una lectura por nivel, no una por insumo (Codex código r3 #3)', async () => {
      // Las mismas dos corridas traen los cien insumos: NUEVA ← OTRA ← VISTA.
      const ids = Array.from({ length: 100 }, (_, n) => `craw${String(n).padStart(21, '0')}`)
      const corridaDeTodos = (id: string, anterior: string, quien: string, cuando: string) => ({
        id,
        createdAt: new Date(cuando),
        createdById: quien,
        undoneAt: null,
        undoneById: null,
        result: { runId: id, items: ids.map(r => ({ rawMaterialId: r, name: r, unit: 'PIECE', quantity: '1', previousRunId: anterior })) },
      })
      const cadena = new Map([
        [NUEVA, corridaDeTodos(NUEVA, OTRA, 'cstaff00000000000000000c', '2026-12-07T16:35:00Z')],
        [OTRA, corridaDeTodos(OTRA, VISTA, 'cstaff00000000000000000b', '2026-12-07T16:32:00Z')],
      ])
      tx.inventoryProductionRun.findMany.mockImplementation(async ({ where }: any) =>
        where.id.in.map((id: string) => cadena.get(id)).filter(Boolean),
      )
      tx.$queryRaw.mockResolvedValue(ids.map(id => fila(id, { lastProductionRunId: NUEVA })))
      const e = await rechazo(
        registrarProduccion(VENUE, undefined, {
          idempotencyKey: 'k-hoja-grande',
          items: ids.map(id => ({ rawMaterialId: id, quantity: 1, lastSeenProductionRunId: VISTA })),
        }),
      )
      expect(e.details.found).toHaveLength(100)
      expect(e.details.found.every((f: any) => f.unseen.length === 2)).toBe(true)
      expect(tx.inventoryProductionRun.findMany).toHaveBeenCalledTimes(2)
      expect(tx.staff.findMany).toHaveBeenCalledTimes(1)
    })

    it('lo que vio el panel es la última: suma y la corrida nueva queda como la última, con su lote en el resultado', async () => {
      tx.$queryRaw.mockResolvedValue([fila(CONCHA, { lastProductionRunId: VISTA })])
      const r = await registrarProduccion(VENUE, undefined, {
        idempotencyKey: 'k-vista',
        items: [{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: VISTA }],
      })
      expect(r.replayed).toBe(false)
      expect(tx.rawMaterial.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { currentStock: { increment: 40 }, lastProductionRunId: 'crun00000000000000000000a' } }),
      )
      // El lote de la corrida va en el resultado: «Deshacer» saca primero de ahí y con su costo.
      expect(r.items[0]).toEqual(expect.objectContaining({ batchId: `lote-${CONCHA}`, previousRunId: VISTA }))
    })

    it('la revisión de la clave va ANTES: el reintento del mismo toque devuelve lo guardado aunque ya haya otra más nueva', async () => {
      const items = [{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: VISTA }]
      findUnique.mockResolvedValue({ requestHash: huellaDeProduccion(items), result: { runId: 'crun-mio', items: [] } })
      tx.$queryRaw.mockResolvedValue([fila(CONCHA, { lastProductionRunId: 'crun-mio' })])
      const r = await registrarProduccion(VENUE, undefined, { idempotencyKey: 'k-mismo-toque', items })
      expect(r).toEqual(expect.objectContaining({ runId: 'crun-mio', replayed: true, undoneAt: null }))
      expect(tx.inventoryProductionRun.create).not.toHaveBeenCalled()
    })

    it('el reintento de una que ya deshicieron lo dice (no la da por vigente)', async () => {
      const items = [{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: VISTA }]
      findUnique.mockResolvedValue({
        requestHash: huellaDeProduccion(items),
        result: { runId: 'crun-mio', items: [] },
        undoneAt: new Date('2026-12-07T16:40:00Z'),
        undoneById: 'cstaff00000000000000000b',
      })
      ;(prisma.staff.findMany as jest.Mock).mockResolvedValue([{ id: 'cstaff00000000000000000b', firstName: 'Ana', lastName: 'López' }])
      const r = await registrarProduccion(VENUE, undefined, { idempotencyKey: 'k-deshecha', items })
      expect(r).toEqual(expect.objectContaining({ replayed: true, undoneAt: '2026-12-07T16:40:00.000Z', undoneByName: 'Ana López' }))
    })

    it('la huella no cambia con lo visto: «Sí, registrar otra» reusa la clave del toque', () => {
      expect(huellaDeProduccion([{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: VISTA }])).toBe(
        huellaDeProduccion([{ rawMaterialId: CONCHA, quantity: 40, lastSeenProductionRunId: NUEVA }]),
      )
    })
  })
})

describe('huellaDeProduccion', () => {
  it('no depende del orden ni de cómo se escribe la cantidad', () => {
    const a = huellaDeProduccion([
      { rawMaterialId: CONCHA, quantity: 40 },
      { rawMaterialId: CUERNO, quantity: 12.5 },
    ])
    const b = huellaDeProduccion([
      { rawMaterialId: CUERNO, quantity: 12.5 },
      { rawMaterialId: CONCHA, quantity: 40.0 },
    ])
    expect(a).toBe(b)
  })

  it('otra cantidad u otro insumo da otra huella', () => {
    const base = huellaDeProduccion([{ rawMaterialId: CONCHA, quantity: 40 }])
    expect(huellaDeProduccion([{ rawMaterialId: CONCHA, quantity: 41 }])).not.toBe(base)
    expect(huellaDeProduccion([{ rawMaterialId: CUERNO, quantity: 40 }])).not.toBe(base)
  })
})

describe('listarInsumosHechosAqui (Codex r4 #9: con tope, búsqueda en el servidor y el total real)', () => {
  const count = prisma.rawMaterial.count as jest.Mock
  const findMany = prisma.rawMaterial.findMany as jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    count.mockResolvedValue(130)
    findMany.mockResolvedValue([{ id: CONCHA, name: 'Concha horneada', sku: 'CONCHA-H', unit: 'PIECE', currentStock: D(-2) }])
  })

  it('sólo los «Lo hacemos aquí» activos del negocio, por nombre y con el total', async () => {
    const r = await listarInsumosHechosAqui(VENUE, { search: 'conc' })
    const where = { venueId: VENUE, producedInHouse: true, active: true, deletedAt: null, name: { contains: 'conc', mode: 'insensitive' } }
    expect(count).toHaveBeenCalledWith({ where })
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 50, skip: 0 }))
    expect(r).toEqual({
      // El SKU distingue dos insumos con el mismo nombre (Codex código r1 #9).
      items: [{ id: CONCHA, name: 'Concha horneada', sku: 'CONCHA-H', unit: 'PIECE', currentStock: '-2', lastProduction: null }],
      total: 130,
      hasMore: true,
      nextOffset: 1,
    })
  })

  it('un límite pedido de más se recorta a 100', async () => {
    await listarInsumosHechosAqui(VENUE, { limit: 5000, offset: 100 })
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100, skip: 100 }))
  })

  it('la última página no dice que hay más', async () => {
    count.mockResolvedValue(1)
    const r = await listarInsumosHechosAqui(VENUE, {})
    expect(r).toMatchObject({ total: 1, hasMore: false, nextOffset: null })
  })

  it('cada insumo enseña su última producción (cantidad, hora, quién y si se deshizo)', async () => {
    findMany.mockResolvedValue([
      { id: CONCHA, name: 'Concha horneada', sku: 'CONCHA-H', unit: 'PIECE', currentStock: D(60), lastProductionRunId: 'crun-u' },
    ])
    ;(prisma.inventoryProductionRun.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'crun-u',
        createdAt: new Date('2026-12-07T16:32:00Z'),
        createdById: 'cstaff00000000000000000a',
        undoneAt: null,
        undoneById: null,
        result: { runId: 'crun-u', items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40' }] },
      },
    ])
    ;(prisma.staff.findMany as jest.Mock).mockResolvedValue([{ id: 'cstaff00000000000000000a', firstName: 'Ana', lastName: 'López' }])
    const r = await listarInsumosHechosAqui(VENUE, {})
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ lastProductionRunId: true }) }))
    expect(r.items[0].lastProduction).toEqual({
      runId: 'crun-u',
      quantity: '40',
      createdAt: '2026-12-07T16:32:00.000Z',
      createdByName: 'Ana López',
      undoneAt: null,
    })
  })
})

describe('deshacerProduccion (founder, 7-dic)', () => {
  const RUN = 'crun00000000000000000000a'
  const corrida = (cambios: Record<string, unknown> = {}) => ({
    id: RUN,
    undoneAt: null,
    undoneById: null,
    createdAt: new Date('2026-12-07T16:32:00Z'),
    result: {
      runId: RUN,
      items: [
        { rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40', newStock: '60', batchId: 'lote-c' },
        { rawMaterialId: CUERNO, name: 'Cuerno horneado', unit: 'PIECE', quantity: '12', newStock: '12', batchId: 'lote-a' },
      ],
    },
    ...cambios,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([corrida()]).mockResolvedValueOnce([fila(CUERNO), fila(CONCHA)])
    tx.stockBatch.findUnique.mockImplementation(async ({ where }: any) => ({
      costPerUnit: where.id === 'lote-c' ? D('0.5') : D(0),
      status: 'ACTIVE',
      remainingQuantity: D(where.id === 'lote-c' ? 20 : 12),
    }))
    // Lo que la caducidad o una retención sacaron de cada lote (sus movimientos llevan el lote como referencia): nada.
    tx.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { quantity: null } })
    ;(deductStockFIFOInTx as jest.Mock).mockImplementation(async (_tx, _v, id, cantidad) => [
      { newStock: D(id === CONCHA ? 20 : 0).sub(cantidad) },
    ])
    tx.inventoryProductionRun.update.mockResolvedValue({})
  })

  it('saca cada insumo de sus lotes (el de la corrida primero), deja ir a negativo, al costo con que entró, y marca la corrida', async () => {
    const r = await deshacerProduccion(VENUE, 'cstaff00000000000000000a', RUN)

    expect(r.alreadyUndone).toBe(false)
    const llamadas = (deductStockFIFOInTx as jest.Mock).mock.calls
    // En orden de id, como al registrar: el cuerno primero.
    expect(llamadas.map(c => c[2])).toEqual([CUERNO, CONCHA])
    const [, venue, insumo, cantidad, tipo, meta] = llamadas[1]
    expect([venue, insumo, new Prisma.Decimal(cantidad).toString(), tipo]).toEqual([VENUE, CONCHA, '40', 'ADJUSTMENT'])
    expect(meta).toEqual(
      expect.objectContaining({
        reason: 'Producción deshecha',
        reference: `deshacer-produccion:${RUN}`,
        createdBy: 'cstaff00000000000000000a',
        faltanteEnNegativo: true,
        primeroElLote: 'lote-c',
      }),
    )
    expect(new Prisma.Decimal(meta.costoDelFaltantePorUnidad).toString()).toBe('0.5')
    expect(tx.inventoryProductionRun.update).toHaveBeenCalledWith({
      where: { id: RUN },
      data: {
        undoneAt: expect.any(Date),
        undoneById: 'cstaff00000000000000000a',
        // El comprobante se guarda con la corrida: un reintento lo devuelve igual (Codex código r3 #6).
        result: expect.objectContaining({ deshecha: r.items }),
      },
    })
    expect(r.items.find(i => i.rawMaterialId === CONCHA)).toEqual(expect.objectContaining({ quantity: '40', newStock: '-20' }))
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'INVENTORY_PRODUCTION_UNDONE', entity: 'InventoryProductionRun', entityId: RUN, venueId: VENUE }),
    )
  })

  it('una corrida ya deshecha: devuelve «ya estaba deshecha» y no escribe nada (doble toque, dos pestañas, reintento)', async () => {
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([corrida({ undoneAt: new Date('2026-12-07T16:40:00Z'), undoneById: 'cstaff00000000000000000b' })])
    const r = await deshacerProduccion(VENUE, 'cstaff00000000000000000a', RUN)
    expect(r).toEqual(expect.objectContaining({ alreadyUndone: true, undoneAt: '2026-12-07T16:40:00.000Z' }))
    expect(deductStockFIFOInTx).not.toHaveBeenCalled()
    expect(tx.inventoryProductionRun.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('una corrida de otra sucursal o que no existe: 404 PRODUCTION_RUN_NOT_FOUND', async () => {
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([])
    const e = await rechazo(deshacerProduccion(VENUE, undefined, RUN))
    expect(e.statusCode).toBe(404)
    expect(e.code).toBe('PRODUCTION_RUN_NOT_FOUND')
    expect(deductStockFIFOInTx).not.toHaveBeenCalled()
  })

  it.each([
    ['inactivo', { active: false }],
    ['borrado', { deletedAt: new Date() }],
  ])('un insumo %s: 409 RAW_MATERIAL_INACTIVE y no deshace nada', async (_n, cambios) => {
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([corrida()]).mockResolvedValueOnce([fila(CUERNO), fila(CONCHA, cambios)])
    const e = await rechazo(deshacerProduccion(VENUE, undefined, RUN))
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('RAW_MATERIAL_INACTIVE')
    expect(deductStockFIFOInTx).not.toHaveBeenCalled()
    expect(tx.inventoryProductionRun.update).not.toHaveBeenCalled()
  })

  const caducaron = (cuantas: number) =>
    tx.rawMaterialMovement.aggregate.mockImplementation(async ({ where }: any) => ({
      _sum: { quantity: where.batchId === 'lote-c' && where.reference === 'lote-c' ? D(-cuantas) : null },
    }))

  it('el lote de la tanda ya caducó: sólo quita lo que se usó antes (lo que quedaba ya salió como caducado)', async () => {
    tx.stockBatch.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'lote-c'
        ? { costPerUnit: D('0.5'), status: 'EXPIRED', remainingQuantity: D(10) }
        : { costPerUnit: D(0), status: 'DEPLETED', remainingQuantity: D(0) },
    )
    caducaron(10)
    const r = await deshacerProduccion(VENUE, undefined, RUN)
    const concha = (deductStockFIFOInTx as jest.Mock).mock.calls.find(c => c[2] === CONCHA)!
    expect(new Prisma.Decimal(concha[3]).toString()).toBe('30')
    expect(r.items.find(i => i.rawMaterialId === CONCHA)).toEqual(expect.objectContaining({ quantity: '40', alreadyExpired: '10' }))
  })

  it('una cancelación regresó piezas al lote ya caducado: cuenta lo que salió por caducidad, no el remanente (Codex código r3 #4)', async () => {
    // Caducaron 10; luego se canceló un pedido de 10 y el lote subió a 20 SIN subir la existencia.
    tx.stockBatch.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'lote-c'
        ? { costPerUnit: D('0.5'), status: 'EXPIRED', remainingQuantity: D(20) }
        : { costPerUnit: D(0), status: 'DEPLETED', remainingQuantity: D(0) },
    )
    caducaron(10)
    const r = await deshacerProduccion(VENUE, undefined, RUN)
    const concha = (deductStockFIFOInTx as jest.Mock).mock.calls.find(c => c[2] === CONCHA)!
    expect(new Prisma.Decimal(concha[3]).toString()).toBe('30')
    expect(r.items.find(i => i.rawMaterialId === CONCHA)).toEqual(expect.objectContaining({ alreadyExpired: '10' }))
  })

  it('una ya deshecha devuelve el comprobante de la primera vez, con lo que ya había caducado (Codex código r3 #6)', async () => {
    const deshecha = [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40', alreadyExpired: '40' }]
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([corrida({ undoneAt: new Date('2026-12-07T16:40:00Z'), result: { ...corrida().result, deshecha } })])
    const r = await deshacerProduccion(VENUE, undefined, RUN)
    expect(r).toEqual(expect.objectContaining({ alreadyUndone: true, items: deshecha }))
  })

  it('el lote de la tanda caducó entero: no quita nada más, pero queda deshecha', async () => {
    tx.stockBatch.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'lote-c'
        ? { costPerUnit: D('0.5'), status: 'EXPIRED', remainingQuantity: D(40) }
        : { costPerUnit: D(0), status: 'DEPLETED', remainingQuantity: D(0) },
    )
    caducaron(40)
    await deshacerProduccion(VENUE, undefined, RUN)
    expect((deductStockFIFOInTx as jest.Mock).mock.calls.map(c => c[2])).toEqual([CUERNO])
    expect(tx.inventoryProductionRun.update).toHaveBeenCalled()
  })

  it('el lote de la tanda está retenido: 409 PRODUCTION_BATCH_QUARANTINED y no deshace nada', async () => {
    tx.stockBatch.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 'lote-c' ? { costPerUnit: D('0.5'), status: 'QUARANTINED', remainingQuantity: D(40) } : null,
    )
    const e = await rechazo(deshacerProduccion(VENUE, undefined, RUN))
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('PRODUCTION_BATCH_QUARANTINED')
    expect(deductStockFIFOInTx).not.toHaveBeenCalled()
    expect(tx.inventoryProductionRun.update).not.toHaveBeenCalled()
  })

  it('desmarcado de «Lo hacemos aquí» después: sí se deshace (es corregir lo que ya pasó)', async () => {
    tx.$queryRaw.mockReset()
    tx.$queryRaw.mockResolvedValueOnce([corrida()]).mockResolvedValueOnce([fila(CUERNO), fila(CONCHA, { producedInHouse: false })])
    const r = await deshacerProduccion(VENUE, undefined, RUN)
    expect(r.alreadyUndone).toBe(false)
    expect(deductStockFIFOInTx).toHaveBeenCalledTimes(2)
  })
})

describe('listarProducciones (historial con «Deshacer»)', () => {
  const findMany = prisma.inventoryProductionRun.findMany as jest.Mock
  const count = prisma.inventoryProductionRun.count as jest.Mock
  const staff = prisma.staff.findMany as jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    count.mockResolvedValue(3)
    findMany.mockResolvedValue([
      {
        id: 'crun-b',
        createdAt: new Date('2026-12-07T16:32:00Z'),
        createdById: 'cstaff00000000000000000a',
        undoneAt: new Date('2026-12-07T16:40:00Z'),
        undoneById: 'cstaff00000000000000000b',
        result: { runId: 'crun-b', items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40' }] },
      },
    ])
    staff.mockResolvedValue([
      { id: 'cstaff00000000000000000a', firstName: 'Luis', lastName: 'Pérez' },
      { id: 'cstaff00000000000000000b', firstName: 'Ana', lastName: 'López' },
    ])
  })

  it('las más nuevas primero, con tope, quién la registró y quién la deshizo', async () => {
    const r = await listarProducciones(VENUE, { limit: 500 })
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50, skip: 0 }),
    )
    expect(r).toEqual({
      items: [
        {
          runId: 'crun-b',
          createdAt: '2026-12-07T16:32:00.000Z',
          createdByName: 'Luis Pérez',
          undoneAt: '2026-12-07T16:40:00.000Z',
          undoneByName: 'Ana López',
          items: [{ rawMaterialId: CONCHA, name: 'Concha horneada', unit: 'PIECE', quantity: '40' }],
        },
      ],
      total: 3,
      hasMore: true,
      nextOffset: 1,
    })
  })
})
