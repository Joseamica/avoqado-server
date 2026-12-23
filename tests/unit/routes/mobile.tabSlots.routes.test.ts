/**
 * POST /mobile/venues/:venueId/tab-slots/ensure: auth, plan TABLE_SERVICE y permiso tables:update, o el PIN del gerente atado a la cuenta
 * que se va a abrir (hz:1c2e2347:D7). Lo que contesta con él se prueba en `permisos/mesasConPin.integration.test.ts`.
 */
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: (code: string) => Object.assign((_q: any, _s: any, next: any) => next(), { featureCode: code }),
}))

import mobileRouter from '@/routes/mobile.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import * as tableMobileController from '@/controllers/mobile/table.mobile.controller'

describe('POST /venues/:venueId/tab-slots/ensure', () => {
  const layer: any = (mobileRouter as any).stack.find(
    (l: any) => l.route?.path === '/venues/:venueId/tab-slots/ensure' && l.route.methods.post,
  )

  it('está registrada', () => {
    expect(layer).toBeDefined()
  })

  it('pide sesión, TABLE_SERVICE y tables:update, y llama al controller de reabasto', () => {
    const handlers = layer.route.stack.map((l: any) => l.handle)
    expect(handlers).toContain(authenticateTokenMiddleware)
    expect(handlers.find((h: any) => h.featureCode)?.featureCode).toBe('TABLE_SERVICE')
    expect(handlers.find((h: any) => h.requiredPermissions)?.requiredPermissions).toEqual(['tables:update'])
    expect(handlers[handlers.length - 1]).toBe(tableMobileController.ensureTabSlots)
  })
})
