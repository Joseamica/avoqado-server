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
import { getShiftById } from '@/services/dashboard/shift.dashboard.service'
import { calculateExpectedAmount, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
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
/** Una zona en la que ahora es mediodía: estas pruebas miden en minutos y a las 4:00 del negocio cambia el día (Codex r6 #3). */
const mediodia = () => {
  const horas = 12 - new Date().getUTCHours()
  return `Etc/GMT${horas > 0 ? '-' : '+'}${Math.abs(horas)}`
}

async function negocio() {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: key, email: `${key}@org.test`, phone: '5555555555' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: key, slug: key, type: 'RESTAURANT', status: 'TRIAL', seatCapExempt: true, timezone: mediodia() },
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
const subir = (n: Negocio, intents: object[], serial = n.serial, sucursal = n.venueId, reloj?: number) =>
  request(app)
    .post(`/api/v1/tpv/venues/${sucursal}/sync/intents`)
    .set('Authorization', sesion(n, serial))
    .set(reloj === undefined ? {} : { 'x-device-time': String(reloj) })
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

describe('hz:4c6cc82a:D5 · el efectivo guardado no entra a la caja que se abrió después de cobrarlo', () => {
  const hace = (min: number) => new Date(Date.now() - min * 60_000)
  const caja = (n: Negocio, datos: object) =>
    prisma.cashDrawerSession.create({
      data: { venueId: n.venueId, openedByStaffId: n.staffId, openedByName: 'Ana', startingAmount: 500, ...datos },
    })
  /** Se cobró hace 10 min con la caja A abierta; A se firmó hace 8 y B se abrió hace 5 sobre el mismo turno, que sigue ligado a A. */
  async function dosCajas(n: Negocio) {
    const shiftId = await turno(n)
    const firmada = { status: 'CLOSED', closedAt: hace(8), closedByStaffId: n.staffId, actualAmount: 550 }
    const a = await caja(n, { openedAt: hace(60), shiftId, ...firmada })
    const b = await caja(n, { openedAt: hace(5) })
    return { shiftId, a: a.id, b: b.id, cobradoA: hace(10) }
  }
  const esperado = async (id: string) =>
    calculateExpectedAmount(await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id }, include: { events: true } }))

  const terminal = {
    activa: async () => {},
    retirada: (n: Negocio) => poner(n, 'RETIRED'),
    borrada: async (n: Negocio) => {
      await poner(n, 'RETIRED')
      await deleteTerminal(n.terminalId)
    },
    'borrada durante el primer intento': async (n: Negocio) => {
      await poner(n, 'RETIRED')
      mockVentana.gancho = () => deleteTerminal(n.terminalId)
    },
  }
  const casos = Object.keys(terminal) as (keyof typeof terminal)[]

  it.each(casos)('terminal %s: queda en su turno, con su hora, y ninguna de las dos cajas cambia', async estado => {
    const n = await negocio()
    const { shiftId, a, b, cobradoA } = await dosCajas(n)
    const intent = { ...(await cobro(n, shiftId)), createdAtLocal: cobradoA.getTime() }
    await terminal[estado](n)

    let [acuse] = await acuses(subir(n, [intent]))
    if (estado === 'borrada durante el primer intento') {
      expect(acuse.status).toBe('RETRY')
      ;[acuse] = await acuses(subir(n, [intent]))
    }

    expect(acuse.status).toBe('ACKED')
    expect([await esperado(a), await esperado(b)]).toEqual([500, 500])
    expect(await pagos(n)).toMatchObject([{ status: 'COMPLETED', shiftId, horaDelCobro: cobradoA }])
  })

  it.each(casos.slice(0, 3))('terminal %s, sin turno declarado y con varias cajas: tampoco entra a un corte firmado', async estado => {
    const n = await negocio()
    const barra = await prisma.cashRegister.create({ data: { venueId: n.venueId, name: 'Barra' } })
    const deBarra = await caja(n, { openedAt: hace(60), cashRegisterId: barra.id })
    const { a, b, cobradoA } = await dosCajas(n)
    const intent = { ...(await cobro(n)), createdAtLocal: cobradoA.getTime() }
    await terminal[estado](n)

    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    expect([await esperado(a), await esperado(b), await esperado(deBarra.id)]).toEqual([500, 500, 500])
    expect(await pagos(n)).toMatchObject([{ cashRegisterId: null, horaDelCobro: cobradoA }])
  })

  it.each(casos.slice(0, 3))('terminal %s, con el turno de otra caja: entra a la caja de ese turno', async estado => {
    const n = await negocio()
    const barra = await prisma.cashRegister.create({ data: { venueId: n.venueId, name: 'Barra' } })
    const { b, cobradoA } = await dosCajas(n)
    const { id: turnoDeBarra } = await prisma.shift.create({
      data: { venueId: n.venueId, staffId: n.staffId, status: 'OPEN', startTime: hace(60), cashRegisterId: barra.id },
    })
    const deBarra = await caja(n, { openedAt: hace(60), cashRegisterId: barra.id, shiftId: turnoDeBarra })
    const intent = { ...(await cobro(n, turnoDeBarra)), createdAtLocal: cobradoA.getTime() }
    await terminal[estado](n)

    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    expect([await esperado(b), await esperado(deBarra.id)]).toEqual([500, 550])
  })

  /** El cobro por HTTP con una sesión que no dice de qué aparato es. */
  const pagar = async (n: Negocio, datos: object) => {
    const { payload } = await cobro(n)
    const r = await request(app)
      .post(`/api/v1/mobile/venues/${n.venueId}/orders/${payload.orderId}/pay`)
      .set(
        'Authorization',
        `Bearer ${generateAccessToken({ userId: n.staffId, staffId: n.staffId, venueId: n.venueId, orgId: n.orgId, role: 'OWNER' })}`,
      )
      .send({ amount: 5000, tip: 0, staffId: n.staffId, idempotencyKey: cuid(), ...datos })
    expect({ status: r.status, body: r.body }).toMatchObject({ status: 200 })
  }

  it.each([
    ['de la cola', { isOfflineReplay: true }],
    ['en vivo', {}],
  ])('%s, con una sesión que no es de terminal y sin aparato reconocido: sin hora, como siempre', async (_caso, datos) => {
    const n = await negocio()
    const { b, cobradoA } = await dosCajas(n)
    await pagar(n, { ...datos, createdAtLocal: cobradoA.getTime() })
    expect(await pagos(n)).toMatchObject([{ horaDelCobro: null }])
    expect(await esperado(b)).toBe(550)
  })
})

