/**
 * hz:a71fa74a:D7: la página escoge el número de su apartado antes de pedirlo. Si la respuesta se pierde, la clienta reserva con ÉL
 * (`holdIdSinConfirmar`) en vez de chocar con su propio apartado durante diez minutos.
 */
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn(async () => true) }) }))
jest.mock(
  '@/services/whatsapp.service',
  () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? jest.fn(async () => undefined) }),
)
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const RUN = Date.now()
const slug = `itest-apartado-${RUN}`
let orgId: string | undefined
let venueId: string | undefined
let productId: string
let otroServicio: string
let n = 0

/** Como los hace la página: cuid v1. */
const miId = () => `c${Date.now().toString(36)}${String(++n).padStart(16, '0')}`
const hora = (h: number, min = 0) => {
  const d = new Date(Date.now() + 7 * 86_400_000)
  d.setUTCHours(h, min, 0, 0)
  return { startsAt: d.toISOString(), endsAt: new Date(d.getTime() + 3_600_000).toISOString() }
}
const apartar = (body: object) =>
  request(app)
    .post(`/api/v1/public/venues/${slug}/reservations/hold`)
    .send({ productIds: [productId], partySize: 1, ...body })
const reservar = (body: object) =>
  request(app)
    .post(`/api/v1/public/venues/${slug}/reservations`)
    .send({
      guestName: 'Ana',
      guestPhone: '5500000000',
      guestEmail: `ana-${RUN}@ejemplo.mx`,
      productId,
      duration: 60,
      partySize: 1,
      ...body,
    })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: org.id, timezone: 'UTC', status: 'ACTIVE', seatCapExempt: true },
    })
  ).id
  await prisma.reservationSettings.create({
    data: { venueId, publicBookingEnabled: true, minNoticeMin: 0, maxAdvanceDays: 60, capacityMode: 'pacing', pacingMaxPerSlot: 1 },
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })
  const servicio = (sku: string) =>
    prisma.product.create({
      data: {
        venueId: venueId!,
        categoryId: cat.id,
        name: sku,
        sku: `${sku}-${RUN}`,
        price: 100,
        availableOnline: true,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
      },
    })
  productId = (await servicio('FACIAL')).id
  otroServicio = (await servicio('MASAJE')).id
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (venueId) {
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('apartar con el número que escogió la página', () => {
  it('lo guarda con ese número', async () => {
    const holdId = miId()
    const r = await apartar({ ...hora(15), holdId })
    expect([r.status, r.body.holdId]).toEqual([201, holdId])
  })

  it('sin número (página de antes), lo pone el SERVIDOR', async () => {
    const r = await apartar(hora(15))
    expect(r.status).toBe(201)
    expect(r.body.holdId).toMatch(/^c[a-z0-9]{24}$/)
  })

  it.each(['1', 'x'.repeat(25), `c${'A'.repeat(24)}`, `c${'a'.repeat(200)}`])('un número mal formado se rechaza: %s', async holdId => {
    expect((await apartar({ ...hora(15), holdId })).status).toBe(400)
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })

  it('el mismo pedido repetido, uno tras otro o a la vez, devuelve el mismo apartado', async () => {
    const pedido = { ...hora(15), holdId: miId() }
    const a = await apartar(pedido)
    const b = await apartar(pedido)
    expect([b.status, b.body.holdId, b.body.expiresAt]).toEqual([201, a.body.holdId, a.body.expiresAt])

    const juntos = { ...hora(18), holdId: miId() }
    const dos = await Promise.all([apartar(juntos), apartar(juntos)])
    expect(dos.map(r => [r.status, r.body.holdId])).toEqual([
      [201, juntos.holdId],
      [201, juntos.holdId],
    ])
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(2)
  })

  it('un número ya usado para otra hora, otro servicio o ya vencido no se reusa: 409', async () => {
    const holdId = miId()
    await apartar({ ...hora(15), holdId })
    expect((await apartar({ ...hora(18), holdId })).status).toBe(409)
    expect((await apartar({ ...hora(15), productIds: [otroServicio], holdId })).status).toBe(409)
    await prisma.slotHold.update({ where: { id: holdId }, data: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await apartar({ ...hora(15), holdId })).status).toBe(409)
  })
})

describe('reservar sin saber si el apartado quedó', () => {
  it('quedó y la respuesta se perdió: usa el suyo y lo consume', async () => {
    const holdId = miId()
    await apartar({ ...hora(15), holdId })
    // Así chocaba: con su propio apartado puesto, la reserva sin número no pasa.
    expect((await reservar(hora(15))).status).toBe(409)

    const r = await reservar({ ...hora(15), holdIdSinConfirmar: holdId })
    expect(r.status).toBe(201)
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })

  it('nunca llegó, o ya venció: reserva sin apartado', async () => {
    expect((await reservar({ ...hora(15), holdIdSinConfirmar: miId() })).status).toBe(201)

    const vencido = miId()
    await apartar({ ...hora(18), holdId: vencido })
    await prisma.slotHold.update({ where: { id: vencido }, data: { expiresAt: new Date(Date.now() - 1000) } })
    expect((await reservar({ ...hora(18), holdIdSinConfirmar: vencido })).status).toBe(201)
  })

  it('no abre la puerta: la hora que apartó otra persona sigue ocupada', async () => {
    await apartar({ ...hora(15), holdId: miId() })
    expect((await reservar({ ...hora(15), holdIdSinConfirmar: miId() })).status).toBe(409)
  })

  it('el apartado confirmado conserva su regla: si ya no existe, 409', async () => {
    expect((await reservar({ ...hora(15), holdId: miId() })).status).toBe(409)
  })
})
