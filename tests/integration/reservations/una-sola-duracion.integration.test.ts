/**
 * hz:390a177e:D1: lo que se guarda de una cita de la página es lo que se revisó. Dura lo que hoy dice el catálogo, con sus extras una sola
 * vez; si la hora que eligió ya no alcanza, se le dice que la duración cambió y no se guarda nada.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { getAvailableSlots } from '@/services/dashboard/reservationAvailability.service'
import { otroDia } from '@/services/reservation/ratoAbierto'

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
const slug = `itest-duracion-${RUN}`
const fecha = otroDia(formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd'), 7)
const DIAS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const CAMBIO = [409, 'APPOINTMENT_WINDOW_CHANGED']
let orgId: string | undefined
let venueId: string | undefined
let categoryId: string
let n = 0

const publico = (metodo: 'get' | 'post', ruta: string) => {
  const cliente = request(app)
  return cliente[metodo](`/api/v1/public/venues/${slug}${ruta}`).set('cf-connecting-ip', `10.83.${Math.floor(++n / 250)}.${n % 250}`)
}
const rato = (hora: string, minutos: number) => {
  const inicio = fromZonedTime(`${fecha}T${hora}:00`, TZ)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + minutos * 60_000).toISOString() }
}
const producto = async (duration: number | null, type: 'APPOINTMENTS_SERVICE' | 'EVENT' = 'APPOINTMENTS_SERVICE') =>
  (
    await prisma.product.create({
      data: { venueId: venueId!, categoryId, name: `P${++n}`, sku: `P-${n}-${RUN}`, price: 100, availableOnline: true, type, duration },
    })
  ).id
const alargar = (id: string, duration: number) => prisma.product.update({ where: { id }, data: { duration } })
const extraDe = async (productId: string, durationMin: number) => {
  const grupo = await prisma.modifierGroup.create({
    data: {
      venueId: venueId!,
      name: 'Extras',
      modifiers: { create: { name: 'Mascarilla', price: 50, durationMin } },
      products: { create: { productId } },
    },
    include: { modifiers: true },
  })
  return { modifierSelections: [{ productId, modifierId: grupo.modifiers[0].id, quantity: 1 }] }
}
/** Lo que manda la página publicada: la hora elegida de la lista, y la duración que ella sumó de su catálogo. */
const pagina = (ids: string[], hora: string, minutos: number, vista = minutos) => ({
  guestName: 'Ana',
  guestPhone: '5500000000',
  partySize: 1,
  productId: ids[0],
  ...(ids.length > 1 ? { productIds: ids } : {}),
  duration: vista,
  cobroPorServicio: true,
  ...rato(hora, minutos),
})
const reservar = (cuerpo: object) => publico('post', '/reservations').send(cuerpo)
const apartar = (ids: string[], hora: string, minutos: number, mas: object = {}) =>
  publico('post', '/reservations/hold').send({ productIds: ids, partySize: 1, ...rato(hora, minutos), ...mas })
