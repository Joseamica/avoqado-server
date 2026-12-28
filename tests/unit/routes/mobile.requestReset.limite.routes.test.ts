/**
 * hz:3171ad3c:D1: `POST /mobile/auth/request-reset` lleva el mismo tope por correo que el panel (la MISMA instancia).
 * Va por el router real. Cada prueba usa sus propios correos porque el contador vive en memoria todo el archivo.
 */
import express from 'express'
import request from 'supertest'

const requestPasswordReset = jest.fn()
jest.mock('@/services/dashboard/auth.service', () => ({
  ...jest.requireActual('@/services/dashboard/auth.service'),
  requestPasswordReset: (...args: unknown[]) => requestPasswordReset(...args),
}))

import mobileRoutes from '@/routes/mobile.routes'
import { emailRateLimiter } from '@/middlewares/password-reset-rate-limit.middleware'

const app = express()
app.use(express.json())
app.use('/mobile', mobileRoutes)
// Como la ruta del panel: el mismo limitador, otra ruta.
app.post('/panel', emailRateLimiter, (_req, res) => res.status(200).json({ ok: true }))

const pedir = (body: object) => request(app).post('/mobile/auth/request-reset').send(body)

beforeEach(() => requestPasswordReset.mockReset().mockResolvedValue({ message: 'ok' }))

describe('POST /mobile/auth/request-reset: tope por correo', () => {
  it('tres del mismo correo pasan; la cuarta da 429 con su mensaje y no llega al servicio', async () => {
    for (let i = 0; i < 3; i++) expect((await pedir({ email: 'repetido@ejemplo.mx' })).status).toBe(200)
    const cuarta = await pedir({ email: 'repetido@ejemplo.mx' })

    expect(cuarta.status).toBe(429)
    expect(cuarta.body).toMatchObject({
      success: false,
      message: 'Has solicitado demasiados restablecimientos de contraseña. Por favor intenta de nuevo en 15 minutos.',
    })
    expect(requestPasswordReset).toHaveBeenCalledTimes(3)
  })

  it('el mismo correo con otras mayúsculas cuenta igual', async () => {
    for (const email of ['mayus@ejemplo.mx', 'Mayus@Ejemplo.mx', 'MAYUS@EJEMPLO.MX']) expect((await pedir({ email })).status).toBe(200)
    expect((await pedir({ email: 'mAyUs@ejemplo.mx' })).status).toBe(429)
    expect(requestPasswordReset).toHaveBeenCalledTimes(3)
  })

  it('no cuenta por IP: con un correo ya topado, otros 12 desde la misma IP pasan', async () => {
    for (let i = 0; i < 3; i++) await pedir({ email: 'topado@ejemplo.mx' })
    expect((await pedir({ email: 'topado@ejemplo.mx' })).status).toBe(429)
    for (let i = 1; i <= 12; i++) expect((await pedir({ email: `otro${i}@ejemplo.mx` })).status).toBe(200)
  })

  it('comparte el contador con el panel', async () => {
    const panel = () => request(app).post('/panel').send({ email: 'compartido@ejemplo.mx' })
    for (let i = 0; i < 2; i++) expect((await panel()).status).toBe(200)
    expect((await pedir({ email: 'compartido@ejemplo.mx' })).status).toBe(200)
    expect((await pedir({ email: 'compartido@ejemplo.mx' })).status).toBe(429)
    expect((await panel()).status).toBe(429)
  })

  it('sin correo sigue contestando su 400, también a la quinta', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await pedir({})
      expect(res.status).toBe(400)
      expect(res.body).toEqual({ success: false, message: 'Email es requerido' })
    }
    expect(requestPasswordReset).not.toHaveBeenCalled()
  })
})
