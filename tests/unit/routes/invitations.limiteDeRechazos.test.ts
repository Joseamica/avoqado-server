/** hz:99e19f75:D13 — la liga de invitación es pública: 20 rechazos por red cada 15 minutos, y las aceptaciones buenas no cuentan. */
import express from 'express'
import request from 'supertest'

const mockAceptar = jest.fn()
jest.mock('../../../src/controllers/invitation.controller', () => ({
  getInvitationByToken: jest.fn(),
  acceptInvitation: (req: any, res: any) => res.status(mockAceptar(req)).json({}),
}))
jest.mock('../../../src/middlewares/autenticacionOpcional.middleware', () => ({
  autenticacionOpcional: (_req: any, _res: any, next: any) => next(),
}))

function app() {
  const antes = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let router: any
  jest.isolateModules(() => {
    router = require('../../../src/routes/invitations.routes').default
  })
  process.env.NODE_ENV = antes
  return express().use(express.json()).use('/invitations', router)
}
const aceptar = (a: express.Express, ip: string) =>
  request(a).post('/invitations/cmy1spcnz0000wah9s0u0nsna/accept').set('cf-connecting-ip', ip).send({ password: 'Zorro-verde-42' })

it('🔴 al rechazo 21 contesta 429 en JSON y en español, sin llegar a comparar nada; otra red sigue entrando', async () => {
  const a = app()
  mockAceptar.mockReturnValue(401)
  for (let i = 0; i < 20; i++) expect((await aceptar(a, '1.1.1.1')).status).toBe(401)
  mockAceptar.mockClear()

  const r = await aceptar(a, '1.1.1.1')
  expect(r.status).toBe(429)
  expect(r.body).toMatchObject({ code: 'DEMASIADOS_INTENTOS', message: expect.stringMatching(/Espera 15 minutos/) })
  expect(mockAceptar).not.toHaveBeenCalled()
  expect((await aceptar(a, '2.2.2.2')).status).toBe(401)
})

it('un equipo de 30 personas acepta desde el mismo WiFi sin toparse con el límite', async () => {
  const a = app()
  mockAceptar.mockReturnValue(200)
  for (let i = 0; i < 30; i++) expect((await aceptar(a, '3.3.3.3')).status).toBe(200)
})
