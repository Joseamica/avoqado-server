/**
 * Codex 3ª auditoría: un retiro que viene de la cola offline de un aparato llega cuando SU caja ya cerró.
 * Rechazarlo perdía dinero real; cargarlo a la caja abierta de hoy lo atribuía mal. Con `sessionId` se acepta sobre ESA caja
 * (cerrada), bajo candado. hz:de3ca3e4:D1 (plan v11 C, C1): entra marcado `posteriorAlCierre` y el corte firmado NO se mueve
 * (ni `overShort` de la caja ni `cashDifference` del turno ligado); deja su bitácora «llegó después» en la misma transacción.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
import { payIn, payOut } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
/** La fila de bitácora escrita en la transacción (`writeLegacyActivityAuditTx` → `activityLog.create`). */
const bitacoraEnLaTx = (action: string) =>
  ((prismaMock as any).activityLog.create as jest.Mock).mock.calls.map(([a]) => a.data).find(d => d.action === action)
beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock as any).$transaction = jest.fn((fn: any) => fn(prismaMock))
  ;(prismaMock as any).staff = { findUnique: jest.fn().mockResolvedValue({ firstName: 'Ana', lastName: 'M' }) }
})

const D = (n: number) => new (require('@prisma/client').Prisma.Decimal)(n)
const storedRetiro = (over: Record<string, unknown> = {}) => ({
  id: 'e-1',
  sessionId: 's-cerrada',
  venueId: VENUE,
  type: 'PAY_OUT',
  amount: 50,
  staffId: 'st',
  staffName: 'Ana',
  note: null,
  createdAt: new Date(),
  localId: 'loc-1',
  orderId: null,
  ...over,
})

function cajaCerrada(inserted = 1) {
  const update = jest.fn().mockResolvedValue({})
  const updateMany = jest.fn().mockResolvedValue({ count: 1 })
  ;(prismaMock as any).cashDrawerSession = {
    findFirst: jest.fn().mockResolvedValue({ id: 's-cerrada', status: 'CLOSED' }),
    updateMany,
    findUnique: jest.fn().mockResolvedValue({ actualAmount: D(900), overShort: D(-100), startingAmount: D(1000), shiftId: 'shift-1' }),
    update,
  }
  const groupBy = jest.fn()
  const createMany = jest.fn().mockResolvedValue({ count: inserted })
  ;(prismaMock as any).cashDrawerEvent = { createMany, findFirst: jest.fn().mockResolvedValue(storedRetiro()), create: jest.fn(), groupBy }
  const shiftUpdateMany = jest.fn()
  ;(prismaMock as any).shift = { findFirst: jest.fn(), updateMany: shiftUpdateMany }
  return { update, updateMany, groupBy, createMany, shiftUpdateMany }
}

it('🔴 retiro tardío sobre una caja CERRADA: se acepta sobre ESA caja, marcado, y el corte firmado (caja y turno) no cambia', async () => {
  const w = cajaCerrada()
  const r = await payOut({ venueId: VENUE, staffId: 'st', staffName: 'Ana', amount: 50, localId: 'loc-1', sessionId: 's-cerrada' })
  expect(r.created).toBe(true)
  expect(w.createMany.mock.calls[0][0].data[0]).toMatchObject({ sessionId: 's-cerrada', type: 'PAY_OUT', posteriorAlCierre: true })
  expect(w.update).not.toHaveBeenCalled()
  expect(w.groupBy).not.toHaveBeenCalled()
  expect(w.shiftUpdateMany).not.toHaveBeenCalled()
  // El único updateMany de la caja es su candado (`updatedAt`).
  expect(w.updateMany.mock.calls.every(([a]: any[]) => Object.keys(a.data).join() === 'updatedAt')).toBe(true)
  expect(bitacoraEnLaTx('CASH_DRAWER_EVENT_AFTER_CLOSE')).toMatchObject({
    entityId: 's-cerrada',
    data: expect.objectContaining({ cause: 'PAY_OUT', eventId: 'e-1', amount: 50, source: 'MOBILE_OFFLINE_REPLAY' }),
  })
  expect(bitacoraEnLaTx('CASH_DRAWER_ADJUSTED_AFTER_CLOSE')).toBeUndefined()
  expect(bitacoraEnLaTx('SHIFT_UPDATED')).toBeUndefined()
})

