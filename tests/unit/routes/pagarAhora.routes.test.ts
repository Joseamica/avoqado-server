/**
 * Planes libres E8: la ruta de «Pagar ahora». Pide `billing:subscriptions:manage` (el mismo de las demás rutas del plan), revisa la
 * forma en español y pasa al servicio la sucursal de la URL, quien la pide y la llave de la pantalla; sus 409 pasan tal cual.
 */
import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { ConflictError } from '@/errors/AppError'

const permisos: string[] = []
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: (permiso: string) => (_req: unknown, _res: unknown, next: () => void) => {
    permisos.push(permiso)
    next()
  },
}))
const mockPagar = jest.fn()
// Ola r12 (B): el freno «apagado y sin contrato v2» lo prueba `rutasNuevasApagadas.http.integration.test.ts`; aquí deja pasar.
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({ soloConAlgoV2SiEstaApagado: async () => undefined }))
jest.mock('@/services/planesLibres/cobroAlVencer/pagarAhora.service', () => ({
  pagarAhora: (...a: unknown[]) => mockPagar(...a),
}))

import router from '@/routes/dashboard/pagarAhora.routes'

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  ;(req as any).authContext = { userId: 'staff_1' }
  next()
})
app.use('/venues/:venueId/plan/pagar-ahora', router)
app.use((err: { statusCode?: number; code?: string; message: string }, _req: Request, res: Response, _next: NextFunction) =>
  res.status(err.statusCode ?? 500).json({ code: err.code, message: err.message }),
)
const V = 'cvenue000000000000000000a'
const URL = `/venues/${V}/plan/pagar-ahora`

beforeEach(() => {
  permisos.length = 0
  mockPagar.mockReset().mockResolvedValue({ tipo: 'FACTURA', url: 'https://pay.stripe/in_1' })
})

it('con el permiso, la sucursal de la URL, quien la pide y la llave → lo que diga el servicio', async () => {
  const r = await request(app).post(URL).send({ clientKey: 'llave-de-la-pantalla-1' })
  expect(r.status).toBe(200)
  expect(r.body).toEqual({ success: true, data: { tipo: 'FACTURA', url: 'https://pay.stripe/in_1' } })
  expect(mockPagar).toHaveBeenCalledWith(V, 'staff_1', 'llave-de-la-pantalla-1')
  expect(permisos).toEqual(['billing:subscriptions:manage'])
})

it('una forma mala → 400 PAGAR_AHORA_INVALIDO en español, sin llamar al servicio', async () => {
  for (const cuerpo of [{}, { clientKey: 'corta' }, { clientKey: 'con espacios no' }, { clientKey: 'llave-valida-1', importe: 1 }]) {
    const r = await request(app).post(URL).send(cuerpo)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('PAGAR_AHORA_INVALIDO')
    expect(r.body.message).toMatch(/^Revisa lo que mandaste/)
  }
  expect(mockPagar).not.toHaveBeenCalled()
})

it('fuera de sus 3 días → el 409 FUERA_DE_PLAZO del servicio, con qué hacer', async () => {
  mockPagar.mockRejectedValue(
    new ConflictError('Ya pasaron los 3 días para pagar tu plan. Para pagarlo, usa «Pagar con tarjeta» en Tu plan.', 'FUERA_DE_PLAZO'),
  )
  const r = await request(app).post(URL).send({ clientKey: 'llave-dia-4-xx' })
  expect(r.status).toBe(409)
  expect(r.body).toEqual({ code: 'FUERA_DE_PLAZO', message: expect.stringMatching(/Pagar con tarjeta/) })
})
