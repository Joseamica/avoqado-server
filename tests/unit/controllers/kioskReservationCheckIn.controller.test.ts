jest.mock('@/services/reservation/kioskCheckIn.service', () => ({
  ...jest.requireActual('@/services/reservation/kioskCheckIn.service'),
  kioskCheckInReservation: jest.fn(async (a: any) => ({ reservationId: a.reservationId, orderId: null })),
  checkInByIdentifier: jest.fn(async () => ({ outcome: 'CHECKED_IN', reservationId: 'r1' })),
}))
jest.mock('@/services/reservation/kioskCheckInCode.service', () => ({
  ...jest.requireActual('@/services/reservation/kioskCheckInCode.service'),
  confirmKioskCode: jest.fn(async (a: any) => ({ reservationId: a.reservationId, orderId: null, outcome: 'CHECKED_IN' })),
  estadoDelCodigo: jest.fn(async () => ({ attemptsLeft: 3, checkedInNow: false })),
}))

import { checkInByCode, kioskReservationCheckIn, kioskReservationCodeConfirm } from '@/controllers/kiosk/kioskCheckIn.controller'
import { checkInByIdentifier, kioskCheckInReservation } from '@/services/reservation/kioskCheckIn.service'
import { confirmKioskCode, estadoDelCodigo } from '@/services/reservation/kioskCheckInCode.service'

const APP_NUEVA = { 'x-device-platform': 'ANDROID', 'x-kiosk-capabilities': 'checkin-code-v1' }

/**
 * 0.e — el cuerpo del check-in del kiosco se valida en el borde: un `msBeforeClose` enorme volvía inválida la hora
 * del toque y terminaba en un 500 (RangeError al formatear la hora). Ahora es un 400 con mensaje en español.
 */
async function call(body: unknown, headers: Record<string, string> = {}) {
  const req: any = { params: { venueId: 'venue-1', reservationId: 'r1' }, body, headers, authContext: { venueId: 'venue-1' } }
  const res: any = { setHeader: jest.fn(), json: jest.fn() }
  const next = jest.fn()
  await kioskReservationCheckIn(req, res, next)
  return { res, err: next.mock.calls[0]?.[0] }
}

beforeEach(() => {
  ;(kioskCheckInReservation as jest.Mock).mockClear()
  ;(confirmKioskCode as jest.Mock).mockClear()
  ;(checkInByIdentifier as jest.Mock).mockClear()
})

describe('hz:d46b99a0 · la llegada con código y el candado de la app nueva', () => {
  it('con encabezado, por nombre sin código ⇒ 409 KIOSK_CODE_REQUIRED con el estado vigente', async () => {
    const { err } = await call({}, APP_NUEVA)
    expect(err).toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_REQUIRED',
      message: 'Registra tu llegada con el código que te mandamos.',
      details: { attemptsLeft: 3, checkedInNow: false },
    })
    expect(kioskCheckInReservation).not.toHaveBeenCalled()
  })

  it('ronda 1 · 3: con encabezado y una reserva que no existe ⇒ 404 CHECK_IN_NOT_FOUND, no 409 REQUIRED', async () => {
    ;(estadoDelCodigo as jest.Mock).mockResolvedValueOnce(null)
    const { err } = await call({}, APP_NUEVA)
    expect(err).toMatchObject({ statusCode: 404, code: 'CHECK_IN_NOT_FOUND' })
    expect(kioskCheckInReservation).not.toHaveBeenCalled()
  })

  it('sin encabezado, por nombre con closesAt/msBeforeClose (fila de la cola) ⇒ KIOSK_LIST como hoy', async () => {
    const { err } = await call({ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 60_000 })
    expect(err).toBeUndefined()
    expect(kioskCheckInReservation).toHaveBeenCalledTimes(1)
  })

  it('Codex r4 #1: con encabezado y código en la ruta vieja ⇒ 409 KIOSK_CODE_REQUIRED; esta ruta ya no confirma códigos', async () => {
    const { err } = await call({ code: '07', attemptId: 'intento-1234' }, APP_NUEVA)
    expect(err).toMatchObject({ statusCode: 409, code: 'KIOSK_CODE_REQUIRED' })
    expect(confirmKioskCode).not.toHaveBeenCalled()
    expect(kioskCheckInReservation).not.toHaveBeenCalled()
  })

  it('Codex r4 #1: sin encabezado, con code y attemptId (como antes de la rama) ⇒ se ignoran y registra por la lista, como hoy', async () => {
    const { err } = await call({ code: '07', attemptId: 'intento-1234' })
    expect(err).toBeUndefined()
    expect(confirmKioskCode).not.toHaveBeenCalled()
    expect(kioskCheckInReservation).toHaveBeenCalledTimes(1)
  })

  async function telefono(body: unknown, headers: Record<string, string> = {}) {
    const req: any = { params: {}, body, headers, ip: '1.2.3.4', authContext: { venueId: 'venue-1' } }
    const res: any = { setHeader: jest.fn(), json: jest.fn() }
    const next = jest.fn()
    await checkInByCode(req, res, next)
    return next.mock.calls[0]?.[0]
  }

  it('con encabezado, teléfono ⇒ 409 KIOSK_CODE_REQUIRED; sin encabezado con occurredAt+opId ⇒ PHONE como hoy', async () => {
    expect(await telefono({ identifier: '5512345678' }, APP_NUEVA)).toMatchObject({ statusCode: 409, code: 'KIOSK_CODE_REQUIRED' })
    expect(checkInByIdentifier).not.toHaveBeenCalled()

    expect(await telefono({ identifier: '5512345678', occurredAt: '2026-10-28T19:20:00.000Z', opId: 'op-12345678' })).toBeUndefined()
    expect(checkInByIdentifier).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: '5512345678', occurredAt: new Date('2026-10-28T19:20:00.000Z'), opId: 'op-12345678' }),
    )
  })
})

