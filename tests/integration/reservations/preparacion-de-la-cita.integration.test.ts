/**
 * hz:bea1acdf:D1: la preparación que el dueño le puso a un servicio ocupa la agenda también mientras una clienta reserva, no sólo cuando su
 * cita ya quedó. Servicio de 60 min con 15 de preparación: quien viene después empieza a las 11:15, no a las 11:00.
 *
 * hz:99f43982:D3: y no sólo contra otra cita; también contra la clase que da esa persona, su calendario y el del negocio.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { Prisma } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { otroDia } from '@/services/reservation/ratoAbierto'
import { createReservation, rescheduleAppointmentReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getAvailableSlots } from '@/services/dashboard/reservationAvailability.service'
import { abrirCitaPorPagar } from '@/services/reservation/citaPorPagar.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'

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
jest.mock('@/services/payments/provider-registry', () => ({
  getProvider: () => ({
    createCheckoutSession: async (_c: unknown, p: any) => ({
      id: `cs_${p.idempotencyKey}`,
      url: 'https://pagar.example.test',
      expiresAt: p.expiresAt,
    }),
  }),
}))

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const slug = `itest-preparacion-${RUN}`
const fecha = otroDia(formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd'), 7)
const semana = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
    d,
    { enabled: true, ranges: [{ open: '09:00', close: '22:00' }] },
  ]),
)
const BASE = `/api/v1/public/venues/${slug}`
const LLENO = [409, 'Este horario ya no está disponible. Por favor elige otro horario.']
let orgId: string | undefined
let venueId: string | undefined
let categoryId: string
let n = 0

// Cada petición, otra visitante: el tope público es por IP real.
const publico = (metodo: 'get' | 'post', ruta: string) =>
  (metodo === 'get' ? request(app).get(BASE + ruta) : request(app).post(BASE + ruta)).set(
    'cf-connecting-ip',
    `10.84.${Math.floor(++n / 250)}.${n % 250}`,
  )
const rato = (hora: string, minutos = 60) => {
  const inicio = fromZonedTime(`${fecha}T${hora}:00`, TZ)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + minutos * 60_000).toISOString() }
}
const servicio = async (bufferAfterMin: number, duration = 60) =>
  (
    await prisma.product.create({
      data: {
        ...{ venueId: venueId!, categoryId, name: `P${++n}`, sku: `P-${n}-${RUN}` },
        ...{ price: 100, availableOnline: true, type: 'APPOINTMENTS_SERVICE' as const, duration, bufferAfterMin },
      },
    })
  ).id
const reservar = (ids: string[], hora: string, minutos = 60, mas: object = {}) =>
  publico('post', '/reservations').send({
    guestName: 'Ana',
    guestPhone: '5500000000',
    partySize: 1,
    productId: ids[0],
    ...(ids.length > 1 ? { productIds: ids } : {}),
    duration: minutos,
    cobroPorServicio: true,
    ...rato(hora, minutos),
    ...mas,
  })
const apartar = (ids: string[], hora: string, minutos = 60, mas: object = {}) =>
  publico('post', '/reservations/hold').send({ productIds: ids, partySize: 1, ...rato(hora, minutos), ...mas })
const confirmar = async (apartado: { body: { holdId: string } }, ids: string[], hora: string, minutos = 60) =>
  reservar(ids, hora, minutos, { holdId: apartado.body.holdId })
const apartarCambio = (secreto: string, hora: string) => publico('post', `/reservations/${secreto}/reschedule/hold`).send(rato(hora))
const mover = (secreto: string, hora: string, holdId?: string) =>
  publico('post', `/reservations/${secreto}/reschedule`).send({ startsAt: rato(hora).startsAt, holdId })
const dijo = (r: { status: number; body: any }) => [r.status, r.body.message]
const enHora = (d: Date | string) => formatInTimeZone(new Date(d), TZ, 'HH:mm')
const horas = async (id: string, minutos = 60) =>
  (await publico('get', `/availability?date=${fecha}&duration=${minutos}&productId=${id}&type=appointment`)).body.slots.map(
    (s: { startsAt: string }) => enHora(s.startsAt),
  )
/** Cada cita guardada: empieza, termina para la clienta, y hasta cuándo ocupa la agenda. */
const agenda = async () =>
  (await prisma.reservation.findMany({ where: { venueId }, orderBy: { startsAt: 'asc' } })).map(r =>
    [r.startsAt, r.endsAt, r.blockedEndsAt].map(enHora).join(' '),
  )
