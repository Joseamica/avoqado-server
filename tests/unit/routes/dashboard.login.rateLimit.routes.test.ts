/**
 * El tope de «Iniciar sesión» del panel cuenta por persona: el mismo correo, escrito como sea, gasta el mismo cupo.
 * `dashboard.routes.ts` y su límite son los reales; sólo se cambia quién comprueba la contraseña.
 */
import express from 'express'
import request from 'supertest'
import { AuthenticationError } from '@/errors/AppError'

jest.mock('@/services/dashboard/auth.service', () => ({
  ...jest.requireActual('@/services/dashboard/auth.service'),
  loginStaff: jest.fn(async () => {
    throw new AuthenticationError('Correo o contraseña incorrectos')
  }),
}))

import dashboardRoutes from '@/routes/dashboard.routes'

const app = express()
app.use(express.json())
app.use('/api/v1/dashboard', dashboardRoutes)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err.statusCode ?? 500).json({ message: err.message })
})

const entrar = (email: string) => request(app).post('/api/v1/dashboard/auth/login').send({ email, password: 'equivocada' })
const cupo = (r: request.Response) => Number(r.headers['ratelimit-remaining'])

it('el mismo correo con otras mayúsculas gasta el mismo cupo', async () => {
  const primero = await entrar('persona@negocio.mx')
  expect(primero.status).toBe(401)
  const total = Number(primero.headers['ratelimit-limit'])
  expect(cupo(primero)).toBe(total - 1)

  expect(cupo(await entrar('Persona@negocio.mx'))).toBe(total - 2)
  expect(cupo(await entrar('PERSONA@NEGOCIO.MX'))).toBe(total - 3)
})

it('al acabarse el cupo, ninguna forma de escribirlo entra; otro correo sí', async () => {
  let ultimo = await entrar('otra@negocio.mx')
  while (cupo(ultimo) > 0) ultimo = await entrar('otra@negocio.mx')

  expect((await entrar('OTRA@negocio.mx')).status).toBe(429)
  expect((await entrar('distinta@negocio.mx')).status).toBe(401)
})
