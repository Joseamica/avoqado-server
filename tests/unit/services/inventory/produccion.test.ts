/**
 * hz:ddfcd1d0:D4 (dirección B), regla 2 del spec: «Registrar producción» es una corrida con su clave escrita en la MISMA transacción
 * que los lotes. La misma clave con el mismo contenido devuelve lo guardado y no escribe nada; con otro contenido, 409. Sólo
 * insumos del negocio, activos y marcados «Lo hacemos aquí».
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { huellaDeProduccion, listarInsumosHechosAqui, registrarProduccion } from '@/services/inventory/produccion.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ crearLoteEnTx: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const tx = {
  inventoryProductionRun: { create: jest.fn(), update: jest.fn() },
  $queryRaw: jest.fn(),
  rawMaterial: { update: jest.fn() },
  rawMaterialMovement: { create: jest.fn() },
}

jest.mock('@/utils/serializableRetry', () => ({
  withDeadlockRetry: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { inventoryProductionRun: { findUnique: jest.fn() }, rawMaterial: { count: jest.fn(), findMany: jest.fn() } },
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
  return e as AppError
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
    expect(tx.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: CONCHA }, data: { currentStock: { increment: 40 } } }),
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
      items: [{ id: CONCHA, name: 'Concha horneada', sku: 'CONCHA-H', unit: 'PIECE', currentStock: '-2' }],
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
})