describe('Codex r4 #1 · POST …/kiosk/reservations/:reservationId/code/confirm', () => {
  async function confirmar(body: unknown, headers: Record<string, string> = APP_NUEVA) {
    const req: any = { params: { venueId: 'venue-1', reservationId: 'r1' }, body, headers, authContext: { venueId: 'venue-1' } }
    const res: any = { setHeader: jest.fn(), json: jest.fn() }
    const next = jest.fn()
    await kioskReservationCodeConfirm(req, res, next)
    return { res, err: next.mock.calls[0]?.[0] }
  }
  const BUENO = { code: '07', attemptId: 'intento-1234', classSessionId: 'cs-1' }

  it('la app nueva ⇒ confirmKioskCode con code, attemptId y la clase visible', async () => {
    const { res, err } = await confirmar(BUENO)
    expect(err).toBeUndefined()
    expect(confirmKioskCode).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'venue-1', reservationId: 'r1', code: '07', attemptId: 'intento-1234', classSessionId: 'cs-1' }),
    )
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'CHECKED_IN' }))
  })

  it('sin el encabezado de capacidad ⇒ 400 KIOSK_CAPABILITY_REQUIRED sin llegar al servicio', async () => {
    const { err } = await confirmar(BUENO, {})
    expect(err).toMatchObject({ statusCode: 400, code: 'KIOSK_CAPABILITY_REQUIRED' })
    expect(confirmKioskCode).not.toHaveBeenCalled()
  })

  it.each([
    [{ code: '07', attemptId: 'intento-1234' }],
    [{ code: '07', classSessionId: 'cs-1' }],
    [{ attemptId: 'intento-1234', classSessionId: 'cs-1' }],
    [{ code: '7', attemptId: 'intento-1234', classSessionId: 'cs-1' }],
    [{ code: 7, attemptId: 'intento-1234', classSessionId: 'cs-1' }],
    [{ code: '07', attemptId: 'corto', classSessionId: 'cs-1' }],
    [{ code: '07', attemptId: 'intento-1234', classSessionId: '' }],
  ])('%j ⇒ 400 sin llegar al servicio', async body => {
    const { err } = await confirmar(body)
    expect(err).toMatchObject({ statusCode: 400 })
    expect(confirmKioskCode).not.toHaveBeenCalled()
  })
})

describe('POST …/kiosk/reservations/:reservationId/check-in — cuerpo', () => {
  it('msBeforeClose = 1e20 ⇒ 400 en español, sin llegar al servicio', async () => {
    const { err } = await call({ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 1e20 })
    expect(err).toMatchObject({ statusCode: 400, message: 'Tiempo fuera de rango' })
    expect(kioskCheckInReservation).not.toHaveBeenCalled()
  })

  it.each([
    [{ closesAt: 'ayer', msBeforeClose: 60_000 }, 'Hora de cierre inválida'],
    [{ closesAt: 123, msBeforeClose: 60_000 }, 'Hora de cierre inválida'],
    [{ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 'mucho' }, 'Tiempo inválido'],
    [{ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 1.5 }, 'Tiempo inválido'],
    [{ closesAt: '2026-10-28T19:20:00.000Z' }, 'Manda closesAt y msBeforeClose juntos'],
  ])('%j ⇒ 400 «%s»', async (body, message) => {
    const { err } = await call(body)
    expect(err).toMatchObject({ statusCode: 400, message })
    expect(kioskCheckInReservation).not.toHaveBeenCalled()
  })

  it('D4: la corrección del «No asistió» viaja tal cual en la respuesta (campo nuevo y opcional)', async () => {
    const out = { reservationId: 'r1', orderId: null, correction: { id: 'c1', pending: ['CLASS_UNPAID'] } }
    ;(kioskCheckInReservation as jest.Mock).mockResolvedValueOnce(out)
    const { res, err } = await call({ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 15 * 60_000 })
    expect(err).toBeUndefined()
    expect(res.json).toHaveBeenCalledWith(out)
  })

  it('cuerpo vacío = toque en vivo; con los dos = toque guardado sin red', async () => {
    await call({})
    expect(kioskCheckInReservation).toHaveBeenLastCalledWith(expect.objectContaining({ reservationId: 'r1', tapped: undefined }))

    await call({ closesAt: '2026-10-28T19:20:00.000Z', msBeforeClose: 15 * 60_000 })
    expect(kioskCheckInReservation).toHaveBeenLastCalledWith(
      expect.objectContaining({ tapped: { closesAt: new Date('2026-10-28T19:20:00.000Z'), msBeforeClose: 15 * 60_000 } }),
    )
  })
})

describe('GET …/kiosk/roster — parámetros', () => {
  async function roster(query: any, headers: any = {}) {
    const { kioskRoster } = await import('@/controllers/kiosk/kioskCheckIn.controller')
    const req: any = { params: { venueId: 'venue-1' }, query, headers, authContext: { venueId: 'venue-1' } }
    const res: any = { setHeader: jest.fn(), json: jest.fn() }
    const next = jest.fn()
    await kioskRoster(req, res, next)
    return next.mock.calls[0]?.[0]
  }
  it('cursor sin classSessionId ⇒ 400', async () => {
    expect(await roster({ cursor: 'abc' })).toMatchObject({ statusCode: 400 })
  })
  it('ids con formato viejo (no cuid) no dan 400 falso', async () => {
    expect(await roster({ classSessionId: 'viejo-1', cursor: 'r_9' })).not.toMatchObject({ statusCode: 400 })
  })
})
