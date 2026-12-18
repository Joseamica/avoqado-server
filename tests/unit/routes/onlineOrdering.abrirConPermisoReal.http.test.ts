// tests/unit/routes/onlineOrdering.abrirConPermisoReal.http.test.ts
/**
 * hz:1c2e2347:D4 (Codex r2 #4): abrir un pagado en línea («Abrir y cobrar») COBRA la tarjeta apartada, así que pide `orders:update`
 * (la ruta) y `payments:create` (el controlador). Aquí corre TODO el camino por HTTP, por la ruta de la TPV y la del POS, con el
 * `checkPermission` REAL sobre el Prisma mockeado (rol en `staffVenue`, lista exacta en `venueRolePermission`). Sólo se sueltan la
 * sesión y el plan, y la captura queda espiada (si se llama, se cobraría).
 */
import express from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { listaExacta } from '@tests/__helpers__/listaExacta'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: 'staff1', venueId: 'v1' }
    next()
  },
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  __esModule: true,
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))
const mockCapturar = jest.fn()
jest.mock('@/services/online-ordering/card/capture.service', () => ({
  __esModule: true,
  acceptCardOnlineOrder: (...a: unknown[]) => mockCapturar(...a),
}))

import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'

const sesion = (req: any, _res: any, next: any) => {
  req.authContext = { userId: 'staff1', venueId: 'v1' }
  next()
}
const app = express()
app.use(express.json())
app.use('/m/venues/:venueId/online-orders', sesion, mobileRouter)
app.use('/t/venues/:venueId/online-orders', sesion, tpvRouter)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

const RUTAS = [
  ['TPV', '/t/venues/v1/online-orders/ord1/accept'],
  ['POS', '/m/venues/v1/online-orders/ord1/accept'],
] as const
const ABRIR = { abrirPagadoEnLinea: true }
const enElNegocio = (role: string) => ({ role, active: true, permissionSetId: null, permissionSet: null })

beforeEach(() => {
  mockCapturar.mockReset()
  mockCapturar.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: '2026-12-18T18:15:00.000Z' })
  // El pedido es de tarjeta en «Nadie» (los conteos de `acceptOnlineOrder`).
  prismaMock.onlineOrder.count.mockResolvedValue(1 as any)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
})
afterAll(() => {
  prismaMock.onlineOrder.count.mockReset()
  prismaMock.venueRolePermission.findUnique.mockReset()
  prismaMock.staff.findUnique.mockReset()
})

describe.each(RUTAS)('hz:1c2e2347:D4 · «Abrir y cobrar» con el permiso real, ruta de la %s', (_app, ruta) => {
  it('cocina de fábrica (mueve pedidos, no cobra) ⇒ 403 payments:create y no se cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    const r = await request(app).post(ruta).send(ABRIR)
    expect(r.status).toBe(403)
    expect(r.body).toEqual(expect.objectContaining({ required: 'payments:create' }))
    expect(mockCapturar).not.toHaveBeenCalled()
  })

  it('anfitrión (ni mueve pedidos) ⇒ 403 orders:update en la ruta y no se cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('HOST') as any)
    const r = await request(app).post(ruta).send(ABRIR)
    expect(r.status).toBe(403)
    expect(r.body).toEqual(expect.objectContaining({ required: 'orders:update' }))
    expect(mockCapturar).not.toHaveBeenCalled()
  })

  it('cajera a la que el dueño le quitó payments:create (lista exacta) ⇒ 403 y no se cobra', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
    const fabrica = listaExacta('CASHIER', [])
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({
      ...fabrica,
      exactPermissions: fabrica.exactPermissions.filter(p => p !== 'payments:create'),
    } as any)
    const r = await request(app).post(ruta).send(ABRIR)
    expect(r.status).toBe(403)
    expect(r.body).toEqual(expect.objectContaining({ required: 'payments:create' }))
    expect(mockCapturar).not.toHaveBeenCalled()
  })

  it('cajera de fábrica abre y cobra; cocina con payments:create agregado también', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('CASHIER') as any)
    expect((await request(app).post(ruta).send(ABRIR)).status).toBe(200)
    expect(mockCapturar).toHaveBeenCalledTimes(1)
    prismaMock.staffVenue.findUnique.mockResolvedValue(enElNegocio('KITCHEN') as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(listaExacta('KITCHEN', ['payments:create']) as any)
    expect((await request(app).post(ruta).send(ABRIR)).status).toBe(200)
    expect(mockCapturar).toHaveBeenCalledTimes(2)
  })
})
