/**
 * hz:4c6cc82a:D5 · DINERO, contra Postgres REAL, por HTTP y con la sesión firmada de la terminal: el efectivo de Mesas cobrado sin internet
 * entra a las ventas del negocio, una sola vez, esté como esté la terminal cuando lo sube.
 *
 * Correr (base desechable, nunca av-db-25):
 *   node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration --runInBand \
 *     --testPathPattern efectivoGuardadoDeLaTerminal --ci
 */
import cuid from 'cuid'
import request from 'supertest'
import { TerminalStatus } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/security'
import { deleteTerminal } from '@/services/dashboard/terminals.superadmin.service'
import prisma from '@/utils/prismaClient'
import { asegurarBaseDePrueba } from '../commission/_mundoComisiones'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
// Corre una vez, entre que el cobro lee la terminal y guarda el pago; sin gancho, todo como siempre.
const mockVentana: { gancho: null | (() => Promise<unknown>) } = { gancho: null }
jest.mock('@/services/kds/kitchenDisplayStations', () => {
  const real = jest.requireActual('@/services/kds/kitchenDisplayStations')
  return {
    ...real,
    debeMarcarCocina: jest.fn(async (...args: unknown[]) => {
      const gancho = mockVentana.gancho
      mockVentana.gancho = null
      await gancho?.()
      return real.debeMarcarCocina(...args)
    }),
  }
})

beforeAll(asegurarBaseDePrueba)

/** Un negocio con su terminal activada y su persona. Sin limpieza: la base se borra al terminar. */
async function negocio() {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: key, email: `${key}@org.test`, phone: '5555555555' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: key, slug: key, type: 'RESTAURANT', status: 'TRIAL', seatCapExempt: true },
  })
  const staff = await prisma.staff.create({ data: { email: `${key}@staff.test`, firstName: 'Ana', lastName: 'QA', active: true } })
  await prisma.staffVenue.create({ data: { venueId: venue.id, staffId: staff.id, role: 'OWNER' } })
  await prisma.venueSettings.create({ data: { venueId: venue.id, enableShifts: true, requirePinLogin: false } })
  const serial = `AVQD-${key}`
  const terminal = await prisma.terminal.create({
    data: {
      venueId: venue.id,
      serialNumber: serial,
      name: 'Terminal',
      type: 'TPV_ANDROID',
      status: 'ACTIVE',
      activatedAt: new Date(),
    },
  })
  return { venueId: venue.id, orgId: org.id, staffId: staff.id, serial, terminalId: terminal.id }
}
type Negocio = Awaited<ReturnType<typeof negocio>>

const turno = async (n: Negocio, abierto = true) =>
  (
    await prisma.shift.create({
      data: {
        venueId: n.venueId,
        staffId: n.staffId,
        status: abierto ? 'OPEN' : 'CLOSED',
        startTime: new Date(Date.now() - 60_000),
        endTime: abierto ? null : new Date(Date.now() - 5_000),
      },
    })
  ).id

async function cobro(n: Negocio, shiftIdDeLaVenta?: string, seq = 1) {
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: cuid(),
      type: 'DINE_IN',
      source: 'TPV',
      subtotal: 50,
      taxAmount: 0,
      total: 50,
      remainingBalance: 50,
    },
  })
  return { id: cuid(), seq, type: 'PAY_CASH', payload: { orderId, amountCents: 5000, tipCents: 0, method: 'CASH', shiftIdDeLaVenta } }
}

/** La sesión firmada de la terminal: la entrada con PIN mete la serie en el token. */
const sesion = (n: Negocio, serial = n.serial) =>
  `Bearer ${generateAccessToken({ userId: n.staffId, staffId: n.staffId, venueId: n.venueId, orgId: n.orgId, role: 'OWNER', terminalSerialNumber: serial })}`

/** Sube la cola como la terminal: su sesión y su serie como aparato. */
const subir = (n: Negocio, intents: object[], serial = n.serial, sucursal = n.venueId) =>
  request(app)
    .post(`/api/v1/tpv/venues/${sucursal}/sync/intents`)
    .set('Authorization', sesion(n, serial))
    .send({ deviceId: serial, intents })
