/**
 * hz:dfe25992:D34 · Con la app y Postgres reales: la CLIENTA reserva mesa en la página, la cambia y la cancela desde su liga, o paga su
 * depósito, y al negocio le queda UNA campana por persona y por movimiento. El correo va simulado.
 */
import request from 'supertest'
import { NotificationType, Prisma, StaffRole } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'

const mockCorreo = jest.fn(async () => true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => mockCorreo }) }))
jest.mock(
  '@/services/whatsapp.service',
  () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? jest.fn(async () => undefined) }),
)
const mockAviso = jest.fn(async (..._a: unknown[]) => true)
jest.mock('@/services/resend.service', () => ({
  ...jest.requireActual('@/services/resend.service'),
  sendNotificationEmail: (...a: unknown[]) => mockAviso(...a),
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const RUN = Date.now()
const slug = `itest-aviso-mesa-${RUN}`
const llaveDeResend = process.env.RESEND_API_KEY
let orgId: string | undefined
let venueId: string
let n = 0
const personas: Partial<Record<StaffRole, string>> = {}

const visitante = () => `10.81.${Math.floor(++n / 250)}.${n % 250}`
const api = (ruta = '') => `/api/v1/public/venues/${slug}/reservations${ruta}`
/** Una hora en punto: `dias` adelante, a las `h` UTC. */
const hora = (dias: number, h: number) => {
  const d = new Date(Date.now() + dias * 86_400_000)
  d.setUTCHours(h, 0, 0, 0)
  return d
}
const reservar = (inicio: Date, body: object = {}) =>
  request(app)
    .post(api())
    .set('cf-connecting-ip', visitante())
    .send({
      guestName: 'Ana López',
      guestPhone: '5500000000',
      guestEmail: `ana-${RUN}@ejemplo.mx`,
      startsAt: inicio.toISOString(),
      endsAt: new Date(inicio.getTime() + 3_600_000).toISOString(),
      duration: 60,
      partySize: 4,
      ...body,
    })
const avisos = () => prisma.notification.findMany({ where: { venueId, type: NotificationType.RESERVATION_ONLINE_TABLE }, take: 100 })
/** El aviso sale sin que la respuesta lo espere: se le da hasta 5 s. */
async function esperarAvisos(cuantos: number) {
  for (let i = 0; i < 50; i++) {
    const hay = await avisos()
    if (hay.length >= cuantos) return hay
    await new Promise(r => setTimeout(r, 100))
  }
  return avisos()
}
/** Para lo que NO debe llegar. */
const unRato = () => new Promise(r => setTimeout(r, 700))

beforeAll(async () => {
  process.env.RESEND_API_KEY = 're_prueba'
  orgId = (await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })).id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: orgId, type: 'RESTAURANT', timezone: 'UTC', status: 'ACTIVE', seatCapExempt: true },
    })
  ).id
  await prisma.reservationSettings.create({
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 5,
      allowCustomerReschedule: true,
      allowCustomerCancel: true,
      minHoursBeforeCancel: 0,
      googleCalendarPushEnabled: false,
      operatingHours: Object.fromEntries(
        ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
          d,
          { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
        ]),
      ) as Prisma.InputJsonValue,
    },
  })
  for (const role of [StaffRole.MANAGER, StaffRole.HOST, StaffRole.CASHIER, StaffRole.WAITER, StaffRole.KITCHEN]) {
    const s = await prisma.staff.create({
      data: { email: `${role.toLowerCase()}-${RUN}@negocio.com.mx`, firstName: role, lastName: 'D34', active: true },
    })
    personas[role] = s.id
    await prisma.staffVenue.create({ data: { staffId: s.id, venueId, role, active: true } })
  }
})
beforeEach(() => mockAviso.mockClear())
afterEach(async () => {
  if (!venueId) return
  await unRato()
  await prisma.notification.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (llaveDeResend === undefined) delete process.env.RESEND_API_KEY
  else process.env.RESEND_API_KEY = llaveDeResend
  if (venueId) {
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  await prisma.staff.deleteMany({ where: { id: { in: Object.values(personas) } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('la clienta y su mesa en línea', () => {
  it('reserva y cancela: un aviso por persona y por movimiento, a quien recibe a los clientes', async () => {
    const r = await reservar(hora(7, 20))
    expect([r.status, r.body.status]).toEqual([201, 'CONFIRMED'])
    const nuevas = await esperarAvisos(3)
    // De fábrica también la CAJERA atiende la agenda (hz:0e9fdf20:D25); mesero y cocina, no.
    expect(nuevas.map(a => a.recipientId).sort()).toEqual([personas.MANAGER, personas.HOST, personas.CASHIER].sort())
    expect(nuevas[0].title).toMatch(/^Nueva reserva de mesa: 4 personas, .* a las 20:00$/)
    expect(nuevas[0].message).toBe('Ana L. reservó en línea.')
    const { id } = await prisma.reservation.findFirstOrThrow({ where: { venueId } })
    expect(nuevas[0].actionUrl).toContain(`reservations/${id}`)

    const cancelar = () =>
      request(app)
        .post(api(`/${r.body.cancelSecret}/cancel`))
        .set('cf-connecting-ip', visitante())
        .send({})
    expect((await cancelar()).status).toBe(200)
    expect((await esperarAvisos(6)).filter(a => a.title.startsWith('Cancelaron'))).toHaveLength(3)
    // La página repite su cancelación al perder la respuesta: nada nuevo.
    expect((await cancelar()).status).toBe(200)
    await unRato()
    expect(await avisos()).toHaveLength(6)
    // Faltan 7 días: nunca por correo.
    expect(mockAviso).not.toHaveBeenCalled()
  })

  it('con apartado: moverla avisa una vez, aunque llegue dos veces la misma confirmación', async () => {
    const r = await reservar(hora(7, 20))
    await esperarAvisos(3)
    const { id, duration } = await prisma.reservation.findFirstOrThrow({ where: { venueId } })
    const inicio = hora(8, 18)
    const hold = await prisma.slotHold.create({
      data: {
        venueId,
        startsAt: inicio,
        endsAt: new Date(inicio.getTime() + duration * 60_000), // lo que dura su mesa lo dice el SERVIDOR
        productIds: [],
        partySize: 4,
        heldForReservationId: id,
        expiresAt: new Date(Date.now() + 600_000),
      },
    })
    const mover = () =>
      request(app)
        .post(api(`/${r.body.cancelSecret}/reschedule`))
        .set('cf-connecting-ip', visitante())
        .send({ startsAt: inicio.toISOString(), holdId: hold.id })
    const primera = await mover()
    expect([primera.status, primera.body.message]).toEqual([200, undefined])
    const cambios = (await esperarAvisos(6)).filter(a => a.title.startsWith('Cambió'))
    expect(cambios).toHaveLength(3)
    expect(cambios[0].title).toContain('a las 18:00')
    expect(cambios[0].message).toMatch(/Antes era el .* a las 20:00\.$/)
    expect((await mover()).status).toBe(200)
    await unRato()
    expect(await avisos()).toHaveLength(6)
  })

  it('para dentro de menos de 24 h, también por correo', async () => {
    const pronto = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 3_600_000) * 3_600_000)
    expect((await reservar(pronto)).status).toBe(201)
    await esperarAvisos(3)
    // La campanita sale primero; los correos, uno tras otro después.
    for (let i = 0; i < 50 && mockAviso.mock.calls.length < 3; i++) await new Promise(r => setTimeout(r, 100))
    expect(mockAviso).toHaveBeenCalledTimes(3)
    expect(mockAviso.mock.calls.map(c => c[0])).toContain(`host-${RUN}@negocio.com.mx`)
  })

  it('con depósito: callado hasta que paga; el aviso repetido de Stripe no avisa otra vez', async () => {
    const r = await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-D34-${RUN}`,
        channel: 'WEB',
        status: 'PENDING',
        startsAt: hora(7, 20),
        endsAt: hora(7, 21),
        blockedEndsAt: hora(7, 21),
        duration: 60,
        partySize: 2,
        guestName: 'Luis',
        depositAmount: 200,
        depositStatus: 'PENDING',
        checkoutSessionId: `cs_d34_${RUN}`,
      },
    })
    const pago = (id: string) =>
      processStripeConnectWebhookEvent({
        id,
        type: 'checkout.session.completed',
        account: 'acct_d34',
        livemode: false,
        data: {
          id: `cs_d34_${RUN}`,
          payment_status: 'paid',
          payment_intent: `pi_d34_${RUN}`,
          metadata: { type: 'reservation_deposit' },
        },
      } as any)
    try {
      await pago(`evt_d34_${RUN}`)
      const nuevas = await esperarAvisos(3)
      expect(nuevas).toHaveLength(3)
      expect(nuevas[0].title).toMatch(/^Nueva reserva de mesa: 2 personas/)
      await pago(`evt_d34_${RUN}`)
      await unRato()
      expect(await avisos()).toHaveLength(3)
    } finally {
      await prisma.processedStripeEvent.deleteMany({ where: { stripeEventId: `evt_d34_${RUN}` } })
      await prisma.moneyAnomaly.deleteMany({ where: { reservationId: r.id } })
    }
  })

  it('cancelar la que nunca pagó su depósito no avisa', async () => {
    const r = await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-D34B-${RUN}`,
        channel: 'WEB',
        status: 'PENDING',
        startsAt: hora(7, 20),
        endsAt: hora(7, 21),
        blockedEndsAt: hora(7, 21),
        duration: 60,
        guestName: 'Luis',
        depositAmount: 200,
        depositStatus: 'PENDING',
      },
    })
    const c = await request(app)
      .post(api(`/${r.cancelSecret}/cancel`))
      .set('cf-connecting-ip', visitante())
      .send({})
    expect(c.status).toBe(200)
    await unRato()
    expect(await avisos()).toHaveLength(0)
  })
})
