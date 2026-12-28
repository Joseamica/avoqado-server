/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · R16: al elegir a la clienta en una venta, la caja pregunta si trae hoy un anticipo pagado que
 * nadie le ha descontado, o si la cuenta de su cita ya está abierta y ya lo descuenta. La busca por su ficha o por su teléfono (casi
 * ninguna reserva trae ficha) y siempre contesta las dos listas.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

import '../../__helpers__/integration-setup'
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import { Prisma, type Reservation } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import logger from '@/config/logger'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { anticiposSinUsarDeLaClienta, devolverAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { venueEndOfDay, venueStartOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const ZONA = 'America/Mexico_City'
const pesos = (n: number) => new Prisma.Decimal(n)
/** A tantas horas del principio del día del negocio. */
const alas = (h: number) => new Date(venueStartOfDay(ZONA).getTime() + h * HORA)

describe('D1 · la caja se entera del anticipo sin usar (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string
  let otraSucursal: string
  const personas: Record<string, string> = {}
  let corte: string
  let tinte: string
  let peinado: string
  let corteDeLaOtra: string
  let server: Server
  let n = 0

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Una cita de hoy con $300 de anticipo pedido por RECEPCIÓN y pagado, agendada por teléfono: sin ficha. */
  const cita = (startsAt: Date, extra: Extra = {}): Promise<Reservation> =>
    prisma.reservation.create({
      data: {
        venueId,
        productId: corte,
        confirmationCode: `ITEST-D1C-${RUN}-${++n}`,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HORA),
        blockedEndsAt: new Date(startsAt.getTime() + HORA),
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        statusLog: [],
        depositAmount: pesos(300),
        depositStatus: 'PAID',
        depositRequestedAt: new Date(Date.now() - 2 * HORA),
        depositPaidAt: new Date(Date.now() - HORA),
        depositProcessorRef: `pi_d1c_${RUN}_${n}`,
        ...extra,
      },
    })
  const clienta = async (data: Partial<Prisma.CustomerUncheckedCreateInput> = {}) =>
    (await prisma.customer.create({ data: { venueId, firstName: 'Ana', ...data } })).id
  /** Un celular que nadie más usa en la corrida, sin lada. */
  const telefono = () => `55${String(RUN).slice(-5)}${String(++n).padStart(3, '0')}`

  const consultar = (customerId: string, rol: 'CASHIER' | 'KITCHEN' = 'CASHIER', sucursal = venueId) => {
    const token = jwt.sign({ sub: personas[rol], orgId, venueId, role: rol }, process.env.ACCESS_TOKEN_SECRET as string, {
      expiresIn: '15m',
    })
    return request(server)
      .get(`/api/v1/mobile/venues/${sucursal}/customers/${customerId}/unused-deposits`)
      .set('Authorization', `Bearer ${token}`)
      .then(r => r)
  }
  const trae = async (customerId: string) => {
    const r = await consultar(customerId)
    expect(r.status).toBe(200)
    return (r.body.deposits as Array<{ reservationId: string }>).map(d => d.reservationId)
  }

  const NADA = { deposits: [], accounts: [] }
  const leer = async (customerId: string) => (await consultar(customerId)).body
  const llega = async (r: Reservation) => {
    const { orderId } = await checkInReservationAndOpenOrder({
      venueId: r.venueId,
      reservationId: r.id,
      actor: { type: 'HUMAN', staffId: personas.CASHIER },
      source: 'DASHBOARD',
      now: new Date(),
    })
    return orderId!
  }
  /** Ana ya llegó a su peinado de $800: su cuenta está abierta con los $300 descontados y faltan $500. */
  const conSuCuenta = async (extra: Extra = {}) => {
    const ana = await clienta()
    const suya = await cita(alas(16), { customerId: ana, productId: peinado, ...extra })
    return { ana, suya, orderId: await llega(suya) }
  }
  const abona = (orderId: string, cuanto: number, propina = 0) =>
    payCashOrder(venueId, orderId, {
      amount: cuanto * 100,
      tip: propina * 100,
      staffId: personas.CASHIER,
      idempotencyKey: randomUUID(),
    } as Parameters<typeof payCashOrder>[2])
  const falta = async (customerId: string) => (await leer(customerId)).accounts.map((c: { remaining: string }) => c.remaining)

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST D1C', email: `itest-d1c-${RUN}@test.com`, phone: '5550000000' } })).id
    const sucursal = async (slug: string) =>
      (await prisma.venue.create({ data: { name: slug, slug, organizationId: orgId!, timezone: ZONA, seatCapExempt: true } })).id
    ;[venueId, otraSucursal] = [await sucursal(`itest-d1c-${RUN}`), await sucursal(`itest-d1c-otra-${RUN}`)]
    for (const role of ['CASHIER', 'KITCHEN'] as const)
      personas[role] = (
        await prisma.staff.create({
          data: {
            email: `itest-d1c-${role}-${RUN}@example.test`,
            firstName: role,
            lastName: 'D1',
            organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
            venues: { create: { venueId, role, active: true } },
          },
        })
      ).id
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1c-${RUN}` } })
    const servicio = async (name: string, price = 350, suya = { venueId, categoryId }) =>
      (
        await prisma.product.create({
          data: { ...suya, sku: `${name}-${RUN}`, name, type: 'APPOINTMENTS_SERVICE', duration: 60, price: pesos(price) },
        })
      ).id
    ;[corte, tinte, peinado] = [await servicio('Corte'), await servicio('Tinte'), await servicio('Peinado', 800)]
    // hz:0e9fdf20:D4: sin servicio no sale en ninguna caja; las de la otra sucursal llevan uno para que cuente la sucursal.
    const otra = await prisma.menuCategory.create({ data: { venueId: otraSucursal, name: 'Servicios', slug: `d1c-otra-${RUN}` } })
    corteDeLaOtra = await servicio('Corte', 350, { venueId: otraSucursal, categoryId: otra.id })
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    if (!orgId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    const deLaPrueba = { venue: { organizationId: orgId } }
    await step(() =>
      prisma.activityLog.deleteMany({ where: { OR: [{ organizationId: orgId }, { venueId: { in: [venueId, otraSucursal] } }] } }),
    )
    await step(() => prisma.payment.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.order.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.reservation.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.venueTenderType.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.customer.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.product.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.menuCategory.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.staffVenue.deleteMany({ where: deLaPrueba }))
    await step(() => prisma.venue.deleteMany({ where: { organizationId: orgId } }))
    await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
    await step(() => prisma.staff.deleteMany({ where: { id: { in: Object.values(personas) } } }))
    await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('por su ficha: dice de quién es, a qué hora, qué servicio y cuánto; nada más', async () => {
    const ana = await clienta({ lastName: 'López' })
    const suya = await cita(alas(16), { customerId: ana, guestName: null, productIds: [corte, tinte] })
    const { status, body } = await consultar(ana)
    expect(status).toBe(200)
    expect(body).toEqual({
      deposits: [
        {
          reservationId: suya.id,
          guestName: 'Ana López',
          startsAt: alas(16).toISOString(),
          serviceName: 'Corte + Tinte',
          amount: '300',
          isTableOrder: false,
          paidWhenBooking: false,
        },
      ],
      accounts: [],
    })
  })

  it('por su teléfono, sin ficha en la cita: con y sin +52, en los dos lados', async () => {
    for (const [enLaFicha, enLaCita] of [
      ['', '+52'],
      ['+52', ''],
      ['', ''],
      ['+521', '+52'],
    ]) {
      const celular = telefono()
      const ana = await clienta({ phone: `${enLaFicha}${celular}` })
      const suya = await cita(alas(16), { guestPhone: `${enLaCita}${celular}` })
      expect(await trae(ana)).toEqual([suya.id])
    }
  })

  it('su cita quedó en otra ficha con el mismo teléfono: también', async () => {
    const celular = telefono()
    const [ana, repetida] = [await clienta({ phone: celular }), await clienta({ phone: `+52${celular}` })]
    // El teléfono de la ficha manda sobre el que se dejó en la cita (R12).
    const suya = await cita(alas(10), { customerId: repetida, guestPhone: telefono() })
    expect(await trae(ana)).toEqual([suya.id])
  })

  it('dos citas el mismo día: las dos, en orden de hora, hasta el último minuto del día', async () => {
    const ana = await clienta()
    const [noche, temprano] = [
      await cita(new Date(venueEndOfDay(ZONA).getTime() - 60_000), { customerId: ana }),
      await cita(alas(0), { customerId: ana, productId: tinte }),
    ]
    expect(await trae(ana)).toEqual([temprano.id, noche.id])
  })

  it('no salen la de ayer, la de mañana ni la de otra sucursal', async () => {
    const celular = telefono()
    const ana = await clienta({ phone: celular })
    await cita(new Date(alas(0).getTime() - 60_000), { customerId: ana })
    await cita(new Date(venueEndOfDay(ZONA).getTime() + 60_000), { customerId: ana })
    await cita(alas(16), { venueId: otraSucursal, productId: corteDeLaOtra, guestPhone: celular })
    expect(await trae(ana)).toEqual([])
  })

  it.each<[string, Extra]>([
    ['sin pagar', { depositStatus: 'PENDING', depositPaidAt: null }],
    ['ya contestado', { status: 'CHECKED_IN', depositSettledAt: new Date() }],
    ['devolviéndose', { refundStatus: 'PENDING' }],
    ['cancelada', { status: 'CANCELLED' }],
  ])('no sale uno %s', async (_caso, extra) => {
    const ana = await clienta()
    await cita(alas(16), { customerId: ana, ...extra })
    expect(await trae(ana)).toEqual([])
  })

  it('su cuenta nació sin él: sí sale; ya con su llegada, que lo descuenta: no', async () => {
    const [ana, bea] = [await clienta(), await clienta()]
    const sinEl = await cita(alas(16), { customerId: ana, status: 'CHECKED_IN' })
    await prisma.order.create({
      data: { venueId, reservationId: sinEl.id, orderNumber: `D1C-${RUN}`, subtotal: 350, taxAmount: 0, total: 350 },
    })
    expect(await trae(ana)).toEqual([sinEl.id])

    const conEl = await cita(alas(16), { customerId: bea })
    expect(await trae(bea)).toEqual([conEl.id])
    const llegada = await checkInReservationAndOpenOrder({
      venueId,
      reservationId: conEl.id,
      actor: { type: 'HUMAN', staffId: personas.CASHIER },
      source: 'DASHBOARD',
      now: new Date(),
    })
    expect(llegada).toMatchObject({ orderCreated: true, orderId: expect.any(String) })
    expect(await trae(bea)).toEqual([])
  })

  it('un día con muchas: a la clienta 21, buscada por su teléfono, sí la encuentra; de las suyas, contesta 20', async () => {
    const celular = telefono()
    const ana = await clienta({ phone: celular })
    for (let i = 0; i < 20; i++) await cita(new Date(alas(8).getTime() + i * 60_000), { guestPhone: telefono() })
    const suya = await cita(alas(20), { guestPhone: celular })
    expect(await trae(ana)).toEqual([suya.id])

    const muchas = await clienta()
    const suyas: Reservation[] = []
    for (let i = 0; i < 21; i++) suyas.push(await cita(new Date(alas(9).getTime() + i * 60_000), { customerId: muchas }))
    expect(await trae(muchas)).toHaveLength(20)

    // Ya con su cuenta, igual: las 20 primeras, en orden de hora.
    for (const r of [...suyas].reverse()) await llega(r)
    const { deposits, accounts } = await leer(muchas)
    expect(deposits).toEqual([])
    expect(accounts.map((c: { reservationId: string }) => c.reservationId)).toEqual(suyas.slice(0, 20).map(r => r.id))
  })

  it('si un día trae más de los que se leen, queda dicho en el registro', async () => {
    const aviso = [expect.stringContaining('[ANTICIPOS EN LA CAJA]'), expect.objectContaining({ venueId: otraSucursal })] as const
    const ana = await clienta({ venueId: otraSucursal })
    const modelo = await cita(alas(16), { venueId: otraSucursal, productId: corteDeLaOtra })
    const repetir = (cuantas: number) =>
      prisma.reservation.createMany({
        data: Array.from({ length: cuantas }, () => ({
          ...(modelo as unknown as Prisma.ReservationCreateManyInput),
          id: undefined,
          confirmationCode: `ITEST-D1C-${RUN}-${++n}`,
          cancelSecret: undefined,
        })),
      })
    await repetir(490)
    await anticiposSinUsarDeLaClienta({ venueId: otraSucursal, customerId: ana })
    expect(logger.warn).not.toHaveBeenCalledWith(...aviso)
    await repetir(10)
    expect(await anticiposSinUsarDeLaClienta({ venueId: otraSucursal, customerId: ana })).toEqual(NADA)
    expect(logger.warn).toHaveBeenCalledWith(...aviso)
  })

  it('sin teléfono, sin coincidencias, de otra sucursal o que no existe: las dos listas vacías, nunca un error', async () => {
    const celular = telefono()
    const ajena = await clienta({ venueId: otraSucursal, phone: celular })
    for (const guestPhone of [null, celular]) {
      await cita(alas(16), { guestPhone })
      await llega(await cita(alas(17), { guestPhone }))
    }
    for (const id of [await clienta(), await clienta({ phone: telefono() }), await clienta({ phone: 'sin número' }), ajena, 'no-existe']) {
      const { status, body } = await consultar(id)
      expect({ status, body }).toEqual({ status: 200, body: NADA })
    }
  })

  describe('la cuenta de su cita ya está abierta con lo pagado en línea descontado', () => {
    it('al marcar su llegada: sale con lo descontado y lo que falta, y ya no como anticipo sin usar', async () => {
      const { ana, suya, orderId } = await conSuCuenta()
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      expect(await leer(ana)).toEqual({
        deposits: [],
        accounts: [
          {
            reservationId: suya.id,
            orderId,
            orderNumber,
            isTableOrder: false,
            paidWhenBooking: false,
            guestName: 'Ana',
            startsAt: alas(16).toISOString(),
            serviceName: 'Peinado',
            productIds: [peinado],
            amount: '300',
            remaining: '500',
          },
        ],
      })
    })

    it.each<[string, Extra, boolean]>([
      ['lo pagó al reservar', { depositRequestedAt: null }, true],
      ['se lo pidió el personal', {}, false],
    ])('dice si %s, antes de llegar y en su cuenta (hz:0e9fdf20:D4)', async (_caso, extra, paidWhenBooking) => {
      const ana = await clienta()
      const suya = await cita(alas(16), { customerId: ana, ...extra })
      expect(await leer(ana)).toMatchObject({ deposits: [{ paidWhenBooking }], accounts: [] })
      await llega(suya)
      expect(await leer(ana)).toMatchObject({ deposits: [], accounts: [{ paidWhenBooking }] })
    })

    it('su cita tiene mesa: lo dice antes de llegar, y después lo dice su cuenta, aunque la cita ya no la tenga', async () => {
      const { id: tableId } = await prisma.table.create({ data: { venueId, number: '1', capacity: 2, qrCode: `d1c-${RUN}` } })
      const ana = await clienta()
      const suya = await cita(alas(16), { customerId: ana, tableId })
      expect(await leer(ana)).toMatchObject({ deposits: [{ reservationId: suya.id, isTableOrder: true }], accounts: [] })

      const orderId = await llega(suya)
      await prisma.reservation.update({ where: { id: suya.id }, data: { tableId: null } })
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      expect(await leer(ana)).toMatchObject({ deposits: [], accounts: [{ orderId, orderNumber, isTableOrder: true }] })
    })

    it('con varios servicios: cada uno una vez, y descuenta sólo hasta lo que vale la cuenta', async () => {
      const { ana } = await conSuCuenta({ productId: corte, productIds: [corte, tinte, corte], depositAmount: pesos(2000) })
      expect((await leer(ana)).accounts).toMatchObject([{ productIds: [corte, tinte], amount: '1050', remaining: '0' }])
    })

    it('con un abono dice lo que falta; cobrada completa sigue saliendo, en 0', async () => {
      const { ana, orderId } = await conSuCuenta()
      await abona(orderId, 200)
      expect(await falta(ana)).toEqual(['300'])
      await abona(orderId, 300)
      expect(await falta(ana)).toEqual(['0'])
      expect((await leer(ana)).accounts).toMatchObject([{ orderId, amount: '300' }])
    })

    it('la propina de un abono no baja lo que falta, aunque después se agregue algo', async () => {
      const { ana, orderId } = await conSuCuenta()
      await abona(orderId, 200, 50)
      expect(await falta(ana)).toEqual(['300'])
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [{ customName: 'Shampoo', customUnitPriceCents: 10_000, quantity: 1 }], version, true)
      expect(await falta(ana)).toEqual(['400'])
    })

    it.each<[string, (r: Reservation, orderId: string) => Promise<unknown>]>([
      ['cancelada su cuenta', (_r, id) => prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } })],
      [
        'deshecha su llegada',
        r =>
          deshacerLlegada({
            venueId,
            reservationId: r.id,
            actor: { type: 'HUMAN', staffId: personas.CASHIER },
            source: 'DASHBOARD',
            now: new Date(),
          }),
      ],
    ])('%s: vuelve a ser un anticipo sin usar', async (_caso, sinCuenta) => {
      const { ana, suya, orderId } = await conSuCuenta()
      await sinCuenta(suya, orderId)
      expect(await leer(ana)).toMatchObject({ deposits: [{ reservationId: suya.id }], accounts: [] })
    })

    it('lo pagado al reservar en línea: igual que un anticipo, antes y después de llegar (hz:0e9fdf20:D4)', async () => {
      const ana = await clienta()
      const suya = await cita(alas(16), { customerId: ana, productId: peinado, depositRequestedAt: null })
      expect(await leer(ana)).toMatchObject({ deposits: [{ reservationId: suya.id, amount: '300' }], accounts: [] })
      const orderId = await llega(suya)
      expect(await leer(ana)).toMatchObject({ deposits: [], accounts: [{ orderId, amount: '300', remaining: '500' }] })
    })

    it('pagó todo al reservar: antes de llegar no hay nada que avisar; con su cuenta, sale en 0 (hz:0e9fdf20:D4)', async () => {
      const ana = await clienta()
      const suya = await cita(alas(16), {
        customerId: ana,
        productId: peinado,
        depositRequestedAt: null,
        depositAmount: pesos(800),
        cobroAceptado: { v: 1, total: '800.00', hoy: '800.00', enLaCita: '0.00', precioVariable: false },
      })
      expect(await leer(ana)).toEqual(NADA)
      const orderId = await llega(suya)
      expect(await leer(ana)).toMatchObject({ deposits: [], accounts: [{ orderId, amount: '800', remaining: '0' }] })
    })

    it('sin nada pagado en línea: no sale, aunque ya abonó en la caja', async () => {
      const { ana, orderId } = await conSuCuenta({
        depositAmount: null,
        depositStatus: null,
        depositRequestedAt: null,
        depositPaidAt: null,
        depositProcessorRef: null,
      })
      await abona(orderId, 200)
      expect(await leer(ana)).toEqual(NADA)
    })

    it('la de ayer, la de mañana y la de otra sucursal: no', async () => {
      const celular = telefono()
      const ana = await clienta({ phone: celular })
      for (const startsAt of [new Date(alas(0).getTime() - 60_000), new Date(venueEndOfDay(ZONA).getTime() + 60_000)]) {
        const suya = await cita(alas(16), { customerId: ana })
        await llega(suya)
        await prisma.reservation.update({ where: { id: suya.id }, data: { startsAt } })
      }
      const deLaOtra = await cita(alas(16), { venueId: otraSucursal, productId: corteDeLaOtra, guestPhone: celular })
      expect(await llega(deLaOtra)).toEqual(expect.any(String))
      expect(await leer(ana)).toEqual(NADA)
    })

    it('por su teléfono, sin ficha en la cita; y con dos citas, cada una en su lista', async () => {
      const celular = telefono()
      const ana = await clienta({ phone: celular })
      const [conCuenta, sinUsar] = [await cita(alas(10), { guestPhone: `+52${celular}` }), await cita(alas(18), { guestPhone: celular })]
      await llega(conCuenta)
      expect(await leer(ana)).toMatchObject({ deposits: [{ reservationId: sinUsar.id }], accounts: [{ reservationId: conCuenta.id }] })
    })

    it('devuelto lo pagado en línea, que anula su cuenta: no sale en ninguna', async () => {
      const { ana, suya } = await conSuCuenta()
      await devolverAnticipo({ venueId, reservationId: suya.id, staffId: personas.CASHIER })
      expect(await leer(ana)).toEqual(NADA)
    })
  })

  it('la CAJERA sí la lee; sin permiso de crear ventas, o en una sucursal donde no trabaja, no', async () => {
    const ana = await clienta()
    await cita(alas(16), { customerId: ana })
    expect((await consultar(ana)).status).toBe(200)
    expect((await consultar(ana, 'KITCHEN')).status).toBe(403)
    expect((await consultar(ana, 'CASHIER', otraSucursal)).status).toBe(403)
  })
})