describe('hz:4c6cc82a:D5 · lo de otro negocio se sigue rechazando', () => {
  const rechazado = async (n: Negocio, intent: object) => {
    expect((await acuses(subir(n, [intent])))[0]).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(await pagos(n)).toHaveLength(0)
  }

  it('la sesión de otra sucursal contra la ruta de ésta: no entra', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    const intent = await cobro(n, await turno(n))
    await poner(otro, 'RETIRED')
    expect((await subir(otro, [intent], otro.serial, n.venueId)).status).toBe(403)
    expect(await pagos(n)).toHaveLength(0)
  })

  it.each(['ACTIVE', 'RETIRED'] as const)('el turno es de otro negocio, con la terminal %s', async status => {
    const [n, otro] = [await negocio(), await negocio()]
    await poner(n, status)
    await rechazado(n, await cobro(n, await turno(otro)))
  })
})

/**
 * hz:f41aa8e2:D1: la sesión firmada en A prueba que la terminal entró en A. De quién es HOY no cambia dónde se hizo la venta ni la caja.
 */
describe('hz:f41aa8e2:D1 · lo que la terminal hizo en A entra a A aunque ya la hayan movido a B', () => {
  const mover = (n: Negocio, a: Negocio, status: TerminalStatus = 'ACTIVE') =>
    prisma.terminal.update({ where: { id: n.terminalId }, data: { venueId: a.venueId, status } })
  const caja = (n: Negocio, ruta: string, body: object, quien = sesion(n)) =>
    request(app).post(`/api/v1/tpv/venues/${n.venueId}/shifts/${ruta}`).set('Authorization', quien).send(body)
  const apertura = (n: Negocio) => {
    const operationId = cuid()
    return { operationId, localId: operationId, startingCash: 100, staffId: n.staffId, openedAt: hace(60), isOfflineReplay: true }
  }
  const cierre = (n: Negocio) => ({
    operationId: cuid(),
    closedAtLocal: hace(2),
    isOfflineReplay: true,
    cashReconciliationAction: 'COUNTED',
    countedCash: '150.00',
    staffId: n.staffId,
  })
  const hace = (segundos: number) => new Date(Date.now() - segundos * 1000).toISOString()

  it.each(Object.values(TerminalStatus))(
    'en B está %s: un pago, en el turno de A, aunque se reenvíe y aunque la regresen',
    async status => {
      const [n, b] = [await negocio(), await negocio()]
      const shiftId = await turno(n)
      const intent = await cobro(n, shiftId)
      await mover(n, b, status)

      const [primero] = await acuses(subir(n, [intent]))
      const [reenvio] = await acuses(subir(n, [intent]))
      await prisma.terminal.update({ where: { id: n.terminalId }, data: { venueId: n.venueId } })
      const [enCasa] = await acuses(subir(n, [intent]))

      expect(primero).toMatchObject({ status: 'ACKED', result: { paymentId: expect.any(String) } })
      expect([reenvio, enCasa].map(a => a.result?.paymentId)).toEqual([primero.result?.paymentId, primero.result?.paymentId])
      const guardados = await pagos(n)
      expect(guardados).toHaveLength(1)
      // Sin terminal: la fila ya es de B, y un pago de A nunca apunta a una terminal de otro negocio.
      expect(guardados[0]).toMatchObject({ status: 'COMPLETED', method: 'CASH', shiftId, terminalId: null })
      expect(await prisma.order.findUniqueOrThrow({ where: { id: intent.payload.orderId } })).toMatchObject({ paymentStatus: 'PAID' })
      expect(await pagos(b)).toHaveLength(0)
    },
  )

  it('dos envíos a la vez del mismo cobro: un pago', async () => {
    const [n, b] = [await negocio(), await negocio()]
    const intent = await cobro(n, await turno(n))
    await mover(n, b)
    await Promise.all([subir(n, [intent]), subir(n, [intent])])
    expect(await pagos(n)).toHaveLength(1)
  })

  it('la mueven justo mientras entra el cobro: queda un pago', async () => {
    const [n, b] = [await negocio(), await negocio()]
    const intent = await cobro(n, await turno(n))
    mockVentana.gancho = () => mover(n, b)
    await acuses(subir(n, [intent]))
    const [reenvio] = await acuses(subir(n, [intent]))
    expect(reenvio.status).toBe('ACKED')
    expect(await pagos(n)).toHaveLength(1)
  })

  it('la borraron de la lista sin haberla retirado: entra igual', async () => {
    const n = await negocio()
    const intent = await cobro(n, await turno(n))
    await prisma.terminal.delete({ where: { id: n.terminalId } })
    expect((await acuses(subir(n, [intent])))[0].status).toBe('ACKED')
    expect(await pagos(n)).toHaveLength(1)
  })

  it('la caja entera sin internet: abrir, cobrar con ella y cerrarla, repetido', async () => {
    const [n, b] = [await negocio(), await negocio()]
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashReconciliationEnabled: true } })
    await mover(n, b)

    const abrir = apertura(n)
    const abierta = await caja(n, 'open', abrir)
    expect({ status: abierta.status, body: abierta.body }).toMatchObject({ status: 201 })
    const shiftId = abierta.body.data.id as string
    expect((await caja(n, 'open', abrir)).body.data.id).toBe(shiftId)

    expect((await acuses(subir(n, [await cobro(n, shiftId)])))[0].status).toBe('ACKED')

    const cerrar = cierre(n)
    const cerrada = await caja(n, `${shiftId}/close`, cerrar)
    expect({ status: cerrada.status, body: cerrada.body }).toMatchObject({ status: 200 })
    expect((await caja(n, `${shiftId}/close`, cerrar)).status).toBe(200)

    expect(await prisma.shift.findMany({ where: { venueId: n.venueId } })).toMatchObject([{ id: shiftId, status: 'CLOSED' }])
    expect((await pagos(n)).map(p => p.shiftId)).toEqual([shiftId])
    expect(await prisma.shift.count({ where: { venueId: b.venueId } })).toBe(0)
  })

  describe('la caja de una sucursal con la sesión de otra', () => {
    /** La dueña trabaja en las dos; su sesión y la terminal son de B, y pide la caja de A. */
    const dosSucursales = async () => {
      const [a, b] = [await negocio(), await negocio()]
      await prisma.staffVenue.create({ data: { venueId: a.venueId, staffId: b.staffId, role: 'OWNER' } })
      return { a, b }
    }

    it('no abre ni cierra: la terminal ni entró en A ni es de A', async () => {
      const { a, b } = await dosSucursales()
      const shiftId = await turno(a)
      expect((await caja(a, `${shiftId}/close`, cierre(b), sesion(b))).status).toBe(403)
      expect(await prisma.shift.findMany({ where: { venueId: a.venueId } })).toMatchObject([{ id: shiftId, status: 'OPEN' }])
      await prisma.shift.delete({ where: { id: shiftId } })
      expect((await caja(a, 'open', apertura(b), sesion(b))).status).toBe(403)
      expect(await prisma.shift.count({ where: { venueId: a.venueId } })).toBe(0)
    })

    // Hasta la 2.25.1, la activación a distancia cambia la sucursal de la terminal sin cerrar la sesión de la anterior.
    it('sí abre si la terminal ya es de A: una versión vieja que activaron a distancia', async () => {
      const { a, b } = await dosSucursales()
      await mover(b, a)
      expect((await caja(a, 'open', apertura(b), sesion(b))).status).toBe(201)
    })
  })
})

