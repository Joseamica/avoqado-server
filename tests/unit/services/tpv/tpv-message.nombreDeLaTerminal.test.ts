import { getMessages } from '@/services/tpv/tpv-message.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    tpvMessage: { findMany: jest.fn(), count: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}))

const tpvMessage = (prisma as unknown as { tpvMessage: { findMany: jest.Mock; count: jest.Mock } }).tpvMessage

/** La lista de mensajes dice el nombre de cada terminal, no un pedazo de su id (hz:1ec664cb:D5). */
describe('getMessages: nombre de la terminal en cada entrega', () => {
  const terminal = { id: 'terminal-1', name: 'Caja 1', serialNumber: 'AVQD-1' }

  beforeEach(() => {
    // Imita el `select` de Prisma: sólo regresa las llaves pedidas en `deliveries`.
    tpvMessage.findMany.mockImplementation(async ({ include }) => {
      const fila: Record<string, unknown> = { id: 'entrega-1', terminalId: terminal.id, status: 'PENDING', terminal }
      const pedido = include.deliveries.select
      return [{ id: 'mensaje-1', deliveries: [Object.fromEntries(Object.entries(fila).filter(([llave]) => pedido[llave]))] }]
    })
    tpvMessage.count.mockResolvedValue(1)
  })

  it('🔴 cada entrega trae id, nombre y número de serie de su terminal', async () => {
    const { messages } = await getMessages({ venueId: 'venue-1' })

    expect((messages[0] as any).deliveries[0].terminal).toEqual(terminal)
    expect(tpvMessage.findMany.mock.calls[0][0].include.deliveries.select.terminal).toEqual({
      select: { id: true, name: true, serialNumber: true },
    })
  })
})
