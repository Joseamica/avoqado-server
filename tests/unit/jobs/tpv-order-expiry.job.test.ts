/** Cada 6 horas también se revisan los pedidos pagados que esperan salir (hz:7ec64f51:D2). */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { terminalOrder: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), findMany: jest.fn().mockResolvedValue([]) } },
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })) }))
const revisar = jest.fn()
jest.mock('@/services/dashboard/terminalOrder/puedeSalir', () => ({ revisarPagadosSinEnviar: (...a: unknown[]) => revisar(...a) }))

import prisma from '@/utils/prismaClient'
import { TpvOrderExpiryJob } from '@/jobs/tpv-order-expiry.job'

it('manda a revisar sólo lo pagado que no ha salido, del más viejo al más nuevo y con tope', async () => {
  const db = prisma as any
  const pedido = { id: 'ord_1' }
  db.terminalOrder.findMany.mockImplementation(async ({ where }: any) => (where.paymentStatus === 'PAID' ? [pedido] : []))
  await new TpvOrderExpiryJob().runOnce()
  expect(db.terminalOrder.findMany).toHaveBeenCalledWith({
    where: { paymentStatus: 'PAID', fulfillmentStatus: { in: ['AWAITING_SERIALS', 'SERIALS_ASSIGNED'] } },
    orderBy: { createdAt: 'asc' },
    take: 200,
  })
  expect(revisar).toHaveBeenCalledWith([pedido])
})
