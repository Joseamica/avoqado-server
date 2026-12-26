// hz:866db0a4:D5: cerrar un rebote «en efectivo» saca billetes por un cobro que fue con tarjeta: pide lo mismo en un pedido en línea y en una liga.
jest.mock('@/middlewares/checkPermission.middleware', () => {
  const real = jest.requireActual('@/middlewares/checkPermission.middleware')
  return { ...real, checkPermission: (permiso: string) => (_req: unknown, res: { pidio: (p: string) => void }) => res.pidio(permiso) }
})
import { permisoParaCerrarUnRebote } from '@/middlewares/permisoDeReembolso.middleware'
import dashboardRouter from '@/routes/dashboard.routes'
import onlineOrderingRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'

it.each([
  ['CASH', 'payments:refund-to-cash'],
  ['BANK_TRANSFER', 'payments:refund'],
  ['STRIPE', 'payments:refund'],
  [undefined, 'payments:refund'],
])('%s pide %s, una sola vez', (method, permiso) => {
  const pidio = jest.fn()
  permisoParaCerrarUnRebote({ body: { method } } as never, { pidio } as never, jest.fn())
  expect(pidio.mock.calls).toEqual([[permiso]])
})

it.each([
  ['liga de pago', dashboardRouter, '/venues/:venueId/payments/:paymentId/card-refunds/:cardRefundId/resolve'],
  ['pedido en línea', onlineOrderingRouter, '/orders/:orderId/card-refund/:refundId/resolve'],
])('la ruta de %s lo usa', (_, router, path) => {
  const capa = (router as any).stack.find((l: any) => l.route?.path === path)
  expect(capa.route.stack.map((l: any) => l.handle)).toContain(permisoParaCerrarUnRebote)
})
