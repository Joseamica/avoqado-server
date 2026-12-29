/**
 * hz:a71fa74a:D7: la página escoge el número de su apartado antes de pedirlo. Si la respuesta se pierde, la clienta reserva con ÉL
 * (`holdIdSinConfirmar`) en vez de chocar con su propio apartado durante diez minutos.
 */
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'

const mockCorreo = jest.fn(async () => true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => mockCorreo }) }))
jest.mock(
  '@/services/whatsapp.service',
  () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? jest.fn(async () => undefined) }),
)
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

// Abierto siempre: las fechas salen de hoy y el horario de fábrica cierra el domingo.
const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)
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
// Cada petición, otro visitante: el tope público (5 reservas por minuto) es por IP real.
const visitante = () => `10.80.${Math.floor(++n / 250)}.${n % 250}`
const apartar = (body: object) =>
  request(app)
    .post(`/api/v1/public/venues/${slug}/reservations/hold`)
    .set('cf-connecting-ip', visitante())
    .send({ productIds: [productId], partySize: 1, ...body })
const reservar = (body: object) =>
  request(app)
    .post(`/api/v1/public/venues/${slug}/reservations`)
    .set('cf-connecting-ip', visitante())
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
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 1,
      operatingHours: todoElDia,
    },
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

// Auditoría r1 #2, #3 y #5: la cita guarda el número de su apartado. El mismo envío repetido recibe la MISMA cita, y un apartado que
// llega cuando su cita ya existe no se guarda.
describe('la respuesta de la reserva también se pierde', () => {
  const conLugares = (n: number) => prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: n } })
  const citas = () => prisma.reservation.count({ where: { venueId } })
  beforeEach(() => mockCorreo.mockClear())
  afterEach(() => conLugares(1))

  it.each([
    ['sin confirmar', 'holdIdSinConfirmar', 1],
    ['sin confirmar', 'holdIdSinConfirmar', 2],
    ['confirmado', 'holdId', 1],
    ['confirmado', 'holdId', 2],
  ])('vuelve a tocar con su apartado %s (%s, %i lugares): recibe la misma cita, un solo aviso', async (_c, campo, lugares) => {
    await conLugares(lugares as number)
    const numero = miId()
    await apartar({ ...hora(15), holdId: numero })
    const primera = await reservar({ ...hora(15), [campo as string]: numero })
    expect(primera.status).toBe(201)
    const avisos = mockCorreo.mock.calls.length
    const segunda = await reservar({ ...hora(15), [campo as string]: numero })
    expect([segunda.status, segunda.body]).toEqual([201, primera.body])
    expect(await citas()).toBe(1)
    expect(mockCorreo.mock.calls.length).toBe(avisos)
  })

  it('debe el anticipo en el local (negocio sin cobro en línea): la misma respuesta, con lo que debe', async () => {
    await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'deposit', depositFixedAmount: 50 } })
    const numero = miId()
    const primera = await reservar({ ...hora(15), cobroPorServicio: true, aPagarHoyEsperado: 0, holdIdSinConfirmar: numero })
    expect([primera.status, primera.body.owesAtVenue]).toEqual([201, true])
    const segunda = await reservar({ ...hora(15), cobroPorServicio: true, aPagarHoyEsperado: 0, holdIdSinConfirmar: numero })
    await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'none', depositFixedAmount: null } })
    expect([segunda.status, segunda.body]).toEqual([201, primera.body])
  })

  // hz:0e9fdf20:D1: el anticipo lo pidió el personal después; la clienta no reservó para pagar en el local.
  it('si entre los dos envíos el personal le pidió un anticipo, no se lee como «paga en el local»', async () => {
    const numero = miId()
    const primera = await reservar({ ...hora(15), cobroPorServicio: true, aPagarHoyEsperado: 0, holdIdSinConfirmar: numero })
    expect([primera.status, primera.body.owesAtVenue]).toEqual([201, false])
    await prisma.reservation.updateMany({
      where: { venueId, confirmationCode: primera.body.confirmationCode },
      data: { depositAmount: 50, depositStatus: 'PENDING', depositRequestedAt: new Date() },
    })
    const segunda = await reservar({ ...hora(15), cobroPorServicio: true, aPagarHoyEsperado: 0, holdIdSinConfirmar: numero })
    expect([segunda.status, segunda.body]).toEqual([201, primera.body])
  })

  it('los dos envíos a la vez, con y sin apartado guardado: una cita para los dos', async () => {
    await conLugares(3)
    for (const [h, guardado] of [
      [15, true],
      [18, false],
    ] as const) {
      const numero = miId()
      if (guardado) await apartar({ ...hora(h), holdId: numero })
      const pedido = { ...hora(h), holdIdSinConfirmar: numero }
      const dos = await Promise.all([reservar(pedido), reservar(pedido)])
      expect(dos.map(r => r.status)).toEqual([201, 201])
      expect(dos[0].body.confirmationCode).toBe(dos[1].body.confirmationCode)
    }
    expect(await citas()).toBe(2)
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })

  it('el apartado y su reserva a la vez, en cualquier orden: una cita y ningún apartado suelto', async () => {
    await conLugares(3)
    for (let i = 0; i < 6; i++) {
      const numero = miId()
      const [, cita] = await Promise.all([
        apartar({ ...hora(9 + i), holdId: numero }),
        reservar({ ...hora(9 + i), holdIdSinConfirmar: numero }),
      ])
      expect(cita.status).toBe(201)
    }
    expect(await citas()).toBe(6)
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })

  it('el apartado llega cuando su cita ya quedó: no ocupa otro lugar', async () => {
    await conLugares(2)
    const numero = miId()
    expect((await reservar({ ...hora(15), holdIdSinConfirmar: numero })).status).toBe(201)
    expect((await apartar({ ...hora(15), holdId: numero })).status).toBe(409)
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })

  it('el mismo número para otra hora, o con la cita ya cancelada: 409 y ninguna cita nueva', async () => {
    await conLugares(3)
    const numero = miId()
    await reservar({ ...hora(15), holdIdSinConfirmar: numero })
    const otra = await reservar({ ...hora(18), holdIdSinConfirmar: numero })
    expect([otra.status, otra.body.cancelSecret]).toEqual([409, undefined])
    await prisma.reservation.updateMany({ where: { venueId }, data: { status: 'CANCELLED' } })
    expect((await reservar({ ...hora(15), holdIdSinConfirmar: numero })).status).toBe(409)
    expect(await citas()).toBe(1)
  })

  it('una mesa (sin servicio, no se aparta): vuelve a tocar y recibe la misma reserva, aunque ya llenó la última mesa', async () => {
    // hz:dfe25992:D22: un restaurante con servicios activos ya no recibe reservas de mesa en línea; aquí, sin servicios y con una mesa de 4.
    const servicios = (active: boolean) => prisma.product.updateMany({ where: { venueId }, data: { active } })
    await conLugares(9)
    await servicios(false)
    const mesa = await prisma.table.create({ data: { venueId: venueId!, number: '1', capacity: 4, qrCode: `qr-${RUN}` } })
    try {
      const pedido = { ...hora(20), productId: undefined, partySize: 4, holdIdSinConfirmar: miId() }
      const primera = await reservar(pedido)
      expect(primera.status).toBe(201)
      expect((await reservar({ ...pedido, holdIdSinConfirmar: miId() })).body.code).toBe('SIN_MESA')
      const segunda = await reservar(pedido)
      expect([segunda.status, segunda.body]).toEqual([201, primera.body])
      expect(await citas()).toBe(1)
    } finally {
      await prisma.table.delete({ where: { id: mesa.id } })
      await servicios(true)
    }
  })

  it('sin número (página o integración de antes), dos envíos siguen siendo dos citas', async () => {
    await conLugares(2)
    expect((await reservar(hora(15))).status).toBe(201)
    expect((await reservar(hora(15))).status).toBe(201)
    expect(await citas()).toBe(2)
  })
})
