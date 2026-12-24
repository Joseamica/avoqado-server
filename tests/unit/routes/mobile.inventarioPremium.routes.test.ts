/**
 * hz:76b83345:D2: conteos, órdenes de compra y traslados del POS piden el MISMO plan que el panel (`INVENTORY_TRACKING`,
 * Premium; decisión del 29-sep-2026: contar piezas es de todos, estas tres no). Antes sólo pedían permiso y el candado vivía
 * nada más en la pantalla de las apps. Siguen sin plan, a propósito:
 * - leer: las apps dibujan la sección borrosa detrás de su aviso de Premium, y un 403 ahí le abre al iPad una ventana de error;
 * - guardar el avance o descartar un conteo ya abierto: no mueve existencias y la app lo manda sola al volver la red.
 * Recorre TODAS las rutas de esas tres familias: una nueva que escriba sin candado hace fallar esta prueba.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => {
  const real = jest.requireActual('@/middlewares/checkFeatureAccess.middleware')
  return { ...real, checkFeatureAccess: (featureCode: string) => Object.assign(real.checkFeatureAccess(featureCode), { featureCode }) }
})

import mobileRouter from '@/routes/mobile.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'

const FAMILIA = /^\/venues\/:venueId\/(inventory\/stock-counts|purchase-orders|transfers)(\/|$)/
const rutas = (mobileRouter as any).stack
  .filter((capa: any) => capa.route)
  .map((capa: any) => ({
    nombre: `${Object.keys(capa.route.methods).join(',').toUpperCase()} ${capa.route.path}`,
    path: capa.route.path as string,
    pasos: capa.route.stack.map((paso: any) => paso.handle),
  }))
const planDe = (pasos: any[]) => pasos.map(p => p.featureCode).filter(Boolean)

describe('hz:76b83345:D2 · inventario avanzado del POS: el mismo plan que el panel', () => {
  const familia = rutas.filter((r: any) => FAMILIA.test(r.path))
  const CONTEO_YA_ABIERTO = [
    'PUT /venues/:venueId/inventory/stock-counts/:countId',
    'POST /venues/:venueId/inventory/stock-counts/:countId/cancel',
  ]
  const sinPlan = familia.filter((r: any) => r.nombre.startsWith('GET ') || CONTEO_YA_ABIERTO.includes(r.nombre))
  const conPlan = familia.filter((r: any) => !sinPlan.includes(r))

  it('están las 17: 8 piden plan, 7 leen y 2 son de un conteo ya abierto', () => {
    expect([conPlan.length, sinPlan.length]).toEqual([8, 9])
  })

  it.each(sinPlan.map((r: any) => [r.nombre, r.pasos]))('%s: no pide plan', (_nombre, pasos: any) => {
    expect(planDe(pasos)).toEqual([])
  })

  it.each(conPlan.map((r: any) => [r.nombre, r.pasos]))('🔴 %s: sesión, plan y permiso, en ese orden', (_nombre, pasos: any) => {
    expect(planDe(pasos)).toEqual(['INVENTORY_TRACKING'])
    const plan = pasos.findIndex((p: any) => p.featureCode)
    expect(pasos.indexOf(authenticateTokenMiddleware)).toBe(plan - 1)
    // Antes del permiso: un «no» del plan no gasta el PIN del gerente.
    expect(pasos.findIndex((p: any) => typeof p.requiredPermission === 'string')).toBe(plan + 1)
  })

  it.each(['/venues/:venueId/inventory/stock-overview', '/venues/:venueId/inventory/raw-materials', '/venues/:venueId/suppliers'])(
    '%s sigue siendo de todos los planes (la pestaña «Existencias» los usa)',
    path => {
      const ruta = rutas.find((r: any) => r.path === path)
      expect(ruta).toBeDefined()
      expect(planDe(ruta.pasos)).toEqual([])
    },
  )
})
