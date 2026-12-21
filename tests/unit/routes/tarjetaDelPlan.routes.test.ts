/**
 * Planes libres E4: las cuatro rutas de la tarjeta guardada para el día que vence el plan. Cada una pide
 * `billing:subscriptions:manage`; revisan la forma en español y pasan al servicio la sucursal de la URL y quien la pide.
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
const m = { preparar: jest.fn(), aplicar: jest.fn(), quitar: jest.fn(), intervalo: jest.fn() }
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({
  prepararTarjeta: (...a: unknown[]) => m.preparar(...a),
  aplicarTarjeta: (...a: unknown[]) => m.aplicar(...a),
  quitarTarjeta: (...a: unknown[]) => m.quitar(...a),
  cambiarIntervalo: (...a: unknown[]) => m.intervalo(...a),
  // Ola r12 (B): el freno «apagado y sin contrato v2» lo prueba `rutasNuevasApagadas.http.integration.test.ts`; aquí deja pasar.
  soloConAlgoV2SiEstaApagado: async () => undefined,
}))

import router from '@/routes/dashboard/tarjetaDelPlan.routes'

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  ;(req as any).authContext = { userId: 'staff_1' }
  next()
})
app.use('/venues/:venueId/plan/tarjeta', router)
app.use((err: { statusCode?: number; code?: string; message: string }, _req: Request, res: Response, _next: NextFunction) =>
  res.status(err.statusCode ?? 500).json({ code: err.code, message: err.message }),
)
const V = 'cvenue000000000000000000a'
const URL = `/venues/${V}/plan/tarjeta`

beforeEach(() => {
  permisos.length = 0
  Object.values(m).forEach(f => f.mockReset().mockResolvedValue({ ok: true }))
})

it('preparar, confirmar, quitar y cambiar el intervalo: cada una con el permiso, la sucursal de la URL y quien la pide', async () => {
  expect((await request(app).post(`${URL}/preparar`).send({ planId: ' PRO ', intervalo: 'MONTHLY' })).status).toBe(201)
  expect(m.preparar).toHaveBeenCalledWith(V, 'staff_1', { planId: 'PRO', intervalo: 'MONTHLY' })
  expect((await request(app).post(`${URL}/confirmar`).send({ setupIntentId: 'seti_123abc' })).status).toBe(200)
  expect(m.aplicar).toHaveBeenCalledWith('seti_123abc', V)
  // Sin cuerpo, como antes (apps y MCP viejos).
  expect((await request(app).delete(URL)).status).toBe(200)
  expect(m.quitar).toHaveBeenLastCalledWith(V, 'staff_1', {})
  // B2-S2: la obligación que vio la dueña y, al pasar a Gratis, quién se queda.
  const quitar = { obligacionId: 'cav_1', revision: 2, keepStaffVenueIds: ['sv_1', 'sv_2'] }
  expect((await request(app).delete(URL).send(quitar)).status).toBe(200)
  expect(m.quitar).toHaveBeenLastCalledWith(V, 'staff_1', quitar)
  const cambio = { intervalo: 'YEARLY', apunteId: 'cav_1', revision: 2 }
  expect((await request(app).post(`${URL}/intervalo`).send(cambio)).status).toBe(200)
  expect(m.intervalo).toHaveBeenCalledWith(V, 'staff_1', cambio)
  expect(permisos).toEqual(Array(5).fill('billing:subscriptions:manage'))
})

it('una forma mala → 400 TARJETA_INVALIDA en español, sin llamar al servicio', async () => {
  const malos: [string, object][] = [
    ['preparar', { planId: 'PRO', intervalo: 'WEEKLY' }],
    ['preparar', { planId: 'PRO', intervalo: 'MONTHLY', importeCents: 1 }],
    ['confirmar', { setupIntentId: 'pi_123' }],
    ['confirmar', {}],
    ['intervalo', { intervalo: 'DIARIO', apunteId: 'cav_1', revision: 1 }],
    // Ola r6 (C): sin el apunte y la revisión que vio, no se cambia nada.
    ['intervalo', { intervalo: 'YEARLY' }],
    ['intervalo', { intervalo: 'YEARLY', apunteId: 'cav_1' }],
    ['intervalo', { intervalo: 'YEARLY', apunteId: 'cav_1', revision: -1 }],
  ]
  for (const [ruta, cuerpo] of malos) {
    const r = await request(app).post(`${URL}/${ruta}`).send(cuerpo)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('TARJETA_INVALIDA')
    expect(r.body.message).toMatch(/^Revisa lo que mandaste/)
  }
  expect(m.preparar).not.toHaveBeenCalled()
  expect(m.aplicar).not.toHaveBeenCalled()
  expect(m.intervalo).not.toHaveBeenCalled()
  // B2-S2: el id sin su revisión (o al revés), un campo que no se conoce o una selección mala no quitan nada.
  for (const cuerpo of [
    { obligacionId: 'cav_1' },
    { revision: 2 },
    { obligacionId: 'cav_1', revision: -1 },
    { obligacionId: 'cav_1', revision: 2, motivo: 'x' },
    { keepStaffVenueIds: [''] },
  ]) {
    const r = await request(app).delete(URL).send(cuerpo)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('TARJETA_INVALIDA')
  }
  expect(m.quitar).not.toHaveBeenCalled()
})
