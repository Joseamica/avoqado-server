/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: el limitador de «empezar el alta» (`POST …/dactilar/altas`). Cubeta PROPIA
 * por sesión, 10 cada 15 min en producción, y devuelve lo que sale bien: registrar a todo el equipo no gasta intentos ni el cupo
 * de «Cambiar usuario»; un PIN equivocado (422) sí gasta.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

function app(lim: Record<string, any>) {
  const a = express()
  a.use((req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { sid: req.headers['x-sid'] }
    next()
  })
  a.post('/venues/:venueId/alta', ...lim.pinAltaDactilarRateLimiter, (req: Request, res: Response) =>
    req.headers['x-pin'] === 'malo' ? res.status(422).json({ code: 'HUELLA_PIN_DE_LA_PERSONA' }) : res.status(201).json({ ok: true }),
  )
  a.post('/venues/:venueId/relevo', lim.pinSwitchUserRateLimiter, (_req: Request, res: Response) => res.json({ ok: true }))
  return a
}

function cargarEnProduccion() {
  const antes = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let m: any
  jest.isolateModules(() => {
    m = require('../../../src/middlewares/pin-login-rate-limit.middleware')
  })
  process.env.NODE_ENV = antes
  return m
}

const alta = (a: express.Express, sid: string, pin = 'bueno') => request(a).post('/venues/v1/alta').set('x-sid', sid).set('x-pin', pin)

it('🔴 registrar 15 personas seguidas no gasta intentos ni toca la cubeta de «Cambiar usuario»', async () => {
  const a = app(cargarEnProduccion())
  for (let i = 0; i < 15; i++) expect((await alta(a, 's1')).status).toBe(201)
  // «Cambiar usuario» de la misma sesión tiene sus 10 completos.
  for (let i = 0; i < 10; i++) expect((await request(a).post('/venues/v1/relevo').set('x-sid', 's1')).status).toBe(200)
})

it('🔑 en producción: 10 PIN equivocados por sesión cada 15 min; el siguiente es 429, y otra sesión sigue', async () => {
  const a = app(cargarEnProduccion())
  for (let i = 0; i < 10; i++) expect((await alta(a, 's2', 'malo')).status).toBe(422)
  const siguiente = await alta(a, 's2')
  expect(siguiente.status).toBe(429)
  expect(siguiente.body.code).toBe('RATE_LIMIT_EXCEEDED')
  expect((await alta(a, 's3')).status).toBe(201)
})
