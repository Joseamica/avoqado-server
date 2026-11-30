jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  __esModule: true,
  getReservationSettings: jest.fn(async () => ({ scheduling: { noShowGraceMin: 15 } })),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  __esModule: true,
  RESERVATION_INCLUDE: {},
  NO_SHOW_REFUND_REASON_PREFIX: 'No-show refund',
}))
jest.mock('@/services/reservation/createOrderFromReservation', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/reservation/createOrderFromReservation'),
  createOrderFromReservation: jest.fn(async () => ({ orderId: 'ord-1', created: true })),
}))
jest.mock('@/utils/serializableRetry', () => ({
  __esModule: true,
  withSerializableRetry: jest.fn((fn: any) => fn({})),
  // enTxDelKiosco abre con la red por traba real, sobre el `prisma.$transaction` falso de la prueba.
  withDeadlockRetry: jest.requireActual('@/utils/serializableRetry').withDeadlockRetry,
}))
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  __esModule: true,
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import {
  abrirOrdenTrasLlegada,
  bloquearClaseYReserva,
  checkInReservation,
  checkInReservationAndOpenOrder,
  CLASE_CANCELADA_MSG,
  enTxDelKiosco,
  ReservaMovidaError,
  RESERVATION_NOT_CHECKINABLE,
} from '@/services/reservation/checkIn.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { checkInByIdentifier } from '@/services/reservation/kioskCheckIn.service'

/**
 * hz:d46b99a0:D1 — el kiosco no registra llegadas ni corrige «No asistió» en una clase cancelada, y toma los candados en el
 * orden de la cancelación (clase `FOR SHARE` → reserva `FOR UPDATE`). Si la reserva se movió de clase a media transacción,
 * vuelve a empezar (hasta 3 veces más) y después 409.
 */
const NOW = new Date('2026-11-28T18:00:00.000Z')
const KIOSK = { type: 'SERVICE' as const, servicePrincipalId: 'kiosk' }

/** Estado de la base simulada: en qué clase está la reserva (lectura y candado) y cómo está cada clase. */
let leidas: string[] // lo que devuelve cada lectura sin candado de `classSessionId` (la última se repite)
let bloqueadas: string[] // lo que devuelve cada `FOR UPDATE` de la reserva (la última se repite)
let clases: Record<string, string>
let estado: string
let sqls: Array<{ sql: string; vals: unknown[] }>

const toma = (arr: string[]) => (arr.length > 1 ? arr.shift()! : arr[0])

function fila() {
  return {
    id: 'res-1',
    venueId: 'v1',
    confirmationCode: 'RES-1',
    status: estado,
    startsAt: new Date(NOW.getTime() + 5 * 60_000),
    statusLog: [],
    productId: 'svc-1',
    productIds: [],
    guestName: null,
    spotIds: [],
    guestPhone: null,
    customer: { firstName: 'Ana', lastName: 'Ruiz', phone: '+525512345678' },
    classSession: null,
    product: { name: 'Yoga', layoutConfig: null },
    depositStatus: null,
    noShowFeeAmount: null,
    noShowFeeCapturedAt: null,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  leidas = ['cs-1']
  bloqueadas = ['cs-1']
  clases = { 'cs-1': 'SCHEDULED', 'cs-2': 'SCHEDULED' }
  estado = 'PENDING'
  sqls = []
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async (sql: TemplateStringsArray, ...vals: unknown[]) => {
    const text = sql.join('?')
    sqls.push({ sql: text, vals })
    if (text.includes('FROM "ClassSession"')) return [{ status: clases[vals[0] as string] }]
    if (text.includes('FOR UPDATE OF r')) return [{ guestPhone: null, customerPhone: '+525512345678' }]
    if (text.includes('pg_advisory_xact_lock')) return [{}]
    if (text.includes('FROM "Reservation"') && text.includes('FOR UPDATE')) return [{ id: 'res-1', classSessionId: toma(bloqueadas), status: estado }]
    if (text.includes('SELECT r.id FROM "Reservation" r')) return [{ id: 'res-1' }]
    return []
  })
  ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(1)
  prismaMock.reservation.findFirst.mockImplementation((async (q: any) =>
    q?.select?.classSessionId ? { classSessionId: toma(leidas) } : { ...fila(), classSessionId: leidas[0] }) as any)
  prismaMock.reservation.findMany.mockResolvedValue([fila()] as any)
  prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.reservation.findUniqueOrThrow.mockImplementation((async () => ({ ...fila(), status: 'CHECKED_IN' })) as any)
  prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org-1' } as any)
  prismaMock.product.findMany.mockResolvedValue([{ id: 'svc-1', name: 'Yoga', price: null, duration: 60 }] as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  prismaMock.kioskCheckInAttempt.upsert.mockResolvedValue({ count: 1 } as any)
  prismaMock.kioskCheckInOp.findUnique.mockResolvedValue(null)
  prismaMock.reservationNoShowCorrection.findUnique.mockResolvedValue(null)
  prismaMock.reservationNoShowCorrection.findFirst.mockResolvedValue(null)
  prismaMock.reservationNoShowCorrection.create.mockResolvedValue({ id: 'corr-1', pending: [], resolvedAt: null } as any)
  prismaMock.aggregatorBooking.findUnique.mockResolvedValue(null)
  prismaMock.creditTransaction.findMany.mockResolvedValue([
    { type: 'REFUND', quantity: 1, reason: 'No-show refund', creditItemBalanceId: 'bal-1' },
  ] as any)
  prismaMock.creditItemBalance.findMany.mockResolvedValue([])
  prismaMock.order.findFirst.mockResolvedValue(null)
})