const ajustar = (data: object) => prisma.reservationSettings.update({ where: { venueId }, data })
const delPersonal = (writeOrigin: 'DASHBOARD' | 'MCP', id: string, hora: string, mas: object = {}) => {
  const { startsAt, endsAt } = rato(hora)
  return createReservation(
    venueId!,
    { startsAt: new Date(startsAt), endsAt: new Date(endsAt), duration: 60, productId: id, guestName: 'Ana', ...mas },
    { writeOrigin },
  )
}

const conAnticipo = async (hacer: (merchant: { id: string }) => Promise<void>) => {
  await ajustar({ depositMode: 'deposit', depositPercentage: 50 })
  const { id: providerId } = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    update: {},
  })
  const comercio = await prisma.ecommerceMerchant.create({
    data: {
      ...{ venueId: venueId!, businessName: slug, contactEmail: `${slug}@example.test`, publicKey: `pk_test_${slug}` },
      ...{ secretKeyHash: `hash-${slug}`, providerId, providerCredentials: {}, chargesEnabled: true },
    },
  })
  try {
    await hacer(comercio)
  } finally {
    await prisma.reservationCheckout.deleteMany({ where: { venueId } })
    await ajustar({ depositMode: 'none', depositPercentage: null })
    await prisma.ecommerceMerchant.delete({ where: { id: comercio.id } })
  }
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  await prisma.reservationSettings.create({
    // Sin cupo configurado, como nace un negocio de citas: una a la vez.
    data: {
      ...{ venueId, publicBookingEnabled: true, minNoticeMin: 0, maxAdvanceDays: 60, slotIntervalMin: 15 },
      ...{ capacityMode: 'pacing', pacingMaxPerSlot: null, minHoursBeforeCancel: null, operatingHours: semana },
    },
  })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })).id
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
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

describe('la preparación de la otra clienta', () => {
  it('🔴 A apartó las 10:00 y escribe sus datos: B no aparta ni reserva las 11:00, sí las 11:15', async () => {
    const id = await servicio(15)
    const a = await apartar([id], '10:00')
    expect(dijo(await apartar([id], '11:00'))).toEqual(LLENO)
    expect(dijo(await reservar([id], '11:00'))).toEqual(LLENO)
    const b = await apartar([id], '11:15')
    expect(b.status).toBe(201)
    expect((await confirmar(a, [id], '10:00')).status).toBe(201)
    expect((await confirmar(b, [id], '11:15')).status).toBe(201)
    expect(await agenda()).toEqual(['10:00 11:00 11:15', '11:15 12:15 12:30'])
  })

  it('🔴 A ya reservó y B trae la lista de antes: igual', async () => {
    const id = await servicio(15)
    expect((await reservar([id], '10:00')).status).toBe(201)
    expect(dijo(await apartar([id], '11:00'))).toEqual(LLENO)
    expect(dijo(await reservar([id], '11:00'))).toEqual(LLENO)
    expect((await reservar([id], '11:15')).status).toBe(201)
  })

  it('🔴 mientras A tiene su apartado, la lista no ofrece las 11:00, y lo que ofrece sí se puede apartar', async () => {
    const id = await servicio(15)
    await apartar([id], '10:00')
    const lista = await horas(id)
    expect(lista).not.toContain('11:00')
    expect(lista.filter((h: string) => h >= '10:00')[0]).toBe('11:15')
    expect((await apartar([id], '11:15')).status).toBe(201)
  })

  it('🔴 dos servicios: cuenta la preparación más larga', async () => {
    const [corta, larga] = [await servicio(15, 30), await servicio(45, 30)]
    await apartar([corta, larga], '10:00')
    expect(dijo(await apartar([corta], '11:30', 30))).toEqual(LLENO)
    expect((await apartar([corta], '11:45', 30)).status).toBe(201)
  })

  it('🔴 con otro servicio que no la lleva, también', async () => {
    const [id, otro] = [await servicio(15, 30), await servicio(0, 30)]
    expect((await reservar([id, otro], '10:00')).status).toBe(201)
    expect(dijo(await reservar([id, otro], '11:00'))).toEqual(LLENO)
    expect((await reservar([id, otro], '11:15')).status).toBe(201)
  })

  it('🔴 con cupo de dos, la tercera a las 11:00 no cabe; con lugar, sí', async () => {
    const id = await servicio(15)
    await ajustar({ pacingMaxPerSlot: 2 })
    try {
      expect((await reservar([id], '10:00')).status).toBe(201)
      expect((await apartar([id], '11:00')).status).toBe(201)
      expect((await apartar([id], '10:00')).status).toBe(409)
      expect(dijo(await reservar([id], '11:00'))).toEqual(LLENO)
    } finally {
      await ajustar({ pacingMaxPerSlot: null })
    }
  })
})

