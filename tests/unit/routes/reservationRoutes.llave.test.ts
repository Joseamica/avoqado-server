/**
 * hz:ea4f509b:D6 (dirección B, 7-dic): las rutas que escriben una reserva aceptan `Idempotency-Key` (la `conClave` de
 * Comisiones, opcional). El POS manda una llave por toque y, si la respuesta se pierde, reintenta con la MISMA: el SERVIDOR
 * devuelve la respuesta del primer intento en vez de aplicar dos veces. Sin llave, como siempre (apps viejas y panel).
 * La de «Llegó» no pasa por ella: la guarda la propia reserva (hz:nube0000:na59c6c6).
 */
import express from 'express'
import request from 'supertest'

const mockPermisos: string[] = []
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: (permiso: string) => (_req: any, _res: any, next: any) => {
    mockPermisos.push(permiso)
    next()
  },
  checkAnyPermission: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/middlewares/validation', () => ({
  validateRequest: () => (_req: any, _res: any, next: any) => next(),
}))
// La llave de verdad se prueba en la integración; aquí sólo qué rutas pasan por ella.
const mockLlaves: string[] = []
jest.mock('@/middlewares/simCustodyIdempotency.middleware', () => ({
  conClave: (req: any, _res: any, next: any) => {
    mockLlaves.push(`${req.method} ${req.path} ${req.headers['idempotency-key']}`)
    next()
  },
}))
jest.mock(
  '@/controllers/dashboard/reservation.dashboard.controller',
  () => new Proxy({}, { get: (_t, p) => (p === '__esModule' ? true : (_req: any, res: any) => res.json({ handler: String(p) })) }),
)
jest.mock('@/services/dashboard/reservationWaitlist.service', () => new Proxy({}, { get: () => jest.fn() }))
jest.mock('@/services/dashboard/reservationSettings.service', () => new Proxy({}, { get: () => jest.fn() }))

import reservationRoutes from '@/routes/dashboard/reservation.routes'

function app() {
  const server = express()
  server.use(express.json())
  server.use('/venues/:venueId/reservations', reservationRoutes)
  return server
}

describe('D6 · B — las rutas que escriben una reserva pasan por la llave', () => {
  beforeEach(() => {
    mockLlaves.length = 0
    mockPermisos.length = 0
  })

  it.each([
    ['post', '/', 'createReservation'],
    ['put', '/r1', 'updateReservation'],
    ['delete', '/r1', 'deleteReservation'],
    ['post', '/r1/confirm', 'confirmReservation'],
    ['post', '/r1/complete', 'completeReservation'],
    ['post', '/r1/no-show', 'markNoShow'],
    ['post', '/r1/reschedule', 'rescheduleReservation'],
    ['post', '/r1/deposit-request', 'requestDeposit'],
    ['post', '/r1/deposit-request/send', 'sendDepositLink'],
    ['delete', '/r1/deposit-request', 'removeDepositRequest'],
    ['post', '/r1/deposit-request/refund', 'refundDepositRequest'],
    ['post', '/r1/deposit-request/keep', 'keepDeposit'],
    ['post', '/r1/deposit-request/settled', 'settleDepositRequest'],
  ])('%s %s lleva la llave hasta %s', async (method, path, handler) => {
    const r = await (request(app()) as any)[method](`/venues/v1/reservations${path}`).set('Idempotency-Key', 'k-1').send({})
    expect(r.status).toBe(200)
    expect(r.body.handler).toBe(handler)
    expect(mockLlaves).toEqual([`${method.toUpperCase()} ${path} k-1`])
  })

  it.each(['refund', 'keep'])(
    'decidir sobre su dinero (%s) pide el permiso de cancelar, no el de editar (hz:0e9fdf20:D1 y D4)',
    async ruta => {
      await request(app()).post(`/venues/v1/reservations/r1/deposit-request/${ruta}`).send({})
      expect(mockPermisos).toEqual(['reservations:cancel'])
    },
  )

  it('🔴 «Llegó» no: una respuesta guardada seguiría diciendo «registrada» de una llegada que ya se deshizo', async () => {
    const r = await request(app()).post('/venues/v1/reservations/r1/check-in').set('Idempotency-Key', 'k-1').send({})
    expect(r.body.handler).toBe('checkInReservation')
    expect(mockLlaves).toEqual([])
  })

  it('una lectura no pasa por la llave', async () => {
    const r = await request(app()).get('/venues/v1/reservations/r1').set('Idempotency-Key', 'k-1')
    expect(r.body.handler).toBe('getReservation')
    expect(mockLlaves).toEqual([])
  })
})
