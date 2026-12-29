/**
 * hz:390a177e:D1: lo que se guarda de una cita de la página es lo que se revisó. Dura lo que hoy dice el catálogo, con sus extras una sola
 * vez; si la hora que eligió ya no alcanza, se le dice que la duración cambió y no se guarda nada.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { createReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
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
const apuntar = (productId: string, hora: string, duration: number, otro?: string) =>
  createReservation(
    venueId!,
    {
      startsAt: new Date(rato(hora, duration).startsAt),
      endsAt: new Date(rato(hora, duration).endsAt),
      duration,
      productId,
      ...(otro && { productIds: [productId, otro] }),
      guestName: 'Ana',
    },
    { writeOrigin: 'DASHBOARD' },
  )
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
})

describe('B: dos servicios y un extra, sin que nadie cambie nada', () => {
  it('🔴 el extra cuenta una vez: 30 + 30 + 30 son 90', async () => {
    const [uno, dos] = [await producto(30), await producto(30)]
    const extra = await extraDe(uno, 30)
    expect((await reservar({ ...pagina([uno, dos], '10:00', 90), ...extra })).status).toBe(201)
    expect(await guardadas()).toEqual([['10:00', '11:30', 90]])
  })

  it.each([
    ['solo', undefined],
    ['y luego una cita', 'evento'],
    ['después de una cita', 'cita'],
  ])(
    '🔴 RECEPCIÓN no mueve un evento (%s) encima de otro lleno; con el cupo ya bajado sí escribe una nota o quita personas',
    async (_caso, primero) => {
      const evento = await producto(60, 'EVENT')
      await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 1 } })
      await apuntar(evento, '10:00', 60)
      const cita = primero && (await producto(30))
      const { id } = await (cita && primero === 'cita' ? apuntar(cita, '15:00', 60, evento) : apuntar(evento, '15:00', 60, cita))
      const editar = (data: object) => updateReservation(venueId!, id, data as never, { writeOrigin: 'DASHBOARD' } as never, 'staff-qa')
      const a = (hora: string) => ({ startsAt: new Date(rato(hora, 60).startsAt), endsAt: new Date(rato(hora, 60).endsAt) })
      await expect(editar(a('10:00'))).rejects.toMatchObject({ statusCode: 409 })
      await expect(editar(a('17:00'))).resolves.toMatchObject({ id })
      await prisma.reservation.update({ where: { id }, data: { partySize: 3 } })
      await expect(editar({ internalNotes: 'Trae a su hermana' })).resolves.toMatchObject({ internalNotes: 'Trae a su hermana' })
      await expect(editar({ partySize: 2 })).resolves.toMatchObject({ partySize: 2 })
      await expect(editar({ partySize: 3 })).rejects.toMatchObject({ statusCode: 409 })
    },
  )

  it('RECEPCIÓN sigue pudiendo dejar un evento más corto: su lista no se estira', async () => {
    const productId = await producto(60, 'EVENT')
    const horas = await getAvailableSlots(venueId!, fecha, { duration: 30, productId }, await getReservationSettings(venueId!), TZ)
    expect(formatInTimeZone(horas[horas.length - 1].startsAt, TZ, 'HH:mm')).toBe('21:30')
  })

  it('🔴 si acortó el servicio y otra tomó el rato de sobra, dice que cambió la duración: con la de hoy sí cabe', async () => {
    const [servicio, otro, segundo] = [await producto(60), await producto(30), await producto(30)]
    await prisma.product.update({ where: { id: servicio }, data: { duration: 30 } })
    expect((await reservar(pagina([otro], '11:00', 30))).status).toBe(201)
    expect(dijo(await reservar(pagina([servicio, segundo], '10:00', 90)))).toEqual(CAMBIO)
    expect((await reservar(pagina([servicio, segundo], '10:00', 60))).status).toBe(201)
    expect((await reservar(pagina([servicio, segundo], '10:30', 60))).body.message).toMatch(/ya no está disponible/)
  })

  it('🔴 acortar un evento no pide cupo: sólo suelta lugar', async () => {
    const evento = await producto(30, 'EVENT')
    await prisma.product.update({ where: { id: evento }, data: { eventCapacity: 2 } })
    const { id } = await apuntar(evento, '10:00', 75)
    for (const hora of ['10:00', '10:30']) await apuntar(evento, hora, 30)
    const hasta = (minutos: number) =>
      updateReservation(venueId!, id, { endsAt: new Date(rato('10:00', minutos).endsAt) }, { writeOrigin: 'DASHBOARD' }, 'recepcion')
    await expect(hasta(60)).resolves.toMatchObject({ duration: 60 })
    await expect(hasta(75)).resolves.toMatchObject({ duration: 75 })
  })

  it('🔴 dos a la vez sobre la misma hora: entra una', async () => {
    const ids = [await producto(30), await producto(30)]
    const dos = await Promise.all([1, 2].map(() => reservar(pagina(ids, '10:00', 60))))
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

  it('una reserva sin servicio: la hora elegida; si no coincide con su duración, 400', async () => {
    // hz:dfe25992:D22: en un giro que recibe mesas, sin servicio es una mesa y la mide el SERVIDOR (`cupo-de-mesas`).
    await prisma.venue.update({ where: { id: venueId! }, data: { type: 'SALON' } })
    const sinServicio = { ...pagina(['x'], '16:00', 90), productId: undefined }
    expect((await reservar(sinServicio)).status).toBe(201)
    expect((await reservar({ ...sinServicio, duration: 60 })).status).toBe(400)
    expect((await guardadas()).map(([, , d]) => d)).toEqual([90])
  })
})