/** Posición del primer SQL que cumple `pred`. */
const pos = (pred: (s: string) => boolean) => sqls.findIndex(q => pred(q.sql))
const claseShare = (s: string) => s.includes('FROM "ClassSession"') && s.includes('FOR SHARE')
const reservaUpdate = (s: string) => s.includes('FROM "Reservation"') && s.includes('FOR UPDATE')
const kioskCmd = { reservationId: 'res-1', venueId: 'v1', actor: KIOSK, source: 'KIOSK' as const, now: NOW }

describe('D1 · clase cancelada en el kiosco', () => {
  it('KIOSK: clase CANCELLED con reserva PENDING ⇒ 409 CLASE_CANCELADA_MSG y no escribe', async () => {
    clases['cs-1'] = 'CANCELLED'
    await expect(checkInReservation(prismaMock as any, kioskCmd)).rejects.toMatchObject({
      statusCode: 409,
      code: RESERVATION_NOT_CHECKINABLE,
      message: CLASE_CANCELADA_MSG,
    })
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  // Codex (apps viejas, r4 #1, antes de publicar #673): un kiosco viejo guardó la llegada sin red; recepción la registró y
  // luego canceló la clase. Antes de D1 el reintento recibía «ya registrada»; con D1 recibía 409 y caía en los rechazos del
  // gerente. Quien YA llegó sigue recibiendo «ya registrada»; sólo una llegada NUEVA a una clase cancelada es 409.
  it('apps viejas: reserva YA registrada en una clase cancelada ⇒ la cola por teléfono contesta ALREADY_CHECKED_IN, no 409', async () => {
    clases['cs-1'] = 'CANCELLED'
    estado = 'CHECKED_IN'
    const out = await checkInByIdentifier({
      venueId: 'v1',
      terminalId: null,
      stationKey: 'B',
      identifier: '55 1234 5678',
      now: NOW,
      occurredAt: new Date(NOW.getTime() - 1000),
      opId: 'op-viejo',
    })
    expect(out.outcome).toBe('ALREADY_CHECKED_IN')
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('apps viejas: reserva YA registrada en una clase cancelada ⇒ el toque por nombre contesta ALREADY_CHECKED_IN, no 409', async () => {
    clases['cs-1'] = 'CANCELLED'
    estado = 'CHECKED_IN'
    const out = await checkInReservation(prismaMock as any, kioskCmd)
    expect(out.outcome).toBe('ALREADY_CHECKED_IN')
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('KIOSK: el candado de la clase (FOR SHARE) se pide antes que el de la reserva (FOR UPDATE), en checkInReservation, undoNoShow y la cola por teléfono', async () => {
    await checkInReservation(prismaMock as any, kioskCmd)
    expect(pos(claseShare)).toBeGreaterThanOrEqual(0)
    expect(pos(claseShare)).toBeLessThan(pos(reservaUpdate))

    sqls = []
    estado = 'NO_SHOW'
    await undoNoShow(prismaMock as any, kioskCmd)
    expect(pos(claseShare)).toBeGreaterThanOrEqual(0)
    expect(pos(claseShare)).toBeLessThan(pos(reservaUpdate))

    sqls = []
    estado = 'CONFIRMED'
    const out = await checkInByIdentifier({
      venueId: 'v1',
      terminalId: null,
      stationKey: 'B',
      identifier: '55 1234 5678',
      now: NOW,
      occurredAt: new Date(NOW.getTime() - 1000),
      opId: 'op-1',
    })
    expect(out.outcome).toBe('CHECKED_IN')
    const ofR = pos(s => s.includes('FOR UPDATE OF r'))
    expect(pos(claseShare)).toBeGreaterThanOrEqual(0)
    expect(pos(claseShare)).toBeLessThan(ofR)
    expect(pos(claseShare)).toBeLessThan(pos(s => s.includes('pg_advisory_xact_lock')))
  })

  it('la reserva cambió de clase entre la lectura y el candado ⇒ ReservaMovidaError; enTxDelKiosco reintenta y la 2.ª vuelta bloquea la clase nueva', async () => {
    leidas = ['cs-1', 'cs-2']
    bloqueadas = ['cs-2']
    await expect(bloquearClaseYReserva(prismaMock as any, 'v1', 'res-1')).rejects.toBeInstanceOf(ReservaMovidaError)

    leidas = ['cs-1', 'cs-2']
    bloqueadas = ['cs-2']
    sqls = []
    const out = await enTxDelKiosco(tx => checkInReservation(tx, kioskCmd))
    expect(out.outcome).toBe('CHECKED_IN')
    expect(sqls.filter(q => claseShare(q.sql)).map(q => q.vals[0])).toEqual(['cs-1', 'cs-2'])
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
  })

  it('enTxDelKiosco: 4 vueltas movidas ⇒ 409', async () => {
    const fn = jest.fn(async () => {
      throw new ReservaMovidaError()
    })
    await expect(enTxDelKiosco(fn)).rejects.toMatchObject({ statusCode: 409, code: RESERVATION_NOT_CHECKINABLE })
    expect(fn).toHaveBeenCalledTimes(4)

    // 3 movidas y la 4.ª sale: no hay 409.
    let n = 0
    const casi = jest.fn(async () => {
      if (++n < 4) throw new ReservaMovidaError()
      return 'ok'
    })
    await expect(enTxDelKiosco(casi)).resolves.toBe('ok')
  })

  it('DASHBOARD sobre la misma reserva: no cambia (sigue la regla de hoy)', async () => {
    clases['cs-1'] = 'CANCELLED'
    const out = await checkInReservation(prismaMock as any, { ...kioskCmd, source: 'DASHBOARD', actor: { type: 'HUMAN', staffId: 's1' } })
    expect(out.outcome).toBe('CHECKED_IN')
    expect(pos(s => s.includes('FROM "ClassSession"'))).toBe(-1)
    expect(prismaMock.reservation.updateMany).toHaveBeenCalled()
  })

  it('undoNoShow KIOSK sobre NO_SHOW de clase cancelada ⇒ 409 y no devuelve el crédito ni escribe', async () => {
    estado = 'NO_SHOW'
    clases['cs-1'] = 'CANCELLED'
    await expect(undoNoShow(prismaMock as any, kioskCmd)).rejects.toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.creditItemBalance.update).not.toHaveBeenCalled()
    expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    expect(prismaMock.reservationNoShowCorrection.create).not.toHaveBeenCalled()
  })

  it('checkInReservationAndOpenOrder devuelve lo mismo que antes del corte en abrirOrdenTrasLlegada', async () => {
    const cmd = { ...kioskCmd, source: 'POS_ANDROID' as const, actor: { type: 'HUMAN' as const, staffId: 's1' } }
    const completo = await checkInReservationAndOpenOrder(cmd)
    expect(completo).toMatchObject({ id: 'res-1', status: 'CHECKED_IN', orderId: 'ord-1', orderCreated: true })
    expect(completo.services).toEqual([{ id: 'svc-1', name: 'Yoga', price: null, duration: 60 }])

    const result = await prismaMock.$transaction((tx: any) => checkInReservation(tx, cmd))
    expect(await abrirOrdenTrasLlegada(cmd, result)).toEqual(completo)
  })
})
