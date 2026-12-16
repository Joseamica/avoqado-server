/** hz:ffa5d034:D6 — POST /mobile/venues/:venueId/comandas/canceladas: qué renglones de una comanda pendiente ya se cancelaron. */
jest.mock('@/services/mobile/comandaCancelada.mobile.service', () => ({ llavesCanceladas: jest.fn() }))

import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { hasPermission } from '@/lib/permissions'
import { comandasCanceladas } from '@/controllers/mobile/order.mobile.controller'
import { comandaCanceladaSchema } from '@/schemas/mobile/comandaCancelada.mobile.schema'
import { llavesCanceladas } from '@/services/mobile/comandaCancelada.mobile.service'

const ruta = (mobileRouter as any).stack.find(
  (l: any) => l.route?.path === '/venues/:venueId/comandas/canceladas' && l.route.methods.post,
)

describe('comandas canceladas', () => {
  it('con sesión y orders:read, que ya trae quien manda comandas', () => {
    const h = ruta.route.stack.map((l: any) => l.handle)
    expect(h[0]).toBe(authenticateTokenMiddleware)
    expect(h.map((x: any) => x.requiredPermission).filter(Boolean)).toEqual(['orders:read'])
    for (const role of [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.MANAGER]) {
      expect(hasPermission(role, null, 'orders:read')).toBe(true)
    }
  })

  it('la lista tiene tope y no va vacía', () => {
    const con = (llaves: unknown) => comandaCanceladaSchema.safeParse({ params: { venueId: 'v' }, body: { llaves } }).success
    expect(con(['sync:r:0'])).toBe(true)
    expect(con([])).toBe(false)
    expect(con(undefined)).toBe(false)
    expect(con(Array(301).fill('sync:r:0'))).toBe(false)
    expect(con(['x'.repeat(201)])).toBe(false)
  })

  it('contesta las canceladas del negocio de la ruta', async () => {
    ;(llavesCanceladas as jest.Mock).mockResolvedValue(['sync:r:0'])
    const res = { json: jest.fn() }
    const next = jest.fn()
    await comandasCanceladas({ params: { venueId: 'v1' }, body: { llaves: ['sync:r:0', 'sync:r:1'] } } as any, res as any, next)
    expect(next).not.toHaveBeenCalled()
    expect(llavesCanceladas).toHaveBeenCalledWith('v1', ['sync:r:0', 'sync:r:1'])
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { canceladas: ['sync:r:0'] } })
  })
})
