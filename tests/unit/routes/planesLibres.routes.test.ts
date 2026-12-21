/**
 * Planes libres C4 (revisión #10): el multer de «Ya te pagué» acota los campos de texto, no sólo el archivo.
 * El permiso y el controlador se simulan: aquí sólo importa qué deja pasar la lectura del multipart.
 */
import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'

jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))
jest.mock('@/controllers/dashboard/planesLibres.controller', () => ({
  instruir: jest.fn(),
  intentos: jest.fn(),
  avisar: (req: Request, res: Response) => res.status(201).json({ campos: Object.keys(req.body), tipo: req.file?.mimetype }),
}))

import router from '@/routes/dashboard/planesLibres.routes'

const app = express()
app.use('/venues/:venueId/plan/transferencia', router)
app.use((err: { statusCode?: number; code?: string; message: string }, _req: Request, res: Response, _next: NextFunction) =>
  res.status(err.statusCode ?? 500).json({ code: err.code, message: err.message }),
)

const CAMPOS = {
  clientKey: 'clave-del-aviso-0001',
  intentoId: '',
  montoCents: '115884',
  banco: 'Banco',
  cuentaOrigen: '1234',
  fechaOperacion: '2026-11-30',
}
const aviso = (extra: Record<string, string> = {}) => {
  let r = request(app).post('/venues/cvenue000000000000000000a/plan/transferencia/aviso')
  for (const [k, v] of Object.entries({ ...CAMPOS, ...extra })) r = r.field(k, v)
  return r.attach('comprobante', Buffer.from('RIFF0000WEBP'), { filename: 'c.webp', contentType: 'image/webp' })
}

describe('POST /aviso · límites del multipart', () => {
  it('el aviso normal (6 campos y un WEBP) llega al controlador', async () => {
    const r = await aviso()
    expect(r.status).toBe(201)
    expect(r.body).toEqual({ campos: Object.keys(CAMPOS), tipo: 'image/webp' })
  })

  it('con campos de más: 400 COMPROBANTE_INVALIDO y no llega al controlador', async () => {
    const extra = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x${i}`, 'y']))
    const r = await aviso(extra)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('COMPROBANTE_INVALIDO')
  })

  it('con un campo de texto enorme: 400 COMPROBANTE_INVALIDO y no llega al controlador', async () => {
    const r = await aviso({ banco: 'x'.repeat(5000) })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('COMPROBANTE_INVALIDO')
  })
})
