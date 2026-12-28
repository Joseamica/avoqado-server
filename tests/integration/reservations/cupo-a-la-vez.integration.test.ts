/**
 * hz:bea1acdf:D2: los lugares se cuentan a la vez, no sumados. Dos que van una después de la otra ocupan uno solo, así que queda otro para
 * quien toca a las dos; tres a la vez nunca caben en dos. Lo que ofrece la lista es lo que acepta el guardado, por la puerta de la
 * CLIENTA (su página y su liga) y por la de RECEPCIÓN.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { otroDia } from '@/services/reservation/ratoAbierto'
import { createReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getAvailableSlots } from '@/services/dashboard/reservationAvailability.service'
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

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const slug = `itest-a-la-vez-${RUN}`
const fecha = otroDia(formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd'), 7)
const semana = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
    d,
    { enabled: true, ranges: [{ open: '09:00', close: '22:00' }] },
  ]),
)
const BASE = `/api/v1/public/venues/${slug}`
const SIN_LUGAR = [409, 'No hay espacio disponible para este servicio en el horario seleccionado']
let orgId: string | undefined
let venueId: string | undefined
let categoryId: string
let n = 0

// Cada petición, otra visitante: el tope público es por IP real.
const publico = (metodo: 'get' | 'post', ruta: string) =>
  (metodo === 'get' ? request(app).get(BASE + ruta) : request(app).post(BASE + ruta)).set(
    'cf-connecting-ip',
    `10.85.${Math.floor(++n / 250)}.${n % 250}`,
  )
const rato = (hora: string, minutos = 60) => {
  const inicio = fromZonedTime(`${fecha}T${hora}:00`, TZ)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + minutos * 60_000).toISOString() }
}
const alta = async (data: object) =>
  (
    await prisma.product.create({
      data: { venueId: venueId!, categoryId, name: `P${++n}`, sku: `P-${n}-${RUN}`, price: 100, availableOnline: true, ...data },
    } as any)
  ).id
const cita = (duration = 60, bufferAfterMin = 0) => alta({ type: 'APPOINTMENTS_SERVICE', duration, bufferAfterMin })
const evento = (eventCapacity: number, duration = 60) => alta({ type: 'EVENT', duration, eventCapacity })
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
const liga = (secreto: string) => `/reservations/${secreto}/reschedule`
const apartarCambio = (secreto: string, hora: string, minutos = 60) => publico('post', `${liga(secreto)}/hold`).send(rato(hora, minutos))
const mover = (secreto: string, hora: string, holdId?: string) =>
  publico('post', liga(secreto)).send({ startsAt: rato(hora).startsAt, holdId })
const dijo = (r: { status: number; body: any }) => [r.status, r.body.message]
const enHora = (d: Date | string) => formatInTimeZone(new Date(d), TZ, 'HH:mm')
const enHoras = (slots: { startsAt: Date | string }[]) => slots.map(s => enHora(s.startsAt))
/** La lista que ve la CLIENTA: con varios, la página manda todos (PR #87 del WIDGET). */
const horas = async (ids: string[], minutos = 60, personas = 1): Promise<string[]> => {
  const todos = ids.length > 1 ? `&productIds=${ids.join(',')}` : ''
  const r = await publico(
    'get',
    `/availability?date=${fecha}&duration=${minutos}&partySize=${personas}&productId=${ids[0]}${todos}&type=appointment`,
  )
  expect(r.status).toBe(200)
  return enHoras(r.body.slots)
}
const horasDeLaLiga = async (secreto: string): Promise<string[]> =>
  enHoras((await publico('get', `${liga(secreto)}/availability?date=${fecha}`)).body.slots)
const deRecepcion = async (ids: string[], minutos = 60, mas: object = {}) =>
  getAvailableSlots(
    venueId!,
    fecha,
    { duration: minutos, productId: ids[0], productIds: ids, ignoreMinNotice: true, ...mas },
    await getReservationSettings(venueId!),
    TZ,
  )
