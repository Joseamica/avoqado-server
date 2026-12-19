/**
 * Planes libres E2: las dos rutas de «Pagar con tarjeta» un plan. Cada una pide `billing:subscriptions:manage`; la cotización revisa
 * la forma en español y pasa al servicio la sucursal de la URL y quien la pide; la aceptación es la de la compra híbrida.
 */
import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'

const permisos: string[] = []
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: (permiso: string) => (_req: unknown, _res: unknown, next: () => void) => {
    permisos.push(permiso)
    next()
  },
}))
const mockCotizar = jest.fn()
// Ola r12 (B): el freno «apagado y sin contrato v2» lo prueba `rutasNuevasApagadas.http.integration.test.ts`; aquí deja pasar.
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({ soloConAlgoV2SiEstaApagado: async () => undefined }))
jest.mock('@/services/planesLibres/compraDePlan.service', () => ({ cotizarPlan: (...a: unknown[]) => mockCotizar(...a) }))
jest.mock('@/controllers/hybridBilling.controller', () => ({
  accept: (req: Request, res: Response) => res.status(202).json({ aceptada: req.params.id, venueId: req.params.venueId }),
}))

import router from '@/routes/dashboard/compraDePlan.routes'

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  ;(req as any).authContext = { userId: 'staff_1' }
  next()
})
app.use('/venues/:venueId/plan/compra', router)
app.use((err: { statusCode?: number; code?: string; message: string }, _req: Request, res: Response, _next: NextFunction) =>
  res.status(err.statusCode ?? 500).json({ code: err.code, message: err.message }),
)
const URL = '/venues/cvenue000000000000000000a/plan/compra'

beforeEach(() => {
  permisos.length = 0
  mockCotizar.mockReset().mockResolvedValue({ id: 'quote', status: 'QUOTED' })
})

it('cotizar: 201 con la cotización; manda la sucursal de la URL, quien la pide y el cuerpo limpio', async () => {
  const r = await request(app).post(`${URL}/cotizar`).send({ planId: ' PRO ', intervalo: 'YEARLY', ligaToken: 'liga_123456' })
  expect(r.status).toBe(201)
  expect(r.body).toEqual({ success: true, data: { id: 'quote', status: 'QUOTED' } })
  expect(mockCotizar).toHaveBeenCalledWith('cvenue000000000000000000a', 'staff_1', {
    planId: 'PRO',
    intervalo: 'YEARLY',
    ligaToken: 'liga_123456',
  })
  expect(permisos).toEqual(['billing:subscriptions:manage'])
})

it('cotizar: un intervalo desconocido o un campo de más → 400 COMPRA_INVALIDA, sin llamar al servicio', async () => {
  for (const cuerpo of [{ planId: 'PRO', intervalo: 'WEEKLY' }, { planId: 'PRO', intervalo: 'MONTHLY', precio: 1 }, {}]) {
    const r = await request(app).post(`${URL}/cotizar`).send(cuerpo)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('COMPRA_INVALIDA')
  }
  expect(mockCotizar).not.toHaveBeenCalled()
})

it('aceptar: la aceptación de la compra híbrida, con el mismo permiso', async () => {
  const r = await request(app)
    .post(`${URL}/q1/aceptar`)
    .send({ quoteHash: 'a'.repeat(64), clientKey: 'clave-1234' })
  expect(r.status).toBe(202)
  expect(r.body).toEqual({ aceptada: 'q1', venueId: 'cvenue000000000000000000a' })
  expect(permisos).toEqual(['billing:subscriptions:manage'])
})
