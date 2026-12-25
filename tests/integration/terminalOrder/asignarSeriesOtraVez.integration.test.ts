/**
 * «Asignar y notificar al cliente», contra Postgres de verdad y por la liga del correo (el controlador público con su JWT): tocado otra vez
 * porque se perdió la respuesta (hz:710814b0:D2), qué contesta del correo (D5) y cómo queda guardada la serie (D6).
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
import { activateTerminal, generateActivationCode } from '@/services/dashboard/terminal-activation.service'
import { getOrderHandler } from '@/controllers/dashboard/terminalOrder.controller'
import { getTerminalsData, getTpvById } from '@/services/dashboard/tpv.dashboard.service'
import { staffSignIn } from '@/services/tpv/auth.tpv.service'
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
    terminales: await prisma.terminal.findMany({
      where: { terminalOrderId: pedido.id },
      orderBy: { serialNumber: 'asc' },
      omit: { activationCode: false },
    }),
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
  const data = { orderId: p.id, orderNumber: p.orderNumber }
  expect(primero).toEqual({ status: 200, body: { success: true, data: { ...data, clienteAvisado: true } } })
  const antes = await p.foto()
  expect(antes.pedido).toMatchObject({ fulfillmentStatus: 'SERIALS_ASSIGNED', serialAssignmentToken: null })
  expect(antes.terminales).toHaveLength(2)
  // El correo sí lleva los códigos (el omit global los esconde a los demás, hz:7d798c6d:D1).
  const enElCorreo = mockCorreo.mock.calls[0][0].terminals.map((t: { activationCode?: string }) => t.activationCode)
  expect(enElCorreo.sort()).toEqual(antes.terminales.map(t => t.activationCode).sort())

  // Ese toque no manda correo y no sabe qué pasó con el primero: no trae `clienteAvisado`.
  const segundo = await p.tocar(series('A').reverse())
  expect(segundo).toEqual({ status: 200, body: { success: true, data } })
  expect(JSON.parse(JSON.stringify(segundo.body.data))).not.toHaveProperty('clienteAvisado')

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

it('el correo no sale: las series quedan y la respuesta lo dice (D5)', async () => {
  const p = await pedidoPorAsignar()
  mockCorreo.mockResolvedValueOnce(false)
  expect((await p.tocar(series('A'))).body.data).toMatchObject({ clienteAvisado: false })
  expect(await p.foto()).toMatchObject({ pedido: { fulfillmentStatus: 'SERIALS_ASSIGNED' }, terminales: { length: 2 } })
})

it('la serie como viene en la etiqueta: la terminal se activa y se entra con PIN, mandando «AVQD-…» como la app (D6)', async () => {
  const p = await pedidoPorAsignar()
  await p.tocar(series('a').map(u => ({ ...u, serial: ` ${u.serial.toLowerCase()} ` })))
  const [caja1] = (await p.foto()).terminales
  const delAparato = `AVQD-${f.sufijo}-A1`
  expect(caja1.serialNumber).toBe(delAparato)

  await prisma.staffVenue.updateMany({ where: { venueId: f.venueA, role: 'OWNER' }, data: { pin: '4821' } })
  await activateTerminal(delAparato, caja1.activationCode!)
  await expect(staffSignIn(f.venueA, '4821', delAparato)).resolves.toMatchObject({ venueId: f.venueA })
})

it('«Activar» en el DASHBOARD enseña el código del correo: tocarlo dos veces no lo cambia, ni la serie, y activa la terminal (D7)', async () => {
  const p = await pedidoPorAsignar()
  await p.tocar(series('P'))
  const [caja1] = (await p.foto()).terminales
  const quien = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: f.venueA, role: 'OWNER' } })
  for (let toque = 0; toque < 2; toque++)
    expect(await generateActivationCode(caja1.id, quien.staffId, { venueId: f.venueA })).toMatchObject({
      activationCode: caja1.activationCode,
      expiresAt: caja1.activationCodeExpiry!.toISOString(),
      serialNumber: caja1.serialNumber,
    })
  await activateTerminal(caja1.serialNumber!, caja1.activationCode!)
  const quedo = await prisma.terminal.findUniqueOrThrow({ where: { id: caja1.id } })
  expect(quedo).toMatchObject({ status: 'ACTIVE', serialNumber: caja1.serialNumber, activatedAt: expect.any(Date) })
})

it('el código del pedido sólo lo recibe quien puede activar, y el de una retirada nadie; la lista y la ficha no lo traen (hz:7d798c6d:D1 y D2)', async () => {
  const p = await pedidoPorAsignar()
  await p.tocar(series('V'))
  const [caja1, caja2] = (await p.foto()).terminales
  await prisma.terminal.update({ where: { id: caja2.id }, data: { status: 'RETIRED' } })
  const duena = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: f.venueA, role: 'OWNER' } })
  const mesero = await prisma.staff.create({
    data: {
      email: `mesero-${f.sufijo}@example.test`.toLowerCase(),
      firstName: 'Mesero',
      lastName: 'Prueba',
      venues: { create: { venueId: f.venueA, role: 'WAITER' } },
    },
  })
  const codigos = async (userId?: string) => {
    let cuerpo: any
    await getOrderHandler(
      { params: { venueId: f.venueA, id: p.id }, authContext: userId && { userId } } as unknown as Request,
      { json: (b: unknown) => (cuerpo = b) } as unknown as Response,
      err => {
        throw err
      },
    )
    return Object.fromEntries(cuerpo.data.terminals.map((t: any) => [t.id, t.activationCode]))
  }
  try {
    expect(await codigos(duena.staffId)).toEqual({ [caja1.id]: caja1.activationCode, [caja2.id]: null })
    expect(await codigos(mesero.id)).toEqual({ [caja1.id]: null, [caja2.id]: null })
    expect(await codigos()).toEqual({ [caja1.id]: null, [caja2.id]: null })
  } finally {
    await prisma.staffVenue.deleteMany({ where: { staffId: mesero.id } })
    await prisma.staff.delete({ where: { id: mesero.id } })
  }

  const lista = await getTerminalsData(f.venueA, 1, 20, {})
  expect(lista.data.map(t => t.id)).toEqual(expect.arrayContaining([caja1.id, caja2.id]))
  for (const respuesta of [lista, await getTpvById(f.venueA, caja1.id)]) {
    const texto = JSON.stringify(respuesta)
    expect(texto).not.toContain(caja1.activationCode)
    expect(texto).not.toContain('commandTokenHash')
  }
})

it.each(['AVQD-', ''])(
  'una terminal que ya existe guardada como «%sX»: ninguna forma de teclearla la da de alta otra vez (D6)',
  async guardada => {
    const p = await pedidoPorAsignar()
    const [{ serial }, otra] = series('C')
    await prisma.terminal.create({
      data: { venueId: f.venueA, name: 'La de antes', type: 'TPV_ANDROID', serialNumber: `${guardada}${serial}` },
    })

    for (const tecleada of [serial, `AVQD-${serial}`, serial.toLowerCase()])
      expect(await p.tocar([{ name: 'Caja 1', serial: tecleada }, otra])).toEqual({
        status: 400,
        body: { success: false, error: `Ese número de serie ya está en uso: ${guardada}${serial}` },
      })

    expect((await p.foto()).pedido).toMatchObject({ fulfillmentStatus: 'AWAITING_SERIALS' })
    expect(await prisma.terminal.count({ where: { venueId: f.venueA } })).toBe(1)
    expect(mockCorreo).not.toHaveBeenCalled()
  },
)
