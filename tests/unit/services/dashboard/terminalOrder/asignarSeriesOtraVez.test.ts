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
jest.mock('@/utils/calificacion', () => ({ calificacionAlNacer: jest.fn(async () => ({})) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { assignSerials } from '@/services/dashboard/terminalOrder/terminalOrder.service'

const db = prisma as any
const createMany = jest.fn()
const update = jest.fn()
const findFirst = jest.fn()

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
  findFirst.mockResolvedValue(null)
  mockCorreo.mockResolvedValue(true)
  db.terminalOrder.findUnique.mockImplementation(async () => pedido)
  const $queryRaw = async () => [] // ninguna de esas series es de una terminal retirada
  db.$transaction.mockImplementation((cb: any) => cb({ terminal: { findFirst, createMany }, terminalOrder: { update }, $queryRaw }))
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

describe('la serie queda como en el alta normal, se teclee como se teclee (hz:710814b0:D6)', () => {
  const guardadas = () => createMany.mock.calls[0][0].data.map((t: any) => t.serialNumber)

  it('la guarda con «AVQD-» y en mayúsculas, que es como la manda el aparato al entrar con PIN', async () => {
    await asignar(
      [
        { name: 'Caja 1', serial: ' 2841548417 ' },
        { name: 'Caja 2', serial: 'avqd-2841548418' },
      ],
      [{ name: 'Barra', serial: 'n860w173570' }],
    )
    expect(guardadas()).toEqual(['AVQD-2841548417', 'AVQD-2841548418', 'AVQD-N860W173570'])
  })

  it('busca si ya existe con y sin prefijo, y no crea nada', async () => {
    findFirst.mockResolvedValue({ serialNumber: 'S-1' })
    await expect(asignar()).rejects.toThrow('Ese número de serie ya está en uso: S-1')
    expect(findFirst.mock.calls[0][0].where.serialNumber.in).toEqual(expect.arrayContaining(['AVQD-S-1', 'S-1', 'AVQD-S-3', 'S-3']))
    expect(createMany).not.toHaveBeenCalled()
  })

  it.each([
    ['iguales', 'S-1', 'S-1'],
    ['una con prefijo y otra sin él', 'S-1', 'avqd-s-1'],
  ])('la misma serie dos veces en el pedido (%s): lo dice y no crea nada', async (_caso, una, otra) => {
    const pax = [
      { name: 'Caja 1', serial: una },
      { name: 'Caja 2', serial: otra },
    ]
    await expect(asignar(pax)).rejects.toThrow('Pusiste la misma serie dos veces: AVQD-S-1')
    expect(createMany).not.toHaveBeenCalled()
  })

  it('sólo el prefijo no es una serie', async () => {
    await expect(asignar(undefined, [{ name: 'Barra', serial: 'AVQD- ' }])).rejects.toThrow('Cada número de serie es obligatorio')
  })

  it('volver a tocar con la serie escrita de la otra forma sigue siendo lo mismo', async () => {
    await asignar()
    await expect(asignar(undefined, [{ name: 'Barra', serial: 'avqd-s-3' }])).resolves.toMatchObject({ id: 'ord_1' })
    expect(createMany).toHaveBeenCalledTimes(1)
  })
})

describe('dice si salió el correo con los códigos (hz:710814b0:D5)', () => {
  it('salió', async () => {
    await expect(asignar()).resolves.toMatchObject({ fulfillmentStatus: 'SERIALS_ASSIGNED', clienteAvisado: true })
  })

  it.each([
    ['contesta que no salió', () => mockCorreo.mockResolvedValue(false)],
    ['truena', () => mockCorreo.mockRejectedValue(new Error('sin red'))],
  ])('el correo %s: las series quedan y lo dice', async (_caso, falla) => {
    falla()
    await expect(asignar()).resolves.toMatchObject({ fulfillmentStatus: 'SERIALS_ASSIGNED', clienteAvisado: false })
  })

  it('el correo no contesta: a los 10 s deja de esperar y lo dice', async () => {
    jest.useFakeTimers()
    try {
      mockCorreo.mockReturnValue(new Promise(() => {}))
      const resultado = asignar()
      await jest.advanceTimersByTimeAsync(10_000)
      await expect(resultado).resolves.toMatchObject({ clienteAvisado: false })
    } finally {
      jest.useRealTimers()
    }
  })

  it('al volver a tocar no afirma nada: ese toque no manda correo', async () => {
    await asignar()
    expect(await asignar()).not.toHaveProperty('clienteAvisado')
  })
})
