/**
 * hz:76b83345:D8: Inventario › «Modificadores» pide el MISMO plan que el resto de Inventario del panel (`INVENTORY_TRACKING`). Sus
 * rutas viven fuera de `inventory.routes.ts`, así que no heredaban su candado y un negocio Gratis veía el reporte.
 * Recorre TODAS las de la familia: una nueva sin candado hace fallar esta prueba.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => {
  const real = jest.requireActual('@/middlewares/checkFeatureAccess.middleware')
  return { ...real, checkFeatureAccess: (featureCode: string) => Object.assign(real.checkFeatureAccess(featureCode), { featureCode }) }
})

import dashboardRouter from '@/routes/dashboard.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'

const familia = (dashboardRouter as any).stack
  .filter((capa: any) => capa.route?.path.startsWith('/venues/:venueId/modifiers/inventory/'))
  .map((capa: any) => ({ path: capa.route.path as string, pasos: capa.route.stack.map((paso: any) => paso.handle) as any[] }))

describe('hz:76b83345:D8 · Inventario › «Modificadores»: el mismo plan que el resto de Inventario', () => {
  it('están las 4', () => {
    expect(familia.map((r: any) => r.path.split('/').pop()).sort()).toEqual(['list', 'low-stock', 'summary', 'usage'])
  })

  it.each(familia as { path: string; pasos: any[] }[])('🔴 $path: sesión, plan y permiso, en ese orden', ({ pasos }) => {
    expect(pasos.map(p => p.featureCode).filter(Boolean)).toEqual(['INVENTORY_TRACKING'])
    const plan = pasos.findIndex(p => p.featureCode)
    expect(pasos.indexOf(authenticateTokenMiddleware)).toBe(plan - 1)
    expect(pasos.findIndex(p => p.requiredPermission === 'inventory:read')).toBe(plan + 1)
  })
})
