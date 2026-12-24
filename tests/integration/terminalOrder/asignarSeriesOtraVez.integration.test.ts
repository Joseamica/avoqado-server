/**
 * «Asignar y notificar al cliente» tocado otra vez porque se perdió la respuesta (hz:710814b0:D2), contra Postgres de verdad y por la liga
 * del correo (el controlador público con su JWT).
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'terminalOrder/asignarSeriesOtraVez' --runInBand --ci
 */
process.env.TERMINAL_ORDER_TOKEN_SECRET = process.env.TERMINAL_ORDER_TOKEN_SECRET || 'secreto-de-prueba-de-pedidos-de-terminal'

const mockCorreo = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTerminalOrderTerminalsShipped: mockCorreo } }))

import type { Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { assignSerialsCheckHandler, assignSerialsPublicHandler } from '@/controllers/public/tpvOrder.public.controller'
import { signSerialAssignmentToken } from '@/services/dashboard/terminalOrder/token.service'
import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

let f: FixtureDeDepositos
beforeAll(async () => {
  f = await crearFixtureDeDepositos('SER')
  await prisma.venue.update({ where: { id: f.venueA }, data: { kycStatus: 'VERIFIED' } })
})
beforeEach(() => mockCorreo.mockClear())
afterEach(async () => {
  if (!f?.venueA) return
  await prisma.terminal.deleteMany({ where: { venueId: f.venueA } })
  await f.limpiar()
})
afterAll(() => f?.destruir())

/** Un pedido pagado de dos terminales, con la liga del correo que las asigna. */
async function pedidoPorAsignar() {
  const pedido = await f.pedido(928_000, {
    paymentStatus: 'PAID',
    fulfillmentStatus: 'AWAITING_SERIALS',
    items: {
      create: [{ brand: 'PAX', model: 'A910S', productName: 'PAX A910S', quantity: 2, unitPriceCents: 400_000, namePrefix: 'Caja' }],
    },
  } as Parameters<FixtureDeDepositos['pedido']>[1])
  const token = signSerialAssignmentToken(pedido.id)
  await prisma.terminalOrder.update({ where: { id: pedido.id }, data: { serialAssignmentToken: token } })
  const { id: orderItemId } = await prisma.terminalOrderItem.findFirstOrThrow({ where: { orderId: pedido.id } })

  const respuesta = () => {
    const res = {
      statusCode: 200,
      body: undefined as any,
      status: (c: number) => ((res.statusCode = c), res),
      json: (b: unknown) => (res.body = b),
    }
    return res
  }
  /** Recargar la liga. */
  const abrir = async () => {
    const res = respuesta()
    await assignSerialsCheckHandler({ params: { id: pedido.id }, query: { token } } as unknown as Request, res as unknown as Response)
    return { status: res.statusCode, body: res.body }
  }
  /** Un toque del botón de la liga: siempre la misma liga, como la pestaña que se quedó abierta. */
  const tocar = async (units: { name: string; serial: string }[]) => {
    const res = respuesta()
    const req = { params: { id: pedido.id }, query: { token }, body: { items: [{ orderItemId, units }] } }
    await assignSerialsPublicHandler(req as unknown as Request, res as unknown as Response, err => {
      throw err
    })
    return { status: res.statusCode, body: res.body }
  }
  const foto = async () => ({
    pedido: await prisma.terminalOrder.findUniqueOrThrow({
      where: { id: pedido.id },
      select: { fulfillmentStatus: true, serialsAssignedAt: true, serialsAssignedBy: true, serialAssignmentToken: true },
    }),
    terminales: await prisma.terminal.findMany({ where: { terminalOrderId: pedido.id }, orderBy: { serialNumber: 'asc' } }),
  })
  return { ...pedido, abrir, tocar, foto }
}

const series = (n: string) => [
  { name: 'Caja 1', serial: `${f.sufijo}-${n}1` },
  { name: 'Caja 2', serial: `${f.sufijo}-${n}2` },
]

it('el segundo toque con lo mismo contesta éxito y la base queda idéntica: mismas terminales y códigos, un solo correo', async () => {
  const p = await pedidoPorAsignar()
  const primero = await p.tocar(series('A'))
  expect(primero).toEqual({ status: 200, body: { success: true, data: { orderId: p.id, orderNumber: p.orderNumber } } })
  const antes = await p.foto()
  expect(antes.pedido).toMatchObject({ fulfillmentStatus: 'SERIALS_ASSIGNED', serialAssignmentToken: null })
  expect(antes.terminales).toHaveLength(2)

  expect(await p.tocar(series('A').reverse())).toEqual(primero)

  expect(await p.foto()).toEqual(antes)
  expect(mockCorreo).toHaveBeenCalledTimes(1)
})

it('el segundo toque con otras series, o con otro nombre, es error y no cambia nada', async () => {
  const p = await pedidoPorAsignar()
  await p.tocar(series('A'))
  const antes = await p.foto()
  const error = `El pedido ${p.orderNumber} ya está asignado con otras series u otros nombres. Lo que mandaste no se guardó: revisa en el pedido cuáles quedaron.`

  for (const otra of [series('B'), [series('A')[0], { ...series('A')[1], name: 'Terraza' }]])
    expect(await p.tocar(otra)).toEqual({ status: 400, body: { success: false, error } })

  expect(await p.foto()).toEqual(antes)
  expect(mockCorreo).toHaveBeenCalledTimes(1)
})

it('dos toques a la vez: nunca quedan terminales de más ni dos correos, y el siguiente toque ya contesta éxito', async () => {
  const p = await pedidoPorAsignar()
  const juntos = await Promise.all([p.tocar(series('A')), p.tocar(series('A'))])
  expect(juntos.map(r => r.status)).toContain(200)
  expect((await p.foto()).terminales).toHaveLength(2)
  expect(mockCorreo).toHaveBeenCalledTimes(1)
  expect((await p.tocar(series('A'))).status).toBe(200)
})

it('quien recarga la liga en vez de tocar otra vez lee que el pedido ya tiene sus series', async () => {
  const p = await pedidoPorAsignar()
  expect((await p.abrir()).status).toBe(200)
  await p.tocar(series('A'))
  expect(await p.abrir()).toEqual({
    status: 409,
    body: { success: false, error: `El pedido ${p.orderNumber} ya tiene sus números de serie.` },
  })
})

it('la liga de un pedido que se canceló lo dice, en vez de pedir que se espere', async () => {
  const p = await pedidoPorAsignar()
  await prisma.terminalOrder.update({ where: { id: p.id }, data: { paymentStatus: 'REFUNDED', fulfillmentStatus: 'CANCELLED' } })
  expect(await p.abrir()).toEqual({
    status: 409,
    body: { success: false, error: `El pedido ${p.orderNumber} se canceló: no le asignes terminales.` },
  })
})