const delPersonal = (ids: string[], hora: string, minutos = 60, mas: object = {}, contexto: object = {}) =>
  createReservation(
    venueId!,
    {
      startsAt: new Date(rato(hora, minutos).startsAt),
      endsAt: new Date(rato(hora, minutos).endsAt),
      duration: minutos,
      productId: ids[0],
      ...(ids.length > 1 ? { productIds: ids } : {}),
      guestName: 'Ana',
      ...mas,
    },
    { writeOrigin: 'DASHBOARD', ...contexto },
  )
const ajustar = (data: object) => prisma.reservationSettings.update({ where: { venueId }, data })
const CUARTOS = Array.from(
  { length: 17 },
  (_, i) => `${String(9 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
)
const de = (desde: string, hasta: string) => CUARTOS.filter(h => h >= desde && h <= hasta)
/** De 9:00 a 13:00, cada cuarto de hora: lo que la lista ofrece es justo lo que el guardado acepta. */
const comoAlGuardar = async (ofrece: string[], cabe: (hora: string) => Promise<boolean>) => {
  const acepta: string[] = []
  for (const hora of CUARTOS) if (await cabe(hora)) acepta.push(hora)
  expect(ofrece.filter(h => h <= '13:00')).toEqual(acepta)
  return acepta
}
const cabeReservando =
  (ids: string[], minutos = 60, mas: object = {}) =>
  async (hora: string) => {
    const r = await reservar(ids, hora, minutos, mas)
    if (r.status === 201) await prisma.reservation.deleteMany({ where: { venueId, cancelSecret: r.body.cancelSecret } })
    return r.status === 201
  }
const cabeParaRecepcion =
  (ids: string[], minutos = 60, mas: object = {}) =>
  async (hora: string) => {
    const quedo = await delPersonal(ids, hora, minutos, mas).catch(e => {
      if (e.statusCode !== 409) throw e
      return null
    })
    if (quedo) await prisma.reservation.delete({ where: { id: quedo.id } })
    return quedo !== null
  }

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({ data: { name: slug, slug, organizationId: org.id, timezone: TZ, status: 'ACTIVE', seatCapExempt: true } })
  ).id
  await prisma.reservationSettings.create({
    data: {
      ...{ venueId, publicBookingEnabled: true, minNoticeMin: 0, maxAdvanceDays: 60, slotIntervalMin: 15, onlineCapacityPercent: 100 },
      ...{ capacityMode: 'pacing', pacingMaxPerSlot: 2, minHoursBeforeCancel: null, operatingHours: semana },
    },
  })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })).id
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.table.deleteMany({ where: { venueId } })
  await ajustar({ pacingMaxPerSlot: 2 })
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

describe('un evento con cupo', () => {
  it.each([
    ['sin límite por horario', null],
    ['con límite de dos por horario', 2],
  ])('🔴 taller para 2, una de 10:00 a 10:30 y otra de 10:30 a 11:00: se ofrece a las 10:00 y sí queda (%s)', async (_caso, limite) => {
    const id = await evento(2)
    await ajustar({ pacingMaxPerSlot: limite })
    await delPersonal([id], '10:00', 30)
    await delPersonal([id], '10:30', 30)
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual(CUARTOS)
    expect(await comoAlGuardar(enHoras(await deRecepcion([id])), cabeParaRecepcion([id]))).toEqual(CUARTOS)
    // La tercera a la vez, no.
    expect((await reservar([id], '10:00')).status).toBe(201)
    expect(dijo(await reservar([id], '10:00'))).toEqual(SIN_LUGAR)
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual([...de('09:00', '09:00'), ...de('11:00', '13:00')])
  })

  it('cuenta personas, no reservas: con un grupo de 2, para una persona más no hay', async () => {
    const id = await evento(2)
    expect((await reservar([id], '10:00', 60, { partySize: 2 })).status).toBe(201)
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual([...de('09:00', '09:00'), ...de('11:00', '13:00')])
  })

  it('dos lugares y tres personas en el mismo segundo: entran dos', async () => {
    const id = await evento(2)
    await delPersonal([id], '10:00', 30)
    await delPersonal([id], '10:30', 30)
    const tres = await Promise.all([1, 2, 3].map(() => reservar([id], '10:00')))
    expect(tres.map(r => r.status).sort()).toEqual([201, 409, 409])
  })
})

describe('cambiar un evento de hora desde su liga', () => {
  it('🔴 un grupo de 2 no ve la hora donde queda un lugar, y sí la que tiene dos', async () => {
    const id = await evento(2)
    expect((await reservar([id], '10:00')).status).toBe(201)
    const { body: mia } = await reservar([id], '16:00', 60, { partySize: 2 })
    const ofrece = await horasDeLaLiga(mia.cancelSecret)
    expect(ofrece.filter(h => h <= '13:00')).toEqual([...de('09:00', '09:00'), ...de('11:00', '13:00')])
    // La suya no se quita el lugar a ella misma.
    expect(ofrece).toContain('16:30')
    // Como la página: aparta la hora y luego confirma.
    const cambiarla = async (hora: string) => mover(mia.cancelSecret, hora, (await apartarCambio(mia.cancelSecret, hora)).body.holdId)
    expect(dijo(await cambiarla('10:00'))).toEqual(SIN_LUGAR)
    expect((await cambiarla('11:00')).status).toBe(200)
  })

  it('las mesas que ve una cita normal no cambian: un grupo de 3 en un negocio con mesa de 2', async () => {
    await prisma.table.create({ data: { venueId: venueId!, number: 'M1', capacity: 2, qrCode: `qr-${RUN}` } })
    const id = await cita()
    const { id: reserva } = await delPersonal([id], '16:00', 60, { partySize: 3 })
    const { cancelSecret } = await prisma.reservation.findUniqueOrThrow({ where: { id: reserva } })
    expect((await horasDeLaLiga(cancelSecret)).filter(h => h <= '13:00')).toEqual(CUARTOS)
  })
})

describe('un servicio junto con un evento', () => {
  const lleno = async () => {
    const [servicio, taller] = [await cita(30), await evento(1, 30)]
    expect((await reservar([taller], '10:30', 30)).status).toBe(201)
    return [servicio, taller]
  }

  it.each([
    ['el servicio primero', false],
    ['el evento primero', true],
  ])('🔴 con el evento lleno no se ofrece la hora que se iba a rechazar: %s', async (_caso, alReves) => {
    const ids = await lleno()
    if (alReves) ids.reverse()
    // De 10:30 a 11:00 está lleno; servicio + evento dura una hora.
    expect(await comoAlGuardar(await horas(ids), cabeReservando(ids))).toEqual([...de('09:00', '09:30'), ...de('11:00', '13:00')])
  })

  it.each([
    ['el servicio primero', false],
    ['el evento primero', true],
  ])('🔴 con otra cita en el único lugar, tampoco: %s', async (_caso, alReves) => {
    await ajustar({ pacingMaxPerSlot: null })
    const ids = [await cita(30), await evento(5, 30)]
    expect((await reservar([ids[0]], '10:30', 30)).status).toBe(201)
    if (alReves) ids.reverse()
    expect(await comoAlGuardar(await horas(ids), cabeReservando(ids))).toEqual([...de('09:00', '09:30'), ...de('11:00', '13:00')])
  })

  it('🔴 al cambiar de hora por su liga, tampoco', async () => {
    const ids = await lleno()
    const { body: mia } = await reservar(ids, '16:00')
    expect((await horasDeLaLiga(mia.cancelSecret)).filter(h => h <= '13:00')).toEqual([...de('09:00', '09:30'), ...de('11:00', '13:00')])
    expect((await mover(mia.cancelSecret, '10:00')).status).toBe(409)
    expect((await mover(mia.cancelSecret, '11:00')).status).toBe(200)
  })

  it('RECEPCIÓN sigue igual: al crear, su lista y su guardado sólo revisan el primero', async () => {
    const [servicio, taller] = await lleno()
    const [antes, alReves] = [
      [servicio, taller],
      [taller, servicio],
    ]
    expect(await comoAlGuardar(enHoras(await deRecepcion(antes)), cabeParaRecepcion(antes))).toEqual(CUARTOS)
    expect(enHoras(await deRecepcion(alReves)).filter(h => h <= '13:00')).toEqual([...de('09:00', '09:30'), ...de('11:00', '13:00')])
  })
})
