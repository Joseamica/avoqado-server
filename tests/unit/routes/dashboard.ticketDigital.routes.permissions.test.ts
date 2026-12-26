/**
 * hz:828283a6:D2 · Mandar el ticket digital desde el panel pedía el permiso de reembolsar: al mesero le fallaba, aunque desde la tablet
 * sí puede. Founder (25-dic): quien ve el pago manda su ticket, igual que en la tablet.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, evaluatePermissionList } from '@/lib/permissions'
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
  it.each([
    [StaffRole.WAITER, true],
    [StaffRole.CASHIER, true],
    [StaffRole.MANAGER, true],
    [StaffRole.ADMIN, true],
    [StaffRole.OWNER, true],
    // No ven los pagos: siguen sin poder.
    [StaffRole.KITCHEN, false],
    [StaffRole.HOST, false],
  ])('de fábrica, %s puede = %s', (rol, puede) => {
    expect(evaluatePermissionList(DEFAULT_PERMISSIONS[rol], delPanel())).toBe(puede)
  })

  it.each(['send-email', 'send-whatsapp'])('pide lo mismo que la tablet (%s)', envio => {
    expect(delPanel()).toBe(permisoDe(mobileRouter, `/venues/:venueId/receipts/${envio}`))
  })
})
