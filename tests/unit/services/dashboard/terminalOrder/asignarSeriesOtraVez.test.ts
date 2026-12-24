/**
 * Se perdió la respuesta de «Asignar y notificar al cliente» y se vuelve a tocar (hz:710814b0:D2): si manda lo mismo que quedó, es éxito y no
 * se repite nada; si manda otra cosa, es error, porque lo suyo no se guardó.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { terminalOrder: { findUnique: jest.fn() }, $transaction: jest.fn() },
}))
const mockCorreo = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTerminalOrderTerminalsShipped: (...a: unknown[]) => mockCorreo(...a) },
}))
jest.mock('@/services/dashboard/terminalOrder/puedeSalir', () => ({ porQueNoSale: jest.fn(async () => null) }))
jest.mock('@/services/shared/cajaPorDefecto', () => ({ cajaPorDefectoDelNegocio: jest.fn(async () => ({ sinCaja: false })) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { assignSerials } from '@/services/dashboard/terminalOrder/terminalOrder.service'

const db = prisma as any
const createMany = jest.fn()
const update = jest.fn()

/** El pedido como está en la base: `assignSerials` lo lee y lo cambia. */
let pedido: any
beforeEach(() => {
  jest.clearAllMocks()
  pedido = {
    id: 'ord_1',
    orderNumber: 'AVO-0001',
    venueId: 'v1',
    paymentStatus: 'PAID',
    fulfillmentStatus: 'AWAITING_SERIALS',
    serialsAssignedAt: null,
    serialsAssignedBy: null,
    items: [
      { id: 'oi_1', brand: 'PAX', model: 'A910S', productName: 'PAX A910S', quantity: 2 },
      { id: 'oi_2', brand: 'NEXGO', model: 'N86', productName: 'Nexgo N86', quantity: 1 },
    ],
    terminals: [],
  }
  createMany.mockImplementation(async ({ data }: any) => {
    pedido.terminals = data
  })
  update.mockImplementation(async ({ data }: any) => (pedido = { ...pedido, ...data }))
  db.terminalOrder.findUnique.mockImplementation(async () => pedido)
  db.$transaction.mockImplementation((cb: any) =>
    cb({ terminal: { findFirst: jest.fn().mockResolvedValue(null), createMany }, terminalOrder: { update } }),
  )
})

const PAX = [
  { name: 'Caja 1', serial: 'S-1' },
  { name: 'Caja 2', serial: 'S-2' },
]
const NEXGO = [{ name: 'Barra', serial: 'S-3' }]
const asignar = (pax = PAX, nexgo = NEXGO, assignedBy = 'magic-link') =>
  assignSerials({
    orderId: 'ord_1',
    assignedBy,
    items: [
      { orderItemId: 'oi_1', units: pax },
      { orderItemId: 'oi_2', units: nexgo },
    ],
  })

describe('volver a asignar las series de un pedido que ya las tiene', () => {
  it.each(['SERIALS_ASSIGNED', 'SHIPPED', 'DELIVERED'])('lo mismo, con el pedido en %s: éxito sin crear, sin otro correo', async estado => {
    await asignar()
    pedido.fulfillmentStatus = estado
    const { serialsAssignedAt } = pedido

    const otraVez = await asignar(undefined, undefined, 'otra-persona')

    expect(otraVez).toMatchObject({ id: 'ord_1', orderNumber: 'AVO-0001', serialsAssignedBy: 'magic-link' })
    expect(otraVez.serialsAssignedAt).toBe(serialsAssignedAt)
    expect(otraVez.terminals).toHaveLength(3)
    expect(createMany).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)
    expect(mockCorreo).toHaveBeenCalledTimes(1)
  })

  it('ni el orden ni los espacios de los lados cuentan como otra cosa', async () => {
    await asignar()
    await expect(
      asignar([
        { name: ' Caja 2 ', serial: 'S-2 ' },
        { name: 'Caja 1', serial: ' S-1' },
      ]),
    ).resolves.toMatchObject({ id: 'ord_1' })
    expect(createMany).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['otra serie', [PAX[0], { name: 'Caja 2', serial: 'S-9' }], NEXGO],
    ['la misma serie con otro nombre', [PAX[0], { name: 'Terraza', serial: 'S-2' }], NEXGO],
    [
      'las series cruzadas entre los nombres',
      [
        { name: 'Caja 1', serial: 'S-2' },
        { name: 'Caja 2', serial: 'S-1' },
      ],
      NEXGO,
    ],
    ['una terminal menos', [PAX[0]], NEXGO],
    ['una terminal en el modelo que no era', [PAX[0], NEXGO[0]], [PAX[1]]],
  ])('%s: error que lo dice, y nada cambia', async (_caso, pax, nexgo) => {
    await asignar()
    await expect(asignar(pax, nexgo)).rejects.toThrow(
      'El pedido AVO-0001 ya está asignado con otras series u otros nombres. Lo que mandaste no se guardó: revisa en el pedido cuáles quedaron.',
    )
    expect(createMany).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(1)
    expect(mockCorreo).toHaveBeenCalledTimes(1)
  })
})