describe('la preparación de la suya contra la que sigue', () => {
  it('🔴 con una cita o un apartado a las 11:00, no cabe a las 10:00: sí a las 9:45', async () => {
    const id = await servicio(15)
    const b = await apartar([id], '11:00')
    expect(dijo(await apartar([id], '10:00'))).toEqual(LLENO)
    expect(dijo(await reservar([id], '10:00'))).toEqual(LLENO)
    expect((await confirmar(b, [id], '11:00')).status).toBe(201)
    expect(dijo(await apartar([id], '10:00'))).toEqual(LLENO)
    expect(dijo(await reservar([id], '10:00'))).toEqual(LLENO)
    expect((await reservar([id], '09:45')).status).toBe(201)
    expect(await agenda()).toEqual(['09:45 10:45 11:00', '11:00 12:00 12:15'])
  })
})

describe('dos a la vez', () => {
  it.each([
    ['apartan', apartar],
    ['reservan sin apartar', reservar],
  ])('🔴 %s las 10:00 y las 11:00: entra una', async (_caso, pedir) => {
    const id = await servicio(15)
    for (let i = 0; i < 5; i++) {
      const dos = await Promise.all([pedir([id], '10:00'), pedir([id], '11:00')])
      expect(dos.map(r => r.status).sort()).toEqual([201, 409])
      expect((await prisma.reservation.count({ where: { venueId } })) + (await prisma.slotHold.count({ where: { venueId } }))).toBe(1)
      await prisma.reservation.deleteMany({ where: { venueId } })
      await prisma.slotHold.deleteMany({ where: { venueId } })
    }
  })
})

describe('su propio apartado', () => {
  // La página no supo si su apartado quedó y mandó la reserva sin él; el apartado se guardó justo antes que la cita (Codex r1 #4).
  it.each([
    ['con un lugar', null],
    ['con dos, y la preparación de otra en el primero', 2],
  ])('🔴 si llegó tarde, no le quita el lugar a su misma cita: %s', async (_caso, pacingMaxPerSlot) => {
    const id = await servicio(15)
    await ajustar({ pacingMaxPerSlot })
    if (pacingMaxPerSlot) await reservar([id], '10:00')
    const suyo = (await apartar([id], '11:00')).body.holdId
    const { startsAt, endsAt } = rato('11:00')
    await createReservation(
      venueId!,
      { startsAt: new Date(startsAt), endsAt: new Date(endsAt), duration: 60, productId: id, guestName: 'Ana' },
      { writeOrigin: 'PUBLIC', numeroDeApartado: suyo },
    ).finally(() => ajustar({ pacingMaxPerSlot: null }))
    expect(await agenda()).toContain('11:00 12:00 12:15')
    expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)
  })
})

describe('cambiar de hora desde su liga', () => {
  it('🔴 no se cambia, con apartado ni sin él, a la preparación de otra; sí a las 11:15', async () => {
    const id = await servicio(15)
    const { body: mia } = await reservar([id], '16:00')
    await apartar([id], '10:00')
    expect(dijo(await apartarCambio(mia.cancelSecret, '11:00'))).toEqual(LLENO)
    expect(dijo(await mover(mia.cancelSecret, '11:00'))).toEqual(LLENO)
    const cambio = await apartarCambio(mia.cancelSecret, '11:15')
    expect((await mover(mia.cancelSecret, '11:15', cambio.body.holdId)).status).toBe(200)
    expect(await agenda()).toEqual(['11:15 12:15 12:30'])
  })

  it('🔴 lo que aparta para cambiarse guarda su preparación, y la suya no cae encima de otra', async () => {
    const id = await servicio(15)
    const { body: mia } = await reservar([id], '16:00')
    expect((await apartarCambio(mia.cancelSecret, '10:00')).status).toBe(201)
    expect(dijo(await apartar([id], '11:00'))).toEqual(LLENO)
    expect((await apartar([id], '13:00')).status).toBe(201)
    expect(dijo(await apartarCambio(mia.cancelSecret, '12:00'))).toEqual(LLENO)
    expect(dijo(await mover(mia.cancelSecret, '12:00'))).toEqual(LLENO)
  })

  it('una hora después de la suya: no choca consigo misma', async () => {
    const id = await servicio(15)
    const { body: mia } = await reservar([id], '10:00')
    const cambio = await apartarCambio(mia.cancelSecret, '11:00')
    expect((await mover(mia.cancelSecret, '11:00', cambio.body.holdId)).status).toBe(200)
    expect((await mover(mia.cancelSecret, '11:15')).status).toBe(200)
    expect(await agenda()).toEqual(['11:15 12:15 12:30'])
  })
})