const acuses = async (r: ReturnType<typeof subir>) => {
  const { status, body } = await r
  expect({ status, body }).toMatchObject({ status: 200, body: { success: true } })
  return body.data as { status: string; errorCode?: string; result?: Record<string, unknown> }[]
}
const pagos = (n: Negocio) => prisma.payment.findMany({ where: { venueId: n.venueId } })
const poner = (n: Negocio, status: TerminalStatus) => prisma.terminal.update({ where: { id: n.terminalId }, data: { status } })

describe('hz:4c6cc82a:D5 · el efectivo guardado en la terminal queda en las ventas', () => {
  const estados = Object.values(TerminalStatus)
  it('son cinco estados', () => expect(estados).toHaveLength(5))

  it.each(estados)('%s con el turno abierto: un pago, en su turno, aunque se reenvíe', async status => {
    const n = await negocio()
    const shiftId = await turno(n)
    const intent = await cobro(n, shiftId)
    await poner(n, status)

    const [primero] = await acuses(subir(n, [intent]))
    const [reenvio] = await acuses(subir(n, [intent]))

    expect(primero).toMatchObject({ status: 'ACKED', result: { paymentId: expect.any(String) } })
    expect(reenvio.result?.paymentId).toBe(primero.result?.paymentId)
    const guardados = await pagos(n)
    expect(guardados).toHaveLength(1)
    expect(guardados[0]).toMatchObject({ status: 'COMPLETED', method: 'CASH', shiftId, terminalId: n.terminalId })
    expect(Number(guardados[0].amount)).toBe(50)
    expect(await prisma.order.findUniqueOrThrow({ where: { id: intent.payload.orderId } })).toMatchObject({ paymentStatus: 'PAID' })
  })

  it.each(estados)('%s con el turno ya cerrado: un pago aparte, sin tocar el turno que sigue', async status => {
    const n = await negocio()
    const cerrado = await turno(n, false)
    const siguiente = await turno(n)
    const intent = await cobro(n, cerrado)
    await poner(n, status)

    const [primero] = await acuses(subir(n, [intent]))
    await acuses(subir(n, [intent]))

    expect(primero.status).toBe('ACKED')
    expect(await prisma.paymentEffect.count({ where: { venueId: n.venueId, kind: 'AVISO_TURNO_CERRADO' } })).toBe(1)
    const guardados = await pagos(n)
    expect(guardados).toHaveLength(1)
    expect(guardados[0]).toMatchObject({ status: 'COMPLETED', shiftId: null, posRawData: { ventaDeTurnoCerrado: cerrado } })
    expect(Number((await prisma.shift.findUniqueOrThrow({ where: { id: siguiente } })).totalSales)).toBe(0)
    expect(await prisma.activityLog.count({ where: { venueId: n.venueId, action: 'PAYMENT_WITHOUT_SHIFT' } })).toBe(1)
  })

  it('dos envíos a la vez del mismo cobro: un pago', async () => {
    const n = await negocio()
    const intent = await cobro(n, await turno(n))
    await poner(n, 'RETIRED')
    const dos = (await Promise.all([acuses(subir(n, [intent])), acuses(subir(n, [intent]))])).flat()
    const [pago, ...otros] = await pagos(n)
    expect(otros).toHaveLength(0)
    // Uno de los dos lo guardó; el otro contesta con ese mismo pago o pide esperar, nunca un rechazo.
    expect(dos.filter(a => a.status === 'REJECTED')).toEqual([])
    expect(new Set(dos.filter(a => a.status === 'ACKED').map(a => a.result?.paymentId))).toEqual(new Set([pago.id]))
  })

  it('la borraron de la lista después de retirarla: el cobro entra igual', async () => {
    const n = await negocio()
    const shiftId = await turno(n)
    const intent = await cobro(n, shiftId)
    await poner(n, 'RETIRED')
    await deleteTerminal(n.terminalId)
    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    const guardados = await pagos(n)
    expect(guardados).toHaveLength(1)
    expect(guardados[0]).toMatchObject({ status: 'COMPLETED', shiftId })
  })

  it('la borran justo mientras entra el cobro: se vuelve a intentar y queda un pago', async () => {
    const n = await negocio()
    const shiftId = await turno(n)
    const intent = await cobro(n, shiftId)
    await poner(n, 'RETIRED')
    mockVentana.gancho = () => deleteTerminal(n.terminalId)

    expect((await acuses(subir(n, [intent])))[0]).toMatchObject({ status: 'RETRY' })
    expect(mockVentana.gancho).toBeNull()
    expect(await pagos(n)).toHaveLength(0)

    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    expect(await pagos(n)).toMatchObject([{ status: 'COMPLETED', shiftId, terminalId: null }])
  })

  it('la cola entera de una mesa: abrir, ronda y cobro, en su orden', async () => {
    const n = await negocio()
    const shiftId = await turno(n)
    const area = await prisma.area.create({ data: { venueId: n.venueId, name: 'Salón' } })
    const mesa = await prisma.table.create({ data: { venueId: n.venueId, areaId: area.id, number: '1', capacity: 4, qrCode: cuid() } })
    const categoria = await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Cocina', slug: 'cocina' } })
    const producto = await prisma.product.create({
      data: { venueId: n.venueId, categoryId: categoria.id, name: 'Ensalada', sku: 'D5-1', price: 50 },
    })
    await poner(n, 'RETIRED')
    const localOrderId = cuid()

    const cola = await acuses(
      subir(n, [
        { id: cuid(), seq: 1, type: 'OPEN_TABLE', payload: { tableId: mesa.id, covers: 2, localOrderId } },
        { id: cuid(), seq: 2, type: 'ADD_ITEMS', payload: { localOrderId, items: [{ productId: producto.id, quantity: 1 }] } },
        {
          id: cuid(),
          seq: 3,
          type: 'PAY_CASH',
          payload: { localOrderId, amountCents: 5000, tipCents: 0, method: 'CASH', shiftIdDeLaVenta: shiftId },
        },
      ]),
    )

    expect(cola.map(a => [a.status, a.errorCode])).toEqual([
      ['ACKED', undefined],
      ['ACKED', undefined],
      ['ACKED', undefined],
    ])
    expect((await pagos(n)).map(p => p.shiftId)).toEqual([shiftId])
    expect(await prisma.order.findFirstOrThrow({ where: { venueId: n.venueId } })).toMatchObject({ paymentStatus: 'PAID' })
  })

  it.each(estados)('%s sin turno declarado: entra, como siempre', async status => {
    const n = await negocio()
    const intent = await cobro(n)
    await poner(n, status)
    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    expect(await pagos(n)).toHaveLength(1)
  })
})