it('🔴 con sessionId de una caja que NO es de este venue → 404 y nada se escribe', async () => {
  ;(prismaMock as any).cashDrawerSession = { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() }
  ;(prismaMock as any).cashDrawerEvent = { createMany: jest.fn(), create: jest.fn(), findFirst: jest.fn() }
  await expect(payOut({ venueId: VENUE, staffId: 'st', staffName: 'Ana', amount: 50, sessionId: 's-ajena' })).rejects.toMatchObject({
    statusCode: 404,
  })
  expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
})

it('el reintento del MISMO retiro tardío (mismo localId) no duplica ni deja otra bitácora', async () => {
  const w = cajaCerrada(0)
  const r = await payOut({ venueId: VENUE, staffId: 'st', staffName: 'Ana', amount: 50, localId: 'loc-1', sessionId: 's-cerrada' })
  expect(r.created).toBe(false)
  expect(w.update).not.toHaveBeenCalled()
  expect(bitacoraEnLaTx('CASH_DRAWER_EVENT_AFTER_CLOSE')).toBeUndefined()
})

/**
 * hz:de3ca3e4:D1 (v10.2, P2): el ingreso o retiro que entra a una caja CERRADA nace marcado `posteriorAlCierre` (de ahí «Llegó después
 * de firmar» y el aviso al gerente); el de una caja abierta no. Y guarda el aparato que lo subió (`createdByDeviceUid`) cuando se conoce.
 */
describe('P2: marca de lo que llegó después y aparato que lo subió', () => {
  const fila = (estado: 'OPEN' | 'CLOSED') => ({
    id: 'e-1',
    sessionId: 's-1',
    venueId: VENUE,
    type: 'PAY_OUT',
    amount: 50,
    staffId: 'st',
    staffName: 'Ana',
    note: null,
    createdAt: new Date(),
    localId: 'loc-1',
    orderId: null,
    posteriorAlCierre: estado === 'CLOSED',
  })
  function caja(estado: 'OPEN' | 'CLOSED') {
    ;(prismaMock as any).cashDrawerSession = {
      findFirst: jest.fn().mockResolvedValue({ id: 's-1', status: estado }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ actualAmount: null, overShort: null, startingAmount: 300, shiftId: null }),
      update: jest.fn(),
    }
    const createMany = jest.fn().mockResolvedValue({ count: 1 })
    ;(prismaMock as any).cashDrawerEvent = {
      createMany,
      findFirst: jest.fn().mockResolvedValue(fila(estado)),
      create: jest.fn(),
      groupBy: jest.fn().mockResolvedValue([]),
    }
    return createMany
  }
  const mover = (fn: typeof payOut, extra: Record<string, unknown> = {}) =>
    fn({ venueId: VENUE, staffId: 'st', staffName: 'Ana', amount: 50, localId: 'loc-1', sessionId: 's-1', ...extra })

  it('🔴 retiro sobre una caja CERRADA: nace marcado y con el aparato que lo subió', async () => {
    const createMany = caja('CLOSED')
    await mover(payOut, { aparato: 'dev-1' })
    expect(createMany.mock.calls[0][0].data[0]).toMatchObject({ posteriorAlCierre: true, createdByDeviceUid: 'dev-1' })
  })

  it('🔴 ingreso sobre una caja CERRADA sin conteo: también se marca', async () => {
    const createMany = caja('CLOSED')
    await mover(payIn)
    expect(createMany.mock.calls[0][0].data[0]).toMatchObject({ type: 'PAY_IN', posteriorAlCierre: true })
  })

  it('ingreso sobre la caja ABIERTA: no se marca, y guarda el aparato', async () => {
    const createMany = caja('OPEN')
    await mover(payIn, { aparato: 'dev-1' })
    const row = createMany.mock.calls[0][0].data[0]
    expect(row.posteriorAlCierre).toBeUndefined()
    expect(row.createdByDeviceUid).toBe('dev-1')
  })

  it('regresión: sin aparato conocido la fila queda como antes (sin el campo)', async () => {
    const createMany = caja('OPEN')
    await mover(payOut)
    expect(createMany.mock.calls[0][0].data[0]).not.toHaveProperty('createdByDeviceUid')
  })
})