describe('la cita con anticipo en línea', () => {
  it('su apartado ya trae la preparación: no se cuenta dos veces', async () => {
    const id = await servicio(15)
    await conAnticipo(async () => {
      const vio = { aPagarHoyEsperado: 50, aPagarEnLaCitaEsperado: 50 }
      const abierta = await reservar([id], '10:00', 60, { ...vio, holdId: (await apartar([id], '10:00')).body.holdId })
      expect([abierta.status, abierta.body.checkoutUrl]).toEqual([201, 'https://pagar.example.test'])
      expect((await prisma.slotHold.findMany({ where: { venueId } })).map(h => enHora(h.endsAt))).toEqual(['11:15'])
      expect(dijo(await apartar([id], '11:00'))).toEqual(LLENO)
      expect(await horas(id)).toContain('11:15')
      expect((await apartar([id], '11:15')).status).toBe(201)
    })
  })

  it.each([
    ['con un lugar', null],
    ['con dos, y la preparación de otra en el primero', 2],
  ])('🔴 si su apartado llegó tarde, tampoco le quita el lugar al pagar: %s', async (_caso, pacingMaxPerSlot) => {
    const id = await servicio(15)
    if (pacingMaxPerSlot) await reservar([id], '10:00')
    await ajustar({ pacingMaxPerSlot })
    const suyo = (await apartar([id], '11:00')).body.holdId
    const { startsAt, endsAt } = rato('11:00')
    await conAnticipo(async merchant => {
      await abrirCitaPorPagar({
        venue: { id: venueId!, slug, website: null },
        data: { startsAt: new Date(startsAt), endsAt: new Date(endsAt), duration: 60, productId: id, guestName: 'Ana', partySize: 1 },
        contexto: { paymentPolicyOverride: { deposits: (await getReservationSettings(venueId!)).deposits }, cobroAceptado: {} } as any,
        ...{ holdId: null, numero: suyo, customerId: undefined, fingerprint: null, description: 'Reserva' },
        merchant: await prisma.ecommerceMerchant.findUniqueOrThrow({ where: { id: merchant.id }, include: { provider: true } }),
        ...{ depositAmount: new Prisma.Decimal(50), extrasCotizados: new Prisma.Decimal(0) },
      } as any)
      // Uno solo, el de su pago: el que llegó tarde no se queda ocupando otro lugar.
      expect((await prisma.slotHold.findMany({ where: { venueId } })).map(h => enHora(h.endsAt))).toEqual(['12:15'])
    }).finally(() => ajustar({ pacingMaxPerSlot: null }))
  })
})

describe('lo que no cambia', () => {
  it('sin preparación, dos citas pegadas entran: apartadas o reservadas, en cualquier orden', async () => {
    const id = await servicio(0)
    const a = await apartar([id], '11:00')
    const b = await apartar([id], '10:00')
    expect([a.status, b.status, (await reservar([id], '12:00')).status]).toEqual([201, 201, 201])
    expect((await confirmar(a, [id], '11:00')).status).toBe(201)
    expect((await confirmar(b, [id], '10:00')).status).toBe(201)
    expect(await agenda()).toEqual(['10:00 11:00 11:00', '11:00 12:00 12:00', '12:00 13:00 13:00'])
  })

  it('el apartado guarda el fin que ve la clienta: los que ya estaban vivos al publicar siguen sirviendo', async () => {
    const id = await servicio(15)
    const a = await apartar([id], '10:00')
    expect((await prisma.slotHold.findMany({ where: { venueId } })).map(h => enHora(h.endsAt))).toEqual(['11:00'])
    expect((await confirmar(a, [id], '10:00')).status).toBe(201)
  })

  it('RECEPCIÓN ve las 11:00 y las agenda, con el apartado o la cita de las 10:00; la IA también', async () => {
    const id = await servicio(15)
    await apartar([id], '10:00')
    const lista = await getAvailableSlots(
      venueId!,
      fecha,
      { duration: 60, productId: id, productIds: [id], ignoreMinNotice: true },
      await getReservationSettings(venueId!),
      TZ,
    )
    // Su lista completa, la de siempre: cada 15 min desde las 11:00 hasta la última que termina al cierre.
    expect(lista.map(s => enHora(s.startsAt))).toEqual(
      Array.from({ length: 41 }, (_, i) => `${11 + Math.floor(i / 4)}:${String((i % 4) * 15).padStart(2, '0')}`),
    )
    const deLaIA = await delPersonal('MCP', id, '11:00')
    await prisma.reservation.delete({ where: { id: deLaIA.id } })
    await delPersonal('DASHBOARD', id, '11:00')
    const otra = await delPersonal('MCP', id, '18:00')
    await rescheduleAppointmentReservation({
      ...{ venueId: venueId!, reservationId: otra.id, newStartsAt: new Date(rato('12:00').startsAt) },
      ...{ rescheduledBy: 'IA', writeOrigin: 'MCP' },
    })
    expect(await agenda()).toEqual(['11:00 12:00 12:15', '12:00 13:00 13:15'])
  })
})