describe('hz:4c6cc82a:D11 · el efectivo de una mesa abierta sin internet queda en el turno en que se cobró', () => {
  const MIN = 60_000
  const hace = (min: number) => new Date(Date.now() - min * MIN)
  const unTurno = async (n: Negocio, abrio: Date, cerro: Date | null) =>
    (
      await prisma.shift.create({
        data: { venueId: n.venueId, staffId: n.staffId, status: cerro ? 'CLOSED' : 'OPEN', startTime: abrio, endTime: cerro },
      })
    ).id
  /** El turno A ya lo firmó otro aparato y B es el que está abierto cuando la terminal vuelve a tener internet. */
  async function dosTurnos({ desde = 120, abiertoB = true, desfase = 0 } = {}) {
    const n = await negocio()
    const mesa = await prisma.table.create({ data: { venueId: n.venueId, number: cuid(), capacity: 4, qrCode: cuid() } })
    const categoria = await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Cocina', slug: 'cocina' } })
    const { id: productId } = await prisma.product.create({
      data: { venueId: n.venueId, categoryId: categoria.id, name: 'Ensalada', sku: cuid(), price: 50 },
    })
    const a = await unTurno(n, hace(desde), hace(30))
    const b = await unTurno(n, hace(20), abiertoB ? null : hace(1))
    return { ...n, tableId: mesa.id, productId, a, b, desfase }
  }
  type Mundo = Awaited<ReturnType<typeof dosTurnos>>

  let seq = 0
  const paso = (min: number, type: string, payload: object) => ({
    id: cuid(),
    seq: ++seq,
    type,
    payload,
    createdAtLocal: Date.now() - min * MIN,
    ...(type === 'OPEN_TABLE' ? { edadMs: min * MIN } : {}),
  })
  const abrir = (m: Mundo, min: number, localOrderId: string) => paso(min, 'OPEN_TABLE', { tableId: m.tableId, covers: 2, localOrderId })
  const pedir = (m: Mundo, min: number, cuenta: object, ...llaves: string[]) =>
    paso(min, 'ADD_ITEMS', { ...cuenta, items: llaves.map(externalId => ({ productId: m.productId, quantity: 1, externalId })) })
  const cobrar = (min: number, cuenta: object, shiftIdDeLaVenta: string | null, amountCents = 5000) =>
    paso(min, 'PAY_CASH', { ...cuenta, amountCents, tipCents: 0, method: 'CASH', ...(shiftIdDeLaVenta ? { shiftIdDeLaVenta } : {}) })
  /** Sube la cola con el reloj de la terminal, que puede ir corrido (`desfase` minutos). */
  const todoEntro = async (m: Mundo, ...pasos: { createdAtLocal: number }[]) => {
    const corrido = m.desfase * MIN
    const conSuReloj = pasos.map(p => ({ ...p, createdAtLocal: p.createdAtLocal + corrido }))
    const r = await acuses(subir(m, conSuReloj, m.serial, m.venueId, Date.now() + corrido))
    expect(r.map(a => [a.status, a.errorCode])).toEqual(pasos.map(() => ['ACKED', undefined]))
    return r
  }
  const ventasDe = async (shiftId: string) => {
    const t = await prisma.shift.findUniqueOrThrow({ where: { id: shiftId } })
    return [Number(t.totalSales), t.totalOrders]
  }
  const avisos = (m: Mundo) => prisma.paymentEffect.count({ where: { venueId: m.venueId, kind: 'AVISO_TURNO_CERRADO' } })
  /** Aparte, a nombre de `turnoId`, con su aviso; los turnos que siguieron no cambian. */
  const quedoAparteDe = async (m: Mundo, turnoId: string, cuantos = 1) => {
    const guardados = await pagos(m)
    expect(guardados.map(p => [p.status, p.shiftId, p.posRawData])).toEqual(
      Array.from({ length: cuantos }, () => ['COMPLETED', null, expect.objectContaining({ ventaDeTurnoCerrado: turnoId })]),
    )
    expect(await avisos(m)).toBe(cuantos)
    expect(await ventasDe(m.b)).toEqual([0, 0])
    expect(await ventasDe(m.a)).toEqual([0, 0])
  }

  it('la cola entera: abrir, ronda y cobro en A, y sube con B abierto', async () => {
    const m = await dosTurnos()
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()), cobrar(50, { localOrderId }, m.a))
    await quedoAparteDe(m, m.a)
  })

  it.each([180, -180])('el reloj de la terminal va corrido %s minutos', async desfase => {
    const m = await dosTurnos({ desfase })
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()), cobrar(50, { localOrderId }, m.a))
    await quedoAparteDe(m, m.a)
  })

  it('la terminal estuvo más de un día sin internet', async () => {
    const m = await dosTurnos({ desde: 48 * 60 })
    const localOrderId = cuid()
    await todoEntro(
      m,
      abrir(m, 40 * 60, localOrderId),
      pedir(m, 40 * 60 - 1, { localOrderId }, cuid()),
      cobrar(39 * 60, { localOrderId }, m.a),
    )
    await quedoAparteDe(m, m.a)
  })

  it('la mesa sube en un envío y el cobro en otro', async () => {
    const m = await dosTurnos()
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()))
    await todoEntro(m, cobrar(50, { localOrderId }, m.a))
    await quedoAparteDe(m, m.a)
  })

  it('la cuenta se separó sin internet: los dos cobros', async () => {
    const m = await dosTurnos()
    const [localOrderId, nueva] = [cuid(), cuid()]
    const [abre, ronda] = [abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid(), cuid())]
    await todoEntro(
      m,
      abre,
      ronda,
      paso(55, 'SPLIT_ORDER', { localOrderId, itemRefs: [{ externalId: `sync:${ronda.id}:1` }], newLocalOrderId: nueva }),
      cobrar(50, { localOrderId }, m.a),
      cobrar(49, { localOrderId: nueva }, m.a),
    )
    await quedoAparteDe(m, m.a, 2)
  })

  it('la ronda tardía que cae en cuenta aparte y su cobro', async () => {
    const m = await dosTurnos()
    // La mesa se abrió en línea en A y otra caja ya la cobró.
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: cuid(),
        type: 'DINE_IN',
        shiftId: m.a,
        tableId: m.tableId,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        paidAmount: 50,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: hace(70),
      },
    })
    await todoEntro(m, pedir(m, 50, { orderId }, cuid()), cobrar(45, { orderId }, m.a))
    await quedoAparteDe(m, m.a)
    expect((await pagos(m))[0].orderId).not.toBe(orderId)
  })

  it('al subir no hay ningún turno abierto', async () => {
    const m = await dosTurnos({ abiertoB: false })
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()), cobrar(50, { localOrderId }, m.a))
    await quedoAparteDe(m, m.a)
  })

  /** Una cuenta que se abrió en línea en el turno `shiftId`. */
  const enLinea = async (m: Mundo, shiftId: string) =>
    (
      await prisma.order.create({
        data: { venueId: m.venueId, orderNumber: cuid(), shiftId, subtotal: 50, taxAmount: 0, total: 50, remainingBalance: 50 },
      })
    ).id

  // La terminal no se enteró de que cerró A y cobró ya en otro turno. Saber en cuál pide creerle a la hora con que otros aparatos abrieron, y con
  // una mal el cobro acababa en la caja de alguien más (Codex r5 a r7): queda como siempre, donde está su cuenta.
  describe('como siempre: la terminal cree seguir en A y cobró después de su cierre', () => {
    it('mesa y cobro en B, y sube con C abierto: entra a C', async () => {
      const m = await dosTurnos({ abiertoB: false })
      const c = await unTurno(m, hace(0.5), null)
      const localOrderId = cuid()
      await todoEntro(m, abrir(m, 10, localOrderId), pedir(m, 9, { localOrderId }, cuid()), cobrar(8, { localOrderId }, m.a))
      expect(await ventasDe(c)).toEqual([50, 1])
    })

    it('la mesa sube sin ningún turno abierto: aparte, a nombre del que mandó la terminal', async () => {
      const m = await dosTurnos({ abiertoB: false })
      const localOrderId = cuid()
      await todoEntro(m, abrir(m, 10, localOrderId), pedir(m, 9, { localOrderId }, cuid()))
      const c = await unTurno(m, hace(0.5), null)
      await todoEntro(m, cobrar(8, { localOrderId }, m.a))
      await quedoAparteDe(m, m.a)
      expect(await ventasDe(c)).toEqual([0, 0])
    })

    it('mesa abierta EN LÍNEA en A: aparte, a nombre de A', async () => {
      const m = await dosTurnos()
      await todoEntro(m, cobrar(5, { orderId: await enLinea(m, m.a) }, m.a))
      await quedoAparteDe(m, m.a)
    })
  })

  const laCajaDe = (m: Mundo, shiftId: string, openedAt: Date, closedAt: Date | null) =>
    prisma.cashDrawerSession.create({
      data: {
        venueId: m.venueId,
        shiftId,
        openedByStaffId: m.staffId,
        openedByName: 'Ana',
        startingAmount: 0,
        openedAt,
        closedAt,
        status: closedAt ? 'CLOSED' : 'OPEN',
      },
    })
  const elCajon = async (m: Mundo) =>
    (await prisma.cashDrawerEvent.findMany({ where: { venueId: m.venueId }, orderBy: { posteriorAlCierre: 'desc' } })).map(e => [
      e.sessionId,
      e.posteriorAlCierre,
      Number(e.amount),
    ])

  // Codex r5 #1: quien abrió B sin internet tenía el reloj atrasado.
  it('cobrado antes de que cerrara A: es de A aunque B diga que abrió antes', async () => {
    const m = await dosTurnos()
    await prisma.shift.update({ where: { id: m.b }, data: { startTime: hace(80) } })
    const deA = await laCajaDe(m, m.a, hace(120), hace(30))
    await laCajaDe(m, m.b, hace(80), null)
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()), cobrar(50, { localOrderId }, m.a))
    expect((await pagos(m)).map(p => [p.shiftId, p.posRawData])).toEqual([[null, { ventaDeTurnoCerrado: m.a }]])
    // En el cajón de A, como posterior a su cierre: esos movimientos traen su propio aviso (`avisosDeCaja`).
    expect(await elCajon(m)).toEqual([[deA.id, true, 50]])
    expect(await ventasDe(m.b)).toEqual([0, 0])
  })

  // Codex r6 #2 y r7 #1: C (o las dos) se abrió con el reloj atrasado y sale como abierta antes de que B cerrara.
  it.each([
    ['C', 20],
    ['B y C', 130],
  ])('tres turnos y %s con la hora de apertura atrasada: la cuenta de B se queda en B', async (_caso, abrioB) => {
    const m = await dosTurnos({ abiertoB: false })
    await prisma.shift.update({ where: { id: m.b }, data: { startTime: hace(abrioB) } })
    const c = await unTurno(m, hace(15), null)
    await todoEntro(m, cobrar(8, { orderId: await enLinea(m, m.b) }, m.a))
    await quedoAparteDe(m, m.b)
    expect(await ventasDe(c)).toEqual([0, 0])
  })

  /** A se cerró desde una terminal: si no tenía internet, el SERVIDOR lo fecha al llegar, pero trae a qué hora cerró. */
  const cerradaEnLaTerminal = (m: Mundo, min: number, state: 'APPLIED' | 'CONFLICT') =>
    prisma.tpvShiftOperation.create({
      data: {
        venueId: m.venueId,
        kind: 'CLOSE',
        terminalSerial: m.serial,
        actorStaffId: m.staffId,
        requestHash: 'x',
        shiftId: m.a,
        state,
        requestJson: { isOfflineReplay: true, closedAtLocal: hace(min).toISOString() },
      },
    })

  it.each([
    ['después de ese cierre: entra a la caja que se abrió después', 60, 'APPLIED', (m: Mundo) => m.b],
    ['antes de ese cierre: es de A', 100, 'APPLIED', (m: Mundo) => m.a],
    ['después, pero ese cierre no valió (otra persona la cerró en línea más tarde): es de A', 60, 'CONFLICT', (m: Mundo) => m.a],
  ] as const)('A se cerró sin internet y se cobró %s', async (_caso, cobrado, estado, suyo) => {
    const m = await dosTurnos()
    await cerradaEnLaTerminal(m, 80, estado)
    const localOrderId = cuid()
    await todoEntro(
      m,
      abrir(m, cobrado + 2, localOrderId),
      pedir(m, cobrado + 1, { localOrderId }, cuid()),
      cobrar(cobrado, { localOrderId }, m.a),
    )
    if (suyo(m) === m.a) return quedoAparteDe(m, m.a)
    expect(await ventasDe(m.b)).toEqual([50, 1])
  })

  // Las dos terminales van 5 min atrasadas: una cerró A y abrió B con internet, y por su hora B sale abierta antes de ese cobro. La hora de cierre
  // va también con internet (Codex r7 #2 y r8).
  describe('A la cerró y B la abrió una terminal atrasada, y se cobró justo antes', () => {
    const atrasadas = async () => {
      const m = await dosTurnos({ desfase: -5 })
      await prisma.shift.update({ where: { id: m.b }, data: { startTime: hace(34) } })
      await cerradaEnLaTerminal(m, 35, 'APPLIED')
      return m
    }

    it('en una cuenta de A: sigue siendo de A', async () => {
      const m = await atrasadas()
      await todoEntro(m, cobrar(32, { orderId: await enLinea(m, m.a) }, m.a))
      await quedoAparteDe(m, m.a)
    })

    it('en una mesa sin internet: el cajón de B no lo espera, como siempre', async () => {
      const m = await atrasadas()
      await laCajaDe(m, m.a, hace(120), hace(30))
      await laCajaDe(m, m.b, hace(34), null)
      const localOrderId = cuid()
      await todoEntro(m, abrir(m, 34, localOrderId), pedir(m, 33, { localOrderId }, cuid()), cobrar(32, { localOrderId }, m.a))
      expect(await ventasDe(m.b)).toEqual([50, 1])
      expect(await elCajon(m)).toEqual([])
    })
  })

  // Codex r5 #2: cobró con A cerrada y B sin abrir. Ese billete lo recibe quien abre B, como siempre.
  it('cobrado entre los dos turnos: entra a la caja que se abrió después', async () => {
    const m = await dosTurnos()
    await laCajaDe(m, m.a, hace(120), hace(30))
    const deB = await laCajaDe(m, m.b, hace(20), null)
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 27, localOrderId), pedir(m, 26, { localOrderId }, cuid()), cobrar(25, { localOrderId }, m.a))
    expect(await ventasDe(m.b)).toEqual([50, 1])
    expect(await elCajon(m)).toEqual([[deB.id, false, 50]])
    expect(await avisos(m)).toBe(0)
  })

  // Las anteriores a la 2.25.1 no mandan su reloj: su hora no prueba nada y el cobro se queda donde está su cuenta, como siempre.
  it.each([
    ['de A, con el reloj adelantado', (m: Mundo) => m.a, 10],
    ['de B, con el reloj en la hora de C', (m: Mundo) => m.b, 0.2],
  ] as const)('terminal que no manda su reloj, cuenta %s: el cobro queda en ese turno', async (_caso, suyo, min) => {
    const m = await dosTurnos({ abiertoB: false })
    const c = await unTurno(m, hace(0.5), null)
    const orderId = await enLinea(m, suyo(m))
    expect((await acuses(subir(m, [cobrar(min, { orderId }, m.a)]))).map(r => r.status)).toEqual(['ACKED'])
    await quedoAparteDe(m, suyo(m))
    expect(await ventasDe(c)).toEqual([0, 0])
  })

  // Con más de un día sin internet el pago no guarda la hora del aparato: lo que lo distingue es la marca de su turno.
  it('ni el corte parcial de la caja de B ni su detalle en el panel enseñan lo que se cobró en A', async () => {
    const m = await dosTurnos({ desde: 48 * 60 })
    const deA = await laCajaDe(m, m.a, hace(48 * 60), hace(30))
    const deB = await laCajaDe(m, m.b, hace(20), null)
    const [vieja, deHoy] = [cuid(), cuid()]
    await todoEntro(
      m,
      abrir(m, 40 * 60, vieja),
      pedir(m, 40 * 60 - 1, { localOrderId: vieja }, cuid(), cuid()),
      cobrar(39 * 60, { localOrderId: vieja }, m.a, 10000),
      paso(10, 'CLEAR_TABLE', { tableId: m.tableId }),
      abrir(m, 9, deHoy),
      pedir(m, 8, { localOrderId: deHoy }, cuid()),
      cobrar(7, { localOrderId: deHoy }, m.b),
    )
    // El de A «llegó después» a su caja; el de B, a la suya.
    expect(await elCajon(m)).toEqual([
      [deA.id, true, 100],
      [deB.id, false, 50],
    ])
    const { tenderBreakdown } = await getTenderBreakdown(m.venueId, hace(20), new Date(), deB.id)
    expect(tenderBreakdown).toEqual([{ method: 'CASH', total: 50, tips: 0 }])
    // Ni aunque después se devuelva una parte por transferencia, sin turno abierto: esa devolución no lleva la marca.
    const [deLaVieja, deLaDeHoy] = (await pagos(m)).sort((x, y) => Number(y.amount) - Number(x.amount))
    await prisma.payment.create({
      data: {
        venueId: m.venueId,
        orderId: deLaVieja.orderId,
        amount: -10,
        tipAmount: 0,
        method: 'BANK_TRANSFER',
        type: 'REFUND',
        status: 'COMPLETED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -10,
      },
    })
    const detalle = await getShiftById(m.venueId, m.b)
    expect(detalle.orders.map((o: { id: string }) => o.id)).toEqual([deLaDeHoy.orderId])
    expect(detalle.topProducts).toEqual([{ name: 'Ensalada', quantity: 1, revenue: 50 }])
  })

  it('lo que no cambia: mesa y cobro en B, aunque la terminal todavía crea estar en A', async () => {
    const m = await dosTurnos()
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 10, localOrderId), pedir(m, 9, { localOrderId }, cuid()), cobrar(8, { localOrderId }, m.a))
    expect((await pagos(m)).map(p => [p.shiftId, p.posRawData])).toEqual([[m.b, null]])
    expect([await ventasDe(m.b), await avisos(m)]).toEqual([[50, 1], 0])
  })

  it.each([
    ['declarando B', (m: Mundo) => m.b],
    ['sin declarar turno (terminal de antes)', () => null],
  ])('lo que no cambia: mesa abierta sin internet en A y cobrada en B, %s', async (_caso, declarado) => {
    const m = await dosTurnos()
    const localOrderId = cuid()
    await todoEntro(m, abrir(m, 60, localOrderId), pedir(m, 59, { localOrderId }, cuid()), cobrar(5, { localOrderId }, declarado(m)))
    expect((await pagos(m)).map(p => [p.shiftId, p.posRawData])).toEqual([[m.b, null]])
    expect([await ventasDe(m.b), await avisos(m)]).toEqual([[50, 1], 0])
  })

  it('varias cajas: el turno de la cuenta es el de otra caja', async () => {
    const m = await dosTurnos({ abiertoB: false })
    const barra = await prisma.cashRegister.create({ data: { venueId: m.venueId, name: 'Barra' } })
    const { id: deBarra } = await prisma.shift.create({
      data: { venueId: m.venueId, staffId: m.staffId, status: 'OPEN', startTime: hace(15), cashRegisterId: barra.id },
    })
    const { id: orderId } = await prisma.order.create({
      data: { venueId: m.venueId, orderNumber: cuid(), shiftId: deBarra, subtotal: 50, taxAmount: 0, total: 50, remainingBalance: 50 },
    })
    await todoEntro(m, cobrar(10, { orderId }, m.b))
    await quedoAparteDe(m, m.b)
    expect(await ventasDe(deBarra)).toEqual([0, 0])
  })

  it('mesa abierta EN LÍNEA en A, cobrada sin internet en B, y sube con C abierto: queda a nombre de B', async () => {
    const m = await dosTurnos({ abiertoB: false })
    const c = await unTurno(m, hace(0.5), null)
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: cuid(),
        type: 'DINE_IN',
        shiftId: m.a,
        tableId: m.tableId,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        createdAt: hace(60),
      },
    })
    await todoEntro(m, cobrar(10, { orderId }, m.b))
    await quedoAparteDe(m, m.b)
    expect(await ventasDe(c)).toEqual([0, 0])
  })
})