const dijo = (r: { status: number; body: any }) => [r.status, r.body.code]
const guardadas = async () =>
  (await prisma.reservation.findMany({ where: { venueId }, orderBy: { startsAt: 'asc' } })).map(r => [
    formatInTimeZone(r.startsAt, TZ, 'HH:mm'),
    formatInTimeZone(r.endsAt, TZ, 'HH:mm'),
    r.duration,
  ])

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  await prisma.reservationSettings.create({
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 1,
      operatingHours: Object.fromEntries(DIAS.map(d => [d, { enabled: true, ranges: [{ open: '09:00', close: '22:00' }] }])),
    },
  })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })).id
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (venueId) {
    await prisma.modifierGroup.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('A: el dueño alarga el servicio con la página abierta', () => {
  it('🔴 un servicio, sin apartado: no se guarda con la duración de antes', async () => {
    const id = await producto(60)
    await alargar(id, 90)
    expect(dijo(await reservar(pagina([id], '10:00', 60)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([])
  })

  it('🔴 dos servicios con su apartado: no crece encima de la cita de después', async () => {
    const [uno, dos] = [await producto(30), await producto(30)]
    const antes = await apartar([uno, dos], '10:00', 60)
    expect(antes.status).toBe(201)
    expect((await reservar(pagina([uno], '11:00', 30))).status).toBe(201)
    await alargar(dos, 60)
    expect(dijo(await reservar({ ...pagina([uno, dos], '10:00', 60), holdId: antes.body.holdId }))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([['11:00', '11:30', 30]])
  })

  it('🔴 servicio con extra y su apartado: igual', async () => {
    const id = await producto(30)
    const extra = await extraDe(id, 15)
    const antes = await apartar([id], '10:00', 45, extra)
    expect(antes.status).toBe(201)
    await alargar(id, 60)
    expect(dijo(await reservar({ ...pagina([id], '10:00', 45), ...extra, holdId: antes.body.holdId }))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([])
  })

  it('🔴 servicio y evento: no crece encima de la cita de después', async () => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    expect((await reservar(pagina([servicio], '11:00', 30))).status).toBe(201)
    await alargar(servicio, 60)
    expect(dijo(await reservar(pagina([servicio, evento], '10:00', 60)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([['11:00', '11:30', 30]])
  })

  it('🔴 al apartar ya se le dice, antes de que escriba sus datos', async () => {
    const id = await producto(30)
    const extra = await extraDe(id, 15)
    await alargar(id, 60)
    expect(dijo(await apartar([id], '10:00', 45, extra))).toEqual(CAMBIO)
    expect(dijo(await apartar([id], '10:00', 60, extra))).toEqual(CAMBIO)
    expect((await apartar([id], '10:00', 75, extra)).status).toBe(201)
  })

  it('🔴 eligió la hora de la lista nueva pero su resumen dice la duración de antes: se le dice, no un «400»', async () => {
    const id = await producto(60)
    await alargar(id, 90)
    expect(dijo(await reservar(pagina([id], '10:00', 90, 60)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([])
    expect((await reservar(pagina([id], '10:00', 90))).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:30', 90]])
  })

  it('🔴 un minuto también es otra duración', async () => {
    const id = await producto(60)
    await alargar(id, 61)
    const { body } = await apartar([id], '10:00', 60)
    expect(dijo(await reservar({ ...pagina([id], '10:00', 60), holdId: body.holdId }))).toEqual(CAMBIO)
    expect(dijo(await reservar(pagina([id], '14:00', 60)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([])
  })

  it('🔴 un minuto más, con extra y otra cita pegada: al apartar se le dice que cambió, no «ocupado» una y otra vez', async () => {
    const id = await producto(45)
    const extra = await extraDe(id, 15)
    expect((await reservar(pagina([await producto(30)], '11:00', 30))).status).toBe(201)
    await alargar(id, 46)
    expect(dijo(await apartar([id], '10:00', 60, extra))).toEqual(CAMBIO)
  })

  it('🔴 sólo eventos: también duran lo de hoy', async () => {
    const [uno, dos] = [await producto(30, 'EVENT'), await producto(30, 'EVENT')]
    await alargar(dos, 60)
    expect(dijo(await reservar(pagina([uno, dos], '10:00', 60)))).toEqual(CAMBIO)
    expect((await reservar(pagina([uno, dos], '10:00', 90))).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:30', 90]])
  })

  it('🔴 el dueño lo acorta: tampoco se guarda la duración de antes', async () => {
    const id = await producto(90)
    await alargar(id, 60)
    expect(dijo(await reservar(pagina([id], '10:00', 90)))).toEqual(CAMBIO)
    expect(await guardadas()).toEqual([])
  })

  it('🔴 la liga vieja del panel no sabe traer el catálogo: elige otra hora de la lista y sí queda, con lo que dura hoy', async () => {
    const id = await producto(60)
    const vieja = { ...pagina([id], '10:00', 60), cobroPorServicio: undefined }
    await alargar(id, 90)
    expect((await reservar(vieja)).status).toBe(409)
    expect((await reservar({ ...vieja, ...rato('10:00', 90) })).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:30', 90]])
    await prisma.reservation.deleteMany({ where: { venueId } })
    await alargar(id, 30)
    expect((await reservar(vieja)).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '10:30', 30]])
  })

  it('🔴 la liga vieja con un evento: la lista ya trae las horas de hoy, y la que elige sí queda', async () => {
    const id = await producto(30, 'EVENT')
    const vieja = { ...pagina([id], '10:00', 30), cobroPorServicio: undefined }
    await alargar(id, 60)
    expect((await reservar(vieja)).status).toBe(409)
    const { body } = await publico('get', `/availability?date=${fecha}&duration=30&productId=${id}`)
    const { startsAt, endsAt } = body.slots.find((h: { startsAt: string }) => h.startsAt === vieja.startsAt)
    expect((await reservar({ ...vieja, startsAt, endsAt })).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:00', 60]])
  })
})

describe('B: servicio, evento y extra, sin que nadie cambie nada', () => {
  it('🔴 el extra cuenta una vez: 30 + 30 + 30 son 90', async () => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    const extra = await extraDe(servicio, 30)
    expect((await reservar({ ...pagina([servicio, evento], '10:00', 90), ...extra })).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:30', 90]])
  })

  it('🔴 un evento sin duración dura lo de fábrica, y es lo que enseña la página: solo, con su extra y junto a un servicio', async () => {
    const [servicio, evento] = [await producto(30), await producto(null, 'EVENT')]
    const extra = await extraDe(evento, 15)
    const { body } = await publico('get', '/info')
    expect(body.products.find((p: { id: string }) => p.id === evento).duration).toBe(60)
    expect((await reservar(pagina([evento], '10:00', 60))).status).toBe(201)
    expect((await reservar({ ...pagina([evento], '12:00', 75), ...extra })).status).toBe(201)
    expect((await reservar(pagina([servicio, evento], '14:00', 90))).status).toBe(201)
    expect(await guardadas()).toEqual([
      ['10:00', '11:00', 60],
      ['12:00', '13:15', 75],
      ['14:00', '15:30', 90],
    ])
  })

  it('🔴 un evento solo con su extra: 30 + 15 son 45', async () => {
    const evento = await producto(30, 'EVENT')
    const extra = await extraDe(evento, 15)
    expect((await reservar({ ...pagina([evento], '10:00', 45), ...extra })).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '10:45', 45]])
  })

  it('🔴 el depósito en % sale de lo que eligió primero, y al confirmar es el mismo que vio', async () => {
    const [evento, servicio] = [await producto(30, 'EVENT'), await producto(30)]
    await prisma.product.update({ where: { id: servicio }, data: { price: 600 } })
    await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'deposit', depositPercentage: 50 } })
    const { id: providerId } = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    const comercio = await prisma.ecommerceMerchant.create({
      data: {
        venueId: venueId!,
        businessName: slug,
        contactEmail: `${slug}@example.test`,
        publicKey: `pk_test_${slug}`,
        secretKeyHash: `hash-${slug}`,
        providerId,
        providerCredentials: {},
        chargesEnabled: true,
      },
    })
    try {
      const ids = [evento, servicio]
      const { body: visto } = await publico('post', '/reservations/quote').send({ productIds: ids, partySize: 1 })
      expect(visto.aPagarHoy).toBe(50)
      const vio = { aPagarHoyEsperado: visto.aPagarHoy, aPagarEnLaCitaEsperado: visto.aPagarEnLaCita }
      const quedo = await reservar({ ...pagina(ids, '10:00', 60), ...vio })
      expect([quedo.status, Number(quedo.body.depositAmount)]).toEqual([201, 50])
      expect(await prisma.reservation.findFirstOrThrow({ where: { venueId } })).toMatchObject({ productId: servicio })
    } finally {
      await prisma.reservation.deleteMany({ where: { venueId } })
      await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'none', depositPercentage: null } })
      await prisma.ecommerceMerchant.delete({ where: { id: comercio.id } })
    }
  })

  it.each([
    ['el servicio primero', false],
    ['el evento primero', true],
  ])('🔴 ocupa su lugar y respeta el de las demás: %s', async (_caso, eventoPrimero) => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    const ids = eventoPrimero ? [evento, servicio] : [servicio, evento]
    expect((await reservar(pagina([servicio], '10:30', 30))).status).toBe(201)
    expect((await reservar(pagina(ids, '10:00', 60))).status).toBe(409)
    expect((await reservar(pagina(ids, '12:00', 60))).status).toBe(201)
    expect((await reservar(pagina([servicio], '12:30', 30))).status).toBe(409)
    expect((await apartar([servicio], '12:30', 30)).status).toBe(409)
  })

  it('🔴 el evento junto a una cita también gasta su cupo, y la lista del evento lo sabe', async () => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 1 } })
    await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 5, onlineCapacityPercent: 100 } })
    try {
      const horas = async () =>
        (await publico('get', `/availability?date=${fecha}&duration=30&productId=${evento}&type=appointment`)).body.slots.map(
          (s: { startsAt: string }) => formatInTimeZone(new Date(s.startsAt), TZ, 'HH:mm'),
        )
      expect(await horas()).toContain('10:00')
      expect((await reservar(pagina([evento, servicio], '10:00', 60))).status).toBe(201)
      expect((await reservar(pagina([servicio, evento], '10:00', 60))).status).toBe(409)
      expect((await reservar(pagina([evento], '10:00', 30))).status).toBe(409)
      expect(await horas()).not.toContain('10:00')
      expect((await reservar(pagina([servicio], '10:00', 30))).status).toBe(201)
      // Ni por su liga ni desde el panel se mueve encima de un evento lleno.
      const { body: otra } = await reservar(pagina([evento, servicio], '15:00', 60))
      const mover = (hora: string, holdId?: string) =>
        publico('post', `/reservations/${otra.cancelSecret}/reschedule`).send({ startsAt: rato(hora, 60).startsAt, holdId })
      const { id: idDe } = await prisma.reservation.findFirstOrThrow({ where: { venueId, cancelSecret: otra.cancelSecret } })
      const { body: apartado } = await publico('post', `/reservations/${otra.cancelSecret}/reschedule/hold`).send(rato('10:00', 60))
      expect((await mover('10:00', apartado.holdId)).status).toBe(409)
      expect((await mover('10:00')).status).toBe(409)
      const editar = (data: object) => updateReservation(venueId!, idDe, data as never, { writeOrigin: 'DASHBOARD' } as never, 'staff-qa')
      await expect(
        editar({ startsAt: new Date(rato('10:00', 60).startsAt), endsAt: new Date(rato('10:00', 60).endsAt) }),
      ).rejects.toMatchObject({ statusCode: 409 })
      expect((await mover('17:00')).status).toBe(200)
      // Con el cupo ya bajado, RECEPCIÓN sigue pudiendo escribir una nota o quitar personas; agregar, no.
      await prisma.reservation.update({ where: { id: idDe }, data: { partySize: 3 } })
      await expect(editar({ internalNotes: 'Trae a su hermana' })).resolves.toMatchObject({ internalNotes: 'Trae a su hermana' })
      await expect(editar({ partySize: 2 })).resolves.toMatchObject({ partySize: 2 })
      await expect(editar({ partySize: 3 })).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 1 } })
    }
  })

  it('RECEPCIÓN sigue pudiendo dejar un evento más corto: su lista no se estira', async () => {
    const productId = await producto(60, 'EVENT')
    const horas = await getAvailableSlots(venueId!, fecha, { duration: 30, productId }, await getReservationSettings(venueId!), TZ)
    expect(formatInTimeZone(horas[horas.length - 1].startsAt, TZ, 'HH:mm')).toBe('21:30')
  })

  it('🔴 si acortó el servicio y otra tomó el rato de sobra, dice que cambió la duración: con la de hoy sí cabe', async () => {
    const [servicio, otro, evento] = [await producto(60), await producto(30), await producto(30, 'EVENT')]
    await prisma.product.update({ where: { id: servicio }, data: { duration: 30 } })
    expect((await reservar(pagina([otro], '11:00', 30))).status).toBe(201)
    expect(dijo(await reservar(pagina([servicio, evento], '10:00', 90)))).toEqual(CAMBIO)
    expect((await reservar(pagina([servicio, evento], '10:00', 60))).status).toBe(201)
    expect((await reservar(pagina([servicio, evento], '10:30', 60))).body.message).toMatch(/ya no está disponible/)
  })

  it('🔴 un evento para dos no se mueve por su liga a donde sólo queda un lugar', async () => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 2 } })
    await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 5, onlineCapacityPercent: 100 } })
    try {
      expect((await reservar(pagina([servicio, evento], '10:00', 60))).status).toBe(201)
      const { body: dos } = await reservar({ ...pagina([evento], '15:00', 30), partySize: 2 })
      const liga = `/reservations/${dos.cancelSecret}/reschedule`
      const { body: apartado } = await publico('post', `${liga}/hold`).send(rato('10:00', 30))
      const mover = await publico('post', liga).send({ startsAt: rato('10:00', 30).startsAt, holdId: apartado.holdId })
      expect(mover.status).toBe(409)
    } finally {
      await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 1 } })
    }
  })

  it('🔴 el cupo es de personas a la vez: las mismas tres reservas caben en cualquier orden', async () => {
    const [servicio, evento] = [await producto(45), await producto(30, 'EVENT')]
    await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 2 } })
    await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 5, onlineCapacityPercent: 100 } })
    try {
      for (const hora of ['10:00', '10:30']) expect((await reservar(pagina([evento], hora, 30))).status).toBe(201)
      expect((await reservar(pagina([servicio, evento], '10:00', 75))).status).toBe(201)
      expect((await reservar(pagina([evento], '10:30', 30))).status).toBe(409)
    } finally {
      await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 1 } })
    }
  })

  it('🔴 acortar una reserva con evento no pide cupo: sólo suelta lugar', async () => {
    const [servicio, evento] = [await producto(45), await producto(30, 'EVENT')]
    await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 2 } })
    await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 5, onlineCapacityPercent: 100 } })
    try {
      expect((await reservar(pagina([servicio, evento], '10:00', 75))).status).toBe(201)
      const { id } = await prisma.reservation.findFirstOrThrow({ where: { venueId } })
      for (const hora of ['10:00', '10:30']) expect((await reservar(pagina([evento], hora, 30))).status).toBe(201)
      const hasta = (minutos: number) =>
        updateReservation(venueId!, id, { endsAt: new Date(rato('10:00', minutos).endsAt) }, { writeOrigin: 'DASHBOARD' }, 'recepcion')
      await expect(hasta(60)).resolves.toMatchObject({ duration: 60 })
      await expect(hasta(75)).resolves.toMatchObject({ duration: 75 })
    } finally {
      await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 1 } })
    }
  })

  it('🔴 dos a la vez sobre la misma hora: entra una', async () => {
    const [servicio, evento] = [await producto(30), await producto(30, 'EVENT')]
    const dos = await Promise.all([1, 2].map(() => reservar(pagina([servicio, evento], '10:00', 60))))
    expect(dos.map(r => r.status).sort()).toEqual([201, 409])
  })
})

