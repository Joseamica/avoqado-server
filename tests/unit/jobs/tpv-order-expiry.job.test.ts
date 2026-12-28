/** Cada 6 horas también se revisan los pedidos pagados que esperan salir (hz:7ec64f51:D2). */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { terminalOrder: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), findMany: jest.fn().mockResolvedValue([]) } },
}))
const recordar = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTerminalOrderSpeiReminder: (...a: unknown[]) => recordar(...a) },
}))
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

// hz:7ec64f51:D11 — la tarea corre cada 6 h y su ventana es de 12 h: cada pedido cae en dos corridas y sólo debe llegar un correo.
describe('recordatorio SPEI', () => {
  const DIA = 24 * 60 * 60 * 1000
  const AHORA = new Date('2026-12-20T12:00:00.000Z')
  const pedidos = [
    { id: 'ord_3', createdAt: new Date(AHORA.getTime() - 3 * DIA), venue: { slug: 's' }, items: [] },
    { id: 'ord_3b', createdAt: new Date(AHORA.getTime() - 3 * DIA + 60_000), venue: { slug: 's' }, items: [] },
    { id: 'ord_7', createdAt: new Date(AHORA.getTime() - 7 * DIA), venue: { slug: 's' }, items: [] },
  ]

  beforeEach(() => {
    jest.useFakeTimers({ now: AHORA, doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'] })
    recordar.mockReset().mockResolvedValue(true)
    ;(prisma as any).terminalOrder.findMany.mockImplementation(async ({ where }: any) =>
      where.paymentStatus === 'AWAITING_PROOF'
        ? pedidos.filter(p => p.createdAt >= where.createdAt.gte && p.createdAt < where.createdAt.lt)
        : [],
    )
  })
  afterEach(() => jest.useRealTimers())

  const corrida = async () => {
    recordar.mockClear()
    const enviados: number = await (new TpvOrderExpiryJob() as any).sendSpeiReminders()
    return { enviados, mandados: recordar.mock.calls.map(([datos]) => datos) }
  }

  it('las dos corridas que lo alcanzan mandan lo mismo con la misma llave; otro pedido u otro día llevan otra', async () => {
    const primera = await corrida()
    expect(primera.mandados.map(d => d.idempotencyKey)).toEqual([
      'recordatorio-spei:ord_3:3',
      'recordatorio-spei:ord_3b:3',
      'recordatorio-spei:ord_7:7',
    ])
    jest.setSystemTime(AHORA.getTime() + 6 * 60 * 60 * 1000 - 120_000) // la tarea de las 6 h siguientes
    const segunda = await corrida()
    expect(segunda.mandados).toEqual(primera.mandados)
  })

  it('cuenta sólo los que salieron de verdad', async () => {
    recordar.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('sin red'))
    const { enviados } = await corrida()
    expect(recordar).toHaveBeenCalledTimes(3)
    expect(enviados).toBe(1)
  })
})
