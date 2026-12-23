/**
 * Plano de mesas y fichas de barra (isTabSlot): el editor no las lista, la huella no las cuenta, publicar sin ellas no las
 * archiva, y un número del plano que es de una ficha hace que la ficha ceda (o 400 si tiene una cuenta abierta).
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockCeder = jest.fn()
jest.mock('@/services/tpv/fichas.service', () => ({
  ...jest.requireActual('@/services/tpv/fichas.service'),
  cederNumeroDeFicha: (...a: unknown[]) => mockCeder(...a),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: () => ({ broadcastToVenue: jest.fn() }) },
}))

import { getFloorPlan } from '@/services/dashboard/floorPlan/floorPlan.read'
import { publishFloorPlan } from '@/services/dashboard/floorPlan/floorPlan.service'
import { computeFloorPlanFingerprint } from '@/services/dashboard/floorPlan/floorPlanFingerprint'
import { BadRequestError } from '@/errors/AppError'

const V = 'v1'
const mesa = {
  id: 't1',
  number: '1',
  capacity: 4,
  shape: 'SQUARE',
  rotation: 0,
  positionX: 0.5,
  positionY: 0.5,
  width: null,
  height: null,
  areaId: null,
  currentOrderId: null,
  currentOrder: null,
  isTabSlot: false,
}
const fichaViva = { ...mesa, id: 'f1', number: 'Barra 1', positionX: null, positionY: null, isTabSlot: true, currentOrderId: 'o1' }
const vacio = { areas: [], tables: [], elements: [] }

// El mock común no trae estos modelos: se agregan aquí (mismo objeto que usa el servicio).
const db = prismaMock as any
db.floorElement ??= { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn(), createMany: jest.fn() }
db.floorPlanPublication ??= { findUnique: jest.fn(), create: jest.fn() }

beforeEach(() => {
  jest.clearAllMocks()
  mockCeder.mockReset()
  prismaMock.area.findMany.mockResolvedValue([])
  db.floorElement.findMany.mockResolvedValue([])
  prismaMock.order.groupBy.mockResolvedValue([] as any)
  prismaMock.$queryRaw.mockResolvedValue([])
  db.floorPlanPublication.findUnique.mockResolvedValue(null)
  db.floorPlanPublication.create.mockResolvedValue({ id: 'pub-1' } as any)
  // La base respeta el filtro de fichas: si la consulta pide `isTabSlot: false`, las fichas no salen.
  prismaMock.table.findMany.mockImplementation((async (args: any) => {
    if (args.where.active === false) return []
    const filas = [mesa, fichaViva]
    return args.where.isTabSlot === false ? filas.filter(f => !f.isTabSlot) : filas
  }) as any)
})

it('el editor no lista fichas y la huella es la del plano sin ellas', async () => {
  const plan = await getFloorPlan(V)
  expect(plan.tables.map(t => t.number)).toEqual(['1'])
  const sinFichas = computeFloorPlanFingerprint({ ...vacio, tables: [{ ...mesa, shape: 'SQUARE' as const }] })
  expect(plan.fingerprint).toBe(sinFichas)
})

it('el candado del plano deja fuera las fichas ANTES de su límite', async () => {
  const base = (await getFloorPlan(V)).fingerprint
  prismaMock.table.create.mockResolvedValue({} as any)
  await publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [{ ...planDe(mesa) }] } as any)
  const sql = prismaMock.$queryRaw.mock.calls.map((c: any) =>
    Array.isArray(c[0]) ? c[0].join('?') : String(c[0]?.strings?.join('?') ?? ''),
  )
  expect(sql.find((s: string) => s.includes('FROM "Table"') && s.includes('LIMIT'))).toMatch(
    /active = true AND "isTabSlot" = false ORDER BY id LIMIT/,
  )
})

it('publicar un plano sin la ficha con cuenta viva no la archiva ni da TABLES_WITH_OPEN_ORDERS', async () => {
  const base = (await getFloorPlan(V)).fingerprint
  const out = await publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [planDe(mesa)] } as any)
  expect(out).toBeDefined()
  expect(prismaMock.table.updateMany).not.toHaveBeenCalled()
})

it('crear «Barra 1» desde el plano: la ficha cede su número antes de crear la mesa (y se le pasan los números del plano)', async () => {
  const base = (await getFloorPlan(V)).fingerprint
  prismaMock.table.findMany.mockImplementation((async (args: any) => {
    if (args.where.active === false) return []
    if (args.where.isTabSlot === true) return args.where.number.in.includes('Barra 1') ? [{ number: 'Barra 1' }] : []
    return [mesa]
  }) as any)
  prismaMock.table.create.mockResolvedValue({} as any)
  const nueva = {
    clientId: 'n1',
    number: 'Barra 1',
    capacity: 2,
    shape: 'SQUARE',
    rotation: 0,
    positionX: 0.1,
    positionY: 0.1,
    areaRef: null,
  }
  await publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [planDe(mesa), nueva] } as any)
  expect(mockCeder).toHaveBeenCalledWith(expect.anything(), V, 'Barra 1', new Set(['1', 'Barra 1']))
  expect(mockCeder.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.table.create.mock.invocationCallOrder[0])
  expect(prismaMock.table.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ number: 'Barra 1' }) }))
})

it('si la ficha con ese número tiene una cuenta abierta: 400 y no se crea nada', async () => {
  const base = (await getFloorPlan(V)).fingerprint
  prismaMock.table.findMany.mockImplementation((async (args: any) => {
    if (args.where.active === false) return []
    if (args.where.isTabSlot === true) return [{ number: 'Barra 1' }]
    return [mesa]
  }) as any)
  mockCeder.mockRejectedValue(new BadRequestError('Ese nombre lo usa una cuenta abierta de barra', 'TAB_SLOT_NUMBER_IN_USE'))
  const nueva = {
    clientId: 'n1',
    number: 'Barra 1',
    capacity: 2,
    shape: 'SQUARE',
    rotation: 0,
    positionX: 0.1,
    positionY: 0.1,
    areaRef: null,
  }
  await expect(
    publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [planDe(mesa), nueva] } as any),
  ).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NUMBER_IN_USE' })
  expect(prismaMock.table.create).not.toHaveBeenCalled()
})

describe('orden de candados con un «Barra N» en el plano (candado de fichas → filas, como la TPV)', () => {
  const sqlDe = (c: any[]) => (Array.isArray(c[0]) ? c[0].join('?') : String(c[0]?.strings?.join('?') ?? ''))
  const esCandadoDeFichas = (s: string) => s.includes('pg_advisory_xact_lock(') && s.includes('::int, hashtext(')
  const esFilasDelPlano = (s: string) => s.includes('FROM "Table"') && s.includes('FOR NO KEY UPDATE')
  const nueva = {
    clientId: 'n1',
    number: 'Barra 1',
    capacity: 2,
    shape: 'SQUARE',
    rotation: 0,
    positionX: 0.1,
    positionY: 0.1,
    areaRef: null,
  }

  it('toma el candado de fichas ANTES de bloquear las filas del plano', async () => {
    const base = (await getFloorPlan(V)).fingerprint
    prismaMock.table.create.mockResolvedValue({} as any)
    await publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [planDe(mesa), nueva] } as any)
    const sql = prismaMock.$queryRaw.mock.calls.map(sqlDe)
    const candado = sql.findIndex(esCandadoDeFichas)
    expect(candado).toBeGreaterThanOrEqual(0)
    expect(candado).toBeLessThan(sql.findIndex(esFilasDelPlano))
  })

  it('un plano sin «Barra …» no toca el candado de fichas', async () => {
    const base = (await getFloorPlan(V)).fingerprint
    await publishFloorPlan(V, { saveId: 's', baseFingerprint: base, ...vacio, tables: [planDe(mesa)] } as any)
    expect(prismaMock.$queryRaw.mock.calls.map(sqlDe).some(esCandadoDeFichas)).toBe(false)
  })
})

function planDe(t: typeof mesa) {
  return {
    id: t.id,
    number: t.number,
    capacity: t.capacity,
    shape: t.shape,
    rotation: t.rotation,
    positionX: t.positionX,
    positionY: t.positionY,
    areaRef: null,
  }
}
