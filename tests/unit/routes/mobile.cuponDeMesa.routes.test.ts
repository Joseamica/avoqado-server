/**
 * hz:9520ac8a:D2 · «Cupón» en una cuenta de MESAS del POS (ANDROID/WINDOWS). Desde hz:3f9045b4:D2 un descuento con cupón ya no sale
 * en la lista: se da tecleando su código. Esta ruta lo pone en la cuenta abierta con el MISMO servicio de la TPV (`applyCouponCode`),
 * con los candados de Mesas (plan `TABLE_SERVICE`, dueño de la mesa) y el permiso de canjear un cupón del mismo POS (`coupons:redeem`,
 * el de «Validar cupón» de Cobrar).
 */
import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'
import tpvRouter from '@/routes/tpv.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { fabricaConcede } from '@/lib/permissions'
import * as discountTpvController from '@/controllers/tpv/discount.tpv.controller'

const RUTA = '/venues/:venueId/orders/:orderId/discounts/coupon'

function capas(router: any, method: string, path: string): any[] | undefined {
  for (const layer of router.stack ?? []) {
    if (!layer.route || layer.route.path !== path) continue
    const routeLayers: any[] = layer.route.stack ?? []
    if (routeLayers.some(rl => rl.method === method)) return routeLayers.map(rl => rl.handle)
  }
  return undefined
}
const permisos = (handlers: any[] | undefined) => (handlers ?? []).map(h => h?.requiredPermission).filter(Boolean)

describe('hz:9520ac8a:D2 · POST /mobile/.../orders/:orderId/discounts/coupon', () => {
  it('existe, exige sesión, «Editar órdenes» (como «Quitar») y `coupons:redeem` (el de «Validar cupón» de Cobrar), y termina en el controlador de la TPV', () => {
    const handlers = capas(mobileRouter, 'post', RUTA)
    expect(handlers).toBeDefined()
    expect(handlers).toContain(authenticateTokenMiddleware)
    expect(permisos(handlers)).toEqual(['orders:update', 'coupons:redeem'])
    // Codex r1 #7: quien lo pone lo puede quitar (la ruta de quitar pide «Editar órdenes»).
    expect(permisos(capas(mobileRouter, 'delete', '/venues/:venueId/orders/:orderId/discounts/:orderDiscountId'))).toContain(
      'orders:update',
    )
    expect(permisos(capas(mobileRouter, 'post', '/venues/:venueId/coupons/validate'))).toEqual(['coupons:redeem'])
    expect(handlers![handlers!.length - 1]).toBe(discountTpvController.applyCouponCode)
  })

  it('lleva los candados de Mesas: el plan de servicio de mesa y el dueño de la mesa', () => {
    // Los middlewares de fábrica son funciones anónimas: se reconocen por lo que hacen (el plan y el dueño de la mesa).
    const cuerpos = capas(mobileRouter, 'post', RUTA)!.map(h => String(h))
    expect(cuerpos.some(c => c.includes('venueHasFeatureAccess'))).toBe(true)
    expect(cuerpos.some(c => c.includes('isTableOwnershipEnforced'))).toBe(true)
  })

  it('de fábrica: mesero y cajero lo traen (lo mismo que ya pueden en Cobrar)', () => {
    for (const role of [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.MANAGER, StaffRole.OWNER])
      for (const p of ['coupons:redeem', 'orders:update']) expect(fabricaConcede(role, p)).toBe(true)
  })

  it('la ruta de la TPV pide lo suyo y además canjear cupones (hz:3f9045b4:D3); el descuento del catálogo de la mesa no cambia', () => {
    expect(permisos(capas(tpvRouter, 'post', RUTA))).toEqual(['discounts:apply', 'coupons:redeem'])
    expect(permisos(capas(mobileRouter, 'post', '/venues/:venueId/orders/:orderId/discounts'))).toEqual([
      'orders:update',
      'discounts:apply',
    ])
  })
})