describe('lo que no cambia', () => {
  it('servicio, dos servicios y servicio con extra: con apartado y sin él', async () => {
    const [uno, dos] = [await producto(30), await producto(45)]
    const extra = await extraDe(uno, 15)
    for (const [ids, minutos, mas] of [
      [[uno], 30, {}],
      [[uno, dos], 75, {}],
      [[uno], 45, extra],
    ] as const) {
      expect((await reservar({ ...pagina([...ids], '10:00', minutos), ...mas })).status).toBe(201)
      const hold = await apartar([...ids], '14:00', minutos, mas)
      expect(hold.status).toBe(201)
      expect((await reservar({ ...pagina([...ids], '14:00', minutos), ...mas, holdId: hold.body.holdId })).status).toBe(201)
      expect((await guardadas()).map(([, , d]) => d)).toEqual([minutos, minutos])
      await prisma.reservation.deleteMany({ where: { venueId } })
    }
  })

  it('un servicio sin duración dura lo de fábrica, que es lo que publica el catálogo', async () => {
    const id = await producto(null)
    const { body } = await publico('get', '/info')
    const minutos = body.products.find((p: { id: string }) => p.id === id).duration
    expect((await reservar(pagina([id], '10:00', minutos))).status).toBe(201)
    expect((await guardadas())[0][2]).toBe(minutos)
  })

  it('un evento solo, y una reserva sin servicio: la hora elegida; si ésa no coincide con su duración, 400', async () => {
    // hz:dfe25992:D22: en un giro que recibe mesas, sin servicio es una mesa y la mide el SERVIDOR (`cupo-de-mesas`).
    await prisma.venue.update({ where: { id: venueId! }, data: { type: 'SALON' } })
    const evento = await producto(60, 'EVENT')
    expect((await reservar(pagina([evento], '10:00', 60))).status).toBe(201)
    const sinServicio = { ...pagina(['x'], '16:00', 90), productId: undefined }
    expect((await reservar(sinServicio)).status).toBe(201)
    expect((await reservar({ ...sinServicio, duration: 60 })).status).toBe(400)
    expect((await guardadas()).map(([, , d]) => d)).toEqual([60, 90])
  })
})
