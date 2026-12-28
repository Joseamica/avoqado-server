/** hz:4c6cc82a:D1 · la documentación de la API también le pide a un SUPERADMIN su sesión guardada. */
import { StaffRole } from '@prisma/client'
import express from 'express'
import request from 'supertest'
import { setupSwaggerUI } from '@/config/swagger'
import { generateAccessToken, generateImpersonationAccessToken, verifyAccessToken } from '@/jwt.service'
import { superadminSinSesion } from '@/services/access/sesionDeSuperadmin'

jest.mock('swagger-jsdoc', () => jest.fn(() => ({ openapi: '3.0.0', info: { title: 'x', version: '1' }, paths: {} })))
jest.mock('@/services/access/sesionDeSuperadmin', () => ({ superadminSinSesion: jest.fn(async () => false) }))

const app = express()
setupSwaggerUI(app)
const abrir = () =>
  request(app)
    .get('/api-docs/')
    .set('Authorization', `Bearer ${generateAccessToken('sa', 'o', 'v', StaffRole.SUPERADMIN)}`)

it('con su sesión abre; sin ella, 401', async () => {
  expect((await abrir()).status).toBe(200)
  jest.mocked(superadminSinSesion).mockResolvedValueOnce(true)
  expect((await abrir()).status).toBe(401)
})

it('🔴 la base no contesta: 503 y conserva la entrada, no la da por cerrada', async () => {
  jest.mocked(superadminSinSesion).mockRejectedValueOnce(new Error('db down'))
  const r = await abrir()
  expect(r.status).toBe(503)
  expect(r.headers['set-cookie']).toBeUndefined()
})

it('la entrada de «Ver como» lleva la sesión de quien actúa; sin ella, el campo no viaja', () => {
  const act = { sub: 'sa', role: 'SUPERADMIN', mode: 'role', expiresAt: Math.floor(Date.now() / 1000) + 600, extensionsUsed: 0 } as never
  expect(verifyAccessToken(generateImpersonationAccessToken('sa', 'o', 'v', StaffRole.OWNER, act, 's-1'))).toMatchObject({
    sid: 's-1',
    v: 1,
  })
  expect(verifyAccessToken(generateImpersonationAccessToken('sa', 'o', 'v', StaffRole.OWNER, act))).not.toHaveProperty('sid')
})
