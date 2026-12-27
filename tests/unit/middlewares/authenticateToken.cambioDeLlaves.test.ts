/**
 * hz:1122f93f:D4: la caja renovó con el SERVIDOR que se apagaba y repite su petición con el nuevo, que ya firma con otra llave. Un segundo
 * 401 le borra la sesión (ANDROID/WINDOWS); un 503 es «intenta de nuevo». Nunca se acepta ese acceso.
 */
import type { NextFunction, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'

const DE_ANTES = 'llave-de-antes-del-cambio-0123456789'
const acceso = (llave: string) =>
  jwt.sign({ sub: 'cajera', orgId: 'org', venueId: 'venue', role: 'CASHIER', sid: 's' }, llave, { algorithm: 'HS256', expiresIn: 600 })

async function pedir(llave: string, repeticion: boolean) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), clearCookie: jest.fn() }
  const next = jest.fn()
  const headers = { authorization: `Bearer ${acceso(llave)}`, ...(repeticion && { 'x-retry-after-refresh': 'true' }) }
  await authenticateTokenMiddleware({ headers, cookies: {} } as unknown as Request, res as unknown as Response, next as NextFunction)
  expect(next).not.toHaveBeenCalled()
  return res.status.mock.calls[0][0]
}

afterEach(() => delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR)

it('la repetición con un acceso de la llave anterior → 503, no 401', async () => {
  process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
  expect(await pedir(DE_ANTES, true)).toBe(503)
})

it('la primera vez → 401, para que la app renueve', async () => {
  process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
  expect(await pedir(DE_ANTES, false)).toBe(401)
})

it('con otra llave, o sin cambio de llaves en curso → 401 como siempre', async () => {
  expect(await pedir(DE_ANTES, true)).toBe(401)
  process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
  expect(await pedir('otra-llave-cualquiera-0123456789', true)).toBe(401)
})
