jest.mock('@/services/reservation/kioskCheckInCode.service', () => ({
  __esModule: true,
  requestKioskCode: jest.fn(async () => ({ outcome: 'ALREADY_CHECKED_IN' })),
}))

import { kioskReservationCode } from '@/controllers/kiosk/kioskCheckIn.controller'
import { requestKioskCode } from '@/services/reservation/kioskCheckInCode.service'

/** hz:d46b99a0 — pedir el código: sólo la app nueva del kiosco, con su propio contador por IP. */
async function call(headers: Record<string, string>, body: unknown = { classSessionId: 'cs-1' }) {
  const req: any = {
    params: { venueId: 'venue-1', reservationId: 'r1' },
    body,
    headers,
    header: (n: string) => headers[n.toLowerCase()],
    ip: '10.0.0.7',
    authContext: { venueId: 'venue-1' },
  }
  const res: any = { setHeader: jest.fn(), json: jest.fn() }
  const next = jest.fn()
  await kioskReservationCode(req, res, next)
  return { res, err: next.mock.calls[0]?.[0] }
}

const APP_NUEVA = { 'x-device-platform': 'ANDROID', 'x-kiosk-capabilities': 'checkin-code-v1' }

beforeEach(() => (requestKioskCode as jest.Mock).mockClear())

describe('POST …/kiosk/reservations/:reservationId/code', () => {
  it.each([
    ['sin encabezados', {}],
    ['ANDROID sin la capacidad', { 'x-device-platform': 'ANDROID' }],
    ['la capacidad desde iOS', { 'x-device-platform': 'IOS', 'x-kiosk-capabilities': 'checkin-code-v1' }],
  ])('%s ⇒ 400 KIOSK_CAPABILITY_REQUIRED sin llegar al servicio', async (_caso, headers) => {
    const { err } = await call(headers)
    expect(err).toMatchObject({ statusCode: 400, code: 'KIOSK_CAPABILITY_REQUIRED' })
    expect(requestKioskCode).not.toHaveBeenCalled()
  })

  it('la app nueva ⇒ el servicio con su contador propio por IP (codigo-ip:) y el del aparato', async () => {
    const { res, err } = await call({ ...APP_NUEVA, 'x-device-id': 'd3-1' })
    expect(err).toBeUndefined()
    expect(requestKioskCode).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'venue-1',
        reservationId: 'r1',
        classSessionId: 'cs-1',
        scopes: ['codigo-ip:10.0.0.7', 'aparato:d3-1'],
      }),
    )
    expect(res.json).toHaveBeenCalledWith({ outcome: 'ALREADY_CHECKED_IN' })
  })

  it.each([[null], [{}], [{ classSessionId: '' }], [{ classSessionId: 7 }]])(
    'Codex r4 #3: sin la clase visible (%j) ⇒ 400 sin llegar al servicio',
    async body => {
      const { err } = await call(APP_NUEVA, body)
      expect(err).toMatchObject({ statusCode: 400 })
      expect(requestKioskCode).not.toHaveBeenCalled()
    },
  )
})
