/**
 * Bloqueo de pantalla — el limitador de «aprender el PIN» (`POST …/auth/screen-lock/learn`): cubeta PROPIA y SÓLO por sesión,
 * 5 cada 15 min en producción. No gasta el cupo de la sucursal de «Cambiar usuario».
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

function app(pieza: 'learn' | 'switch', limitadores: Record<string, any>) {
  const a = express()
  a.use((req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { sid: req.headers['x-sid'] }
    next()
  })
  const mw = pieza === 'learn' ? limitadores.pinScreenLockLearnRateLimiter : limitadores.pinSwitchUserRateLimiter
  a.post('/venues/:venueId/x', mw, (_req: Request, res: Response) => res.json({ ok: true }))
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

it('🔑 en producción: 5 por sesión cada 15 min; el sexto es 429, y otra sesión sigue', async () => {
  const lim = cargarEnProduccion()
  const a = app('learn', lim)
  for (let i = 0; i < 5; i++) expect((await request(a).post('/venues/v1/x').set('x-sid', 'sess-1')).status).toBe(200)
  const sexto = await request(a).post('/venues/v1/x').set('x-sid', 'sess-1')
  expect(sexto.status).toBe(429)
  expect(sexto.body.code).toBe('RATE_LIMIT_EXCEEDED')
  expect((await request(a).post('/venues/v1/x').set('x-sid', 'sess-2')).status).toBe(200)
})

it('🔴 no gasta el cupo de la sucursal de «Cambiar usuario»', async () => {
  const lim = cargarEnProduccion()
  const aprender = app('learn', lim)
  const relevo = app('switch', lim)
  // 4 sesiones × 5 aprendizajes = 20, el tope de la sucursal para «Cambiar usuario» en producción.
  for (const sid of ['s1', 's2', 's3', 's4'])
    for (let i = 0; i < 5; i++) expect((await request(aprender).post('/venues/v1/x').set('x-sid', sid)).status).toBe(200)
  expect((await request(relevo).post('/venues/v1/x').set('x-sid', 's9')).status).toBe(200)
})
