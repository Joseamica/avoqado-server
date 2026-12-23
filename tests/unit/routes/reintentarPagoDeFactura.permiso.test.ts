/**
 * hz:11b514ad:D1: «Reintentar pago» de una factura vencida COBRA la tarjeta guardada del negocio. Un permiso de «Ver…» no puede
 * cobrar: pide «Gestionar suscripciones», el mismo que «Pagar ahora» en «Tu plan». Antes pedía `billing:history:read`, y al abrir
 * «Plan y facturación» por permiso un GERENTE con «Ver historial» habría podido cobrar. La vista previa de bajar de plan trae nombre,
 * correo y puesto del personal para elegir quién se queda: también pide «Gestionar».
 *
 * Se corre la cadena REAL de la ruta montada en `dashboard.routes` (validación y controlador), con la sesión fingida y el permiso
 * evaluado con la lista exacta del puesto (`evaluatePermissionList`) contra el permiso que la ruta declara (Codex código r1 #2).
 */
import express from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'

const mockRetry = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  retryInvoicePayment: (...a: unknown[]) => mockRetry(...a),
}))

import dashboardRouter from '@/routes/dashboard.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { evaluatePermissionList } from '@/lib/permissions'

const RUTA = '/venues/:venueId/invoices/:invoiceId/retry'

function capa(path: string, method: string) {
  const layer = (dashboardRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method])
  expect(layer).toBeDefined()
  return layer.route.stack.map((l: any) => l.handle) as any[]
}

/** La ruta real, con la sesión de un puesto cuya lista exacta es `lista`. */
function appCon(lista: string[]) {
  const handlers = capa(RUTA, 'post')
  const app = express()
  app.use(express.json())
  app.post(
    RUTA,
    ...handlers.map(h => {
      if (h === authenticateTokenMiddleware)
        return (req: any, _res: any, next: any) => {
          req.authContext = { userId: 'gerente', venueId: 'v1', role: 'MANAGER' }
          next()
        }
      if (h.requiredPermission)
        return (_req: any, res: any, next: any) =>
          evaluatePermissionList(lista, h.requiredPermission) ? next() : res.status(403).json({ required: h.requiredPermission })
      return h
    }),
  )
  app.use((e: any, _req: any, res: any, _next: any) => res.status(e.statusCode ?? 500).json({ message: e.message }))
  return app
}

beforeEach(() => {
  mockRetry.mockReset().mockResolvedValue({ id: 'in_1', status: 'paid', amount_due: 99900 })
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', stripeCustomerId: 'cus_1' } as any)
})

describe('POST /venues/:venueId/invoices/:invoiceId/retry', () => {
  it('declara «Gestionar suscripciones», no un permiso de ver', () => {
    const handlers = capa(RUTA, 'post')
    expect(handlers).toContain(authenticateTokenMiddleware)
    expect(handlers.find(h => h.requiredPermission)?.requiredPermission).toBe('billing:subscriptions:manage')
  })

  it('🔴 un GERENTE con «Ver historial» recibe 403 y NO se cobra nada', async () => {
    const res = await request(appCon(['billing:read', 'billing:history:read']))
      .post('/venues/v1/invoices/in_1/retry')
      .send({})
    expect(res.status).toBe(403)
    expect(mockRetry).not.toHaveBeenCalled()
  })

  it('con «Gestionar suscripciones» sí reintenta, contra el cliente de Stripe de ESE negocio', async () => {
    const res = await request(appCon(['billing:read', 'billing:history:read', 'billing:subscriptions:manage']))
      .post('/venues/v1/invoices/in_1/retry')
      .send({})
    expect(res.status).toBe(200)
    expect(mockRetry).toHaveBeenCalledWith('in_1', 'cus_1')
  })
})

describe('GET /venues/:venueId/plan/downgrade-preview', () => {
  it('declara «Gestionar suscripciones» (trae nombres y correos del personal)', () => {
    const handlers = capa('/venues/:venueId/plan/downgrade-preview', 'get')
    expect(handlers.find(h => h.requiredPermission)?.requiredPermission).toBe('billing:subscriptions:manage')
  })
})