describe('hz:4c6cc82a:D5 · lo de otro negocio se sigue rechazando', () => {
  const rechazado = async (n: Negocio, intent: object, serial?: string) => {
    expect((await acuses(subir(n, [intent], serial)))[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(await pagos(n)).toHaveLength(0)
  }

  it.each(['ACTIVE', 'RETIRED'] as const)('la terminal %s es de otro negocio', async status => {
    const [n, otro] = [await negocio(), await negocio()]
    await poner(otro, status)
    await rechazado(n, await cobro(n, await turno(n)), otro.serial)
  })

  it('la terminal que borraron retirada era de otro negocio', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    await poner(otro, 'RETIRED')
    await deleteTerminal(otro.terminalId)
    await rechazado(n, await cobro(n, await turno(n)), otro.serial)
  })

  it('la sesión de otra sucursal contra la ruta de ésta: no entra', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    const intent = await cobro(n, await turno(n))
    await poner(otro, 'RETIRED')
    expect((await subir(otro, [intent], otro.serial, n.venueId)).status).toBe(403)
    expect(await pagos(n)).toHaveLength(0)
  })

  it('una serie que nadie dio de alta', async () => {
    const n = await negocio()
    await rechazado(n, await cobro(n, await turno(n)), `AVQD-${cuid()}`)
  })

  it.each(['ACTIVE', 'RETIRED'] as const)('el turno es de otro negocio, con la terminal %s', async status => {
    const [n, otro] = [await negocio(), await negocio()]
    await poner(n, status)
    await rechazado(n, await cobro(n, await turno(otro)))
  })
})
