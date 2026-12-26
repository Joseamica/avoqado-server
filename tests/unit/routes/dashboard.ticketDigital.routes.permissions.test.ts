/**
 * hz:828283a6:D2 · Mandar el ticket digital desde el panel pedía el permiso de reembolsar: al mesero le fallaba, aunque desde la tablet
 * sí puede. Founder (25-dic): quien ve el pago manda su ticket, igual que en la tablet.
 */
import { StaffRole } from '@prisma/client'
import { hasPermission } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import dashboardRouter from '@/routes/dashboard.routes'
import mobileRouter from '@/routes/mobile.routes'

function permisoDe(router: unknown, path: string): string {
  const capa = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post)
  const pasos = capa.route.stack.map((l: any) => l.handle)
  expect(pasos).toContain(authenticateTokenMiddleware)
  return pasos.find((h: any) => h.requiredPermission)?.requiredPermission
}
const delPanel = () => permisoDe(dashboardRouter, '/venues/:venueId/payments/:paymentId/send-receipt')

describe('mandar el ticket digital desde el panel', () => {
  // Cocina, recepción y sólo lectura también ven los pagos de fábrica (ver pedidos lo incluye): por eso pueden.
  it.each(Object.values(StaffRole))('de fábrica, %s puede si puede ver el pago', rol => {
    const manda = hasPermission(rol, null, delPanel())
    expect(manda).toBe(hasPermission(rol, null, 'payments:read'))
    if (rol === StaffRole.WAITER) expect(manda).toBe(true)
  })

  it('a un puesto que el dueño dejó sin «Ver pagos y transacciones» se le niega', () => {
    const fila = { permissions: [], deniedPermissions: [], exactPermissions: ['orders:read'], exactSince: new Date() }
    expect(filaConcede(StaffRole.WAITER, fila, delPanel())).toBe(false)
  })

  it.each(['send-email', 'send-whatsapp'])('pide lo mismo que la tablet (%s)', envio => {
    expect(delPanel()).toBe(permisoDe(mobileRouter, `/venues/:venueId/receipts/${envio}`))
  })
})