describe('agenda por profesionista', () => {
  const personal: string[] = []
  const alta = async (id: string) => {
    const persona = await prisma.staff.create({
      data: { firstName: `S${++n}`, lastName: 'P', email: `s${n}-${RUN}@test.mx`, organizations: { create: { organizationId: orgId! } } },
    })
    personal.push(persona.id)
    const { id: staffVenueId } = await prisma.staffVenue.create({ data: { staffId: persona.id, venueId: venueId!, role: 'WAITER' } })
    await prisma.productStaff.create({ data: { venueId: venueId!, productId: id, staffVenueId } })
    await prisma.staffSchedule.create({ data: { venueId: venueId!, staffVenueId, weekly: semana } })
    return persona.id
  }
  beforeAll(() => ajustar({ capacityMode: 'per_staff', showStaffPicker: true }))
  afterAll(async () => {
    await ajustar({ capacityMode: 'pacing', showStaffPicker: false, pacingMaxPerSlot: null })
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.slotHold.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: { in: personal } } })
  })

  it.each([
    ['confirma primero la de las 10:00', false, '10:00 11:00 11:15'],
    ['confirma primero la de las 11:00', true, '11:00 12:00 12:15'],
  ])('la preparación nunca queda encimada: %s', async (_caso, alReves, queda) => {
    const id = await servicio(15)
    const staffId = await alta(id)
    const pedidos = ['10:00', '11:00']
    const apartados = [await apartar([id], '10:00', 60, { staffId }), await apartar([id], '11:00', 60, { staffId })]
    const orden = alReves ? [1, 0] : [0, 1]
    const estados = []
    for (const i of orden) {
      if (apartados[i].status !== 201) continue
      estados.push((await reservar([id], pedidos[i], 60, { staffId, holdId: apartados[i].body.holdId })).status)
    }
    expect(estados[0]).toBe(201)
    expect(await agenda()).toEqual([queda])
  })

  it('🔴 tampoco al cambiar de hora: apartó las 10:00 y mientras otra reservó las 11:00 con la misma persona', async () => {
    const id = await servicio(15)
    const staffId = await alta(id)
    const suya = await reservar([id], '15:00', 60, { staffId })
    const cambio = await apartarCambio(suya.body.cancelSecret, '10:00')
    expect(cambio.status).toBe(201)
    expect((await reservar([id], '11:00', 60, { staffId })).status).toBe(201)
    expect((await mover(suya.body.cancelSecret, '10:00', cambio.body.holdId)).status).toBe(409)
    expect(await agenda()).toEqual(['11:00 12:00 12:15', '15:00 16:00 16:15'])
  })

  it('RECEPCIÓN con cupo: a las 11:00 con otra persona no le sale un aviso nuevo de «horario lleno»', async () => {
    const id = await servicio(15)
    const [una, otra] = [await alta(id), await alta(id)]
    await ajustar({ pacingMaxPerSlot: 1 })
    await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: una })
    await delPersonal('DASHBOARD', id, '11:00', { assignedStaffId: otra })
    expect(await agenda()).toEqual(['10:00 11:00 11:15', '11:00 12:00 12:15'])
    await prisma.reservation.deleteMany({ where: { venueId } })
    await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: una })
    expect(dijo(await reservar([id], '11:00', 60, { staffId: otra }))).toEqual(LLENO)
  })

  describe('hz:db4e970e:D4 · la última hora de su turno', () => {
    // La persona sale a las 11:00 y el negocio cierra a las 22:00.
    const saleALas11 = async (id: string) => {
      const staffId = await alta(id)
      const weekly = Object.fromEntries(
        Object.keys(semana).map(dia => [dia, { enabled: true, ranges: [{ open: '09:00', close: '11:00' }] }]),
      )
      await prisma.staffSchedule.updateMany({ where: { venueId, staffVenue: { staffId } }, data: { weekly } })
      return staffId
    }

    it('🔴 se ofrece aunque la preparación pase de su salida, igual que se guarda; ni un rato más tarde', async () => {
      const id = await servicio(15)
      const staffId = await saleALas11(id)
      expect((await horas(id)).at(-1)).toBe('10:00')
      expect((await reservar([id], '10:15', 60, { staffId })).status).toBe(409)
      expect((await reservar([id], '10:00', 60, { staffId })).status).toBe(201)
      expect(await agenda()).toEqual(['10:00 11:00 11:15'])
    })

    it('si a su salida ya tiene otra cosa, no se ofrece: la preparación sigue contando contra lo que hay', async () => {
      const id = await servicio(15)
      const staffId = await saleALas11(id)
      const { startsAt, endsAt } = rato('11:00')
      const { id: productId } = await prisma.product.create({
        data: { venueId: venueId!, categoryId, name: `C${++n}`, sku: `C-${n}-${RUN}`, price: 100, type: 'CLASS', maxParticipants: 5 },
      })
      const clase = await prisma.classSession.create({
        data: { venueId: venueId!, productId, startsAt, endsAt, duration: 60, capacity: 5, assignedStaffId: staffId },
      })
      const lista = await horas(id)
      await prisma.classSession.delete({ where: { id: clase.id } })
      expect(lista).toContain('09:45')
      expect(lista).not.toContain('10:00')
    })
  })

  describe('hz:99f43982:D3 · contra una clase o un evento del calendario a las 11:00', () => {
    // Con agenda por profesionista y sin ella: a la persona se le respeta igual.
    const AGENDAS = [
      { capacityMode: 'per_staff', showStaffPicker: true },
      { capacityMode: 'pacing', showStaffPicker: false },
    ]
    const evento = async (deQuien: { staffId: string } | { venueId: string }, hora = '11:00') => {
      const conexion = await prisma.googleCalendarConnection.create({
        data: {
          ...('staffId' in deQuien
            ? { staffId: deQuien.staffId, scope: 'STAFF_PERSONAL' as const }
            : { ...deQuien, scope: 'VENUE' as const }),
          ...{ googleAccountEmail: `g${++n}-${RUN}@test.mx`, googleAccountSub: `g-${RUN}-${n}`, selectedCalendarId: 'c' },
          ...{ selectedCalendarSummary: 'c', selectedCalendarTimeZone: TZ, refreshTokenCiphertext: Buffer.from('x') },
        },
      })
      await prisma.externalBusyBlock.create({
        data: { googleConnectionId: conexion.id, ...deQuien, externalCalendarId: 'c', externalEventId: `${RUN}-${n}`, ...enPunto(hora) },
      })
    }
    const clase = async (assignedStaffId: string, hora = '11:00') => {
      const { id: productId } = await prisma.product.create({
        data: { venueId: venueId!, categoryId, name: `C${++n}`, sku: `C-${n}-${RUN}`, price: 100, type: 'CLASS', maxParticipants: 5 },
      })
      await prisma.classSession.create({
        data: { venueId: venueId!, productId, ...enPunto(hora), duration: 60, capacity: 5, assignedStaffId },
      })
    }
    const OCUPADA_A_LAS_11: [string, (staffId: string) => Promise<unknown>][] = [
      ['su clase', staffId => clase(staffId)],
      ['un evento de su calendario', staffId => evento({ staffId })],
      ['un evento del calendario del negocio', () => evento({ venueId: venueId! })],
    ]
    const estado = (hacer: Promise<unknown>) =>
      hacer.then(
        () => 'entra',
        (e: { statusCode?: number }) => e.statusCode,
      )
    const enPunto = (hora: string) => {
      const { startsAt, endsAt } = rato(hora)
      return { startsAt: new Date(startsAt), endsAt: new Date(endsAt) }
    }
    const editar = (reservaId: string, cambio: object) =>
      estado(updateReservation(venueId!, reservaId, cambio, { writeOrigin: 'DASHBOARD' }, 'RECEPCION'))
    beforeAll(() => ajustar({ pacingMaxPerSlot: null }))
    afterEach(async () => {
      await prisma.classSession.deleteMany({ where: { venueId } })
      await prisma.googleCalendarConnection.deleteMany({ where: { OR: [{ venueId }, { staffId: { in: personal } }] } })
      await ajustar({ capacityMode: 'per_staff', showStaffPicker: true })
    })

    it.each(OCUPADA_A_LAS_11)('🔴 con %s, RECEPCIÓN no la agenda a las 10:00; a las 9:45 sí', async (_que, ocupar) => {
      const id = await servicio(15)
      const staffId = await alta(id)
      await ocupar(staffId)
      for (const agenda of AGENDAS) {
        await ajustar(agenda)
        expect([agenda, await estado(delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: staffId }))]).toEqual([agenda, 409])
        const cabe = await delPersonal('DASHBOARD', id, '09:45', { assignedStaffId: staffId })
        await prisma.reservation.delete({ where: { id: cabe.id } })
      }
    })

    it.each(OCUPADA_A_LAS_11)('🔴 con %s, tampoco se mueve ahí una cita ni se le pasa la de otra persona', async (_que, ocupar) => {
      const id = await servicio(15)
      const [staffId, otra] = [await alta(id), await alta(id)]
      const suya = await delPersonal('DASHBOARD', id, '16:00', { assignedStaffId: staffId })
      const ajena = await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: otra })
      await ocupar(staffId)
      for (const agenda of AGENDAS) {
        await ajustar(agenda)
        expect([agenda, await editar(suya.id, enPunto('10:00'))]).toEqual([agenda, 409])
        expect([agenda, await editar(ajena.id, { assignedStaffId: staffId })]).toEqual([agenda, 409])
      }
      expect(await editar(suya.id, enPunto('09:45'))).toBe('entra')
    })

    it.each(OCUPADA_A_LAS_11)('🔴 con %s, la CLIENTA no la aparta ni se cambia a las 10:00; a las 9:45 sí', async (_que, ocupar) => {
      const id = await servicio(15)
      const staffId = await alta(id)
      const suya = await reservar([id], '16:00', 60, { staffId })
      expect(suya.status).toBe(201)
      await ocupar(staffId)
      expect((await apartar([id], '10:00', 60, { staffId })).status).toBe(409)
      expect((await reservar([id], '10:00', 60, { staffId })).status).toBe(409)
      expect((await apartarCambio(suya.body.cancelSecret, '10:00')).status).toBe(409)
      const cambio = await apartarCambio(suya.body.cancelSecret, '09:45')
      expect((await mover(suya.body.cancelSecret, '09:45', cambio.body.holdId)).status).toBe(200)
    })

    it.each(OCUPADA_A_LAS_11.filter(([que]) => !que.includes('negocio')))(
      '🔴 con %s, el reparto automático elige a quien sí está libre',
      async (_que, ocupar) => {
        const id = await servicio(15)
        const [ocupada, libre] = [await alta(id), await alta(id)]
        await ocupar(ocupada)
        const cita = await delPersonal('DASHBOARD', id, '10:00')
        expect(cita.assignedStaffId).toBe(libre)
      },
    )

    it('un evento que llegó después no impide corregir la nota ni acortar la cita que ya estaba', async () => {
      const id = await servicio(15)
      const staffId = await alta(id)
      const cita = await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: staffId })
      await evento({ staffId })
      const { startsAt, endsAt } = enPunto('10:00')
      const menos10 = { startsAt, endsAt: new Date(endsAt.getTime() - 10 * 60_000) }
      for (const cambio of [{ internalNotes: 'Trae a su hija' }, { startsAt, endsAt, internalNotes: 'Trae a su hijo' }, menos10]) {
        expect(await editar(cita.id, cambio)).toBe('entra')
      }
      expect(await agenda()).toEqual(['10:00 10:50 11:05'])
    })

    it('🔴 si después el DUEÑO le sube la preparación al servicio, la cita conserva la suya mientras no se mueva a otra hora', async () => {
      const id = await servicio(15)
      const staffId = await alta(id)
      const cita = await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: staffId })
      const { startsAt, endsAt } = enPunto('10:00')
      // El alta admite un minuto de diferencia entre la duración y el rango.
      await prisma.reservation.update({ where: { id: cita.id }, data: { duration: 59 } })
      await prisma.product.update({ where: { id }, data: { bufferAfterMin: 30 } })
      await clase(staffId, '11:15')
      await evento({ staffId }, '11:15')
      const hasta = (min: number) => ({ startsAt, endsAt: new Date(startsAt.getTime() + min * 60_000) })
      for (const [cambio, queda] of [
        [{ startsAt, endsAt, internalNotes: 'Trae a su hija' }, '10:00 11:00 11:15'], // reenvía las horas: dura 60, no 59
        [{ duration: 61 }, '10:00 11:00 11:15'],
        [hasta(50), '10:00 10:50 11:05'],
        [hasta(60), '10:00 11:00 11:15'],
      ] as const) {
        expect([cambio, await editar(cita.id, cambio)]).toEqual([cambio, 'entra'])
        expect(await agenda()).toEqual([queda])
      }
      expect(await editar(cita.id, hasta(61))).toBe(409) // alargarla sí pide un rato que no tenía
      expect(await editar(cita.id, enPunto('10:15'))).toBe(409)
      expect(await editar(cita.id, enPunto('09:30'))).toBe('entra') // a otra hora, como una nueva: con la de hoy
      expect(await agenda()).toEqual(['09:30 10:30 11:00'])
    })

    it('🔴 si le BAJA la preparación, moverla más tarde dentro del rato que ya ocupaba también revisa la agenda (Codex r3)', async () => {
      const id = await servicio(30)
      const staffId = await alta(id)
      const cita = await delPersonal('DASHBOARD', id, '10:00', { assignedStaffId: staffId })
      await prisma.product.update({ where: { id }, data: { bufferAfterMin: 15 } })
      await evento({ staffId }, '11:15')
      expect(await editar(cita.id, enPunto('10:15'))).toBe(409)
      expect(await editar(cita.id, enPunto('10:00'))).toBe('entra')
      expect(await editar(cita.id, enPunto('09:45'))).toBe('entra')
      expect(await agenda()).toEqual(['09:45 10:45 11:00'])
    })

    it('🔴 cambiarle el servicio y alargarla de una vez, sin ocupar más que antes, también revisa la agenda (Codex r4)', async () => {
      const [de30, de15] = [await servicio(30), await servicio(15, 75)]
      const staffId = await alta(de30)
      await ajustar(AGENDAS[1])
      const cita = await delPersonal('DASHBOARD', de30, '10:00', { assignedStaffId: staffId })
      for (const ocupar of [clase, (quien: string, hora: string) => evento({ staffId: quien }, hora)]) {
        await ocupar(staffId, '11:15')
        const { startsAt } = enPunto('10:00')
        const hasta1115 = { startsAt, endsAt: new Date(startsAt.getTime() + 75 * 60_000), duration: 75 }
        expect(await editar(cita.id, { productId: de15, ...hasta1115 })).toBe(409)
        await prisma.classSession.deleteMany({ where: { venueId } })
      }
      expect(await agenda()).toEqual(['10:00 11:00 11:30'])
    })

    it('🔴 a quien se inscribió a una clase la atiende quien la da: no se le pone otra persona (Codex r3)', async () => {
      const [ana, bea] = [await alta(await servicio(15)), await alta(await servicio(15))]
      await clase(bea, '12:00')
      const { id: classSessionId, productId } = await prisma.classSession.findFirstOrThrow({ where: { venueId } })
      const inscrita = await prisma.reservation.create({
        data: {
          ...{ venueId: venueId!, confirmationCode: `RES-C${++n}-${RUN}`, classSessionId, productId, ...enPunto('12:00') },
          ...{ blockedEndsAt: enPunto('12:00').endsAt, duration: 60, status: 'CONFIRMED', guestName: 'Ana' },
        },
      })
      expect(await editar(inscrita.id, { assignedStaffId: ana })).toBe(400)
      expect(await editar(inscrita.id, { assignedStaffId: null, internalNotes: 'Trae tapete' })).toBe('entra')
    })

    it.each(OCUPADA_A_LAS_11)('🔴 con %s, tampoco cabe cambiarle sólo el servicio por uno con preparación', async (_que, ocupar) => {
      const [sin, con, otroSin] = [await servicio(0), await servicio(15), await servicio(0)]
      const staffId = await alta(sin)
      await ajustar(AGENDAS[1])
      const cita = await delPersonal('DASHBOARD', sin, '10:00', { assignedStaffId: staffId })
      await ocupar(staffId)
      expect(await editar(cita.id, { productId: con })).toBe(409)
      expect(await editar(cita.id, { productId: otroSin })).toBe('entra')
      expect(await agenda()).toEqual(['10:00 11:00 11:00'])
    })

    it('🔴 el reparto automático tampoco elige a quien tiene las 11:00 apartadas por una clienta que está pagando', async () => {
      const id = await servicio(15)
      const [ocupada, libre] = [await alta(id), await alta(id)]
      await conAnticipo(async () => {
        const pagando = await reservar([id], '11:00', 60, { staffId: ocupada, aPagarHoyEsperado: 50, aPagarEnLaCitaEsperado: 50 })
        expect(pagando.body.checkoutUrl).toBe('https://pagar.example.test')
        expect((await delPersonal('DASHBOARD', id, '10:00')).assignedStaffId).toBe(libre)
      })
    })
  })
})
