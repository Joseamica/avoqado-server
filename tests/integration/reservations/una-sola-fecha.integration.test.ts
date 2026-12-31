/**
 * hz:nube0000:na2e9b25: el dueño cierra un solo día (o le pone otro horario) sin tocar la semana. Lo que ve y puede hacer la clienta, lo que
 * sigue pudiendo recepción y las reservas que se cuentan como fuera, contra Postgres de verdad.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { ingestBookingRequested } from '@/services/aggregators/core/bookingIngestion.service'
import { createReservationForConsumer } from '@/services/consumer/reservation.consumer.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings, updateReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { ponerFechasEspeciales, verFechasEspeciales } from '@/services/reservation/fechasEspeciales.service'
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
const slug = `itest-fecha-${RUN}`
const DIAS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const CERRADO = { enabled: false, ranges: [] }
const abre = (...ranges: string[][]) => ({ enabled: true, ranges: ranges.map(([open, close]) => ({ open, close })) })

const hoy = formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd')
let viernes = otroDia(hoy, 7)
while (new Date(`${viernes}T12:00:00Z`).getUTCDay() !== 5) viernes = otroDia(viernes, 1)
const sabado = otroDia(viernes, 1)
const domingo = otroDia(viernes, 2)

let orgId: string | undefined
let venueId: string
let facial: string
let yoga: string
let staffId: string | undefined
let consumerId: string | undefined
let n = 0

const en = (fecha: string, hora: string) => fromZonedTime(`${fecha}T${hora}:00`, TZ)
const a = (fecha: string, hora: string, minutos = 60) => {
  const inicio = en(fecha, hora)
  return { startsAt: inicio.toISOString(), endsAt: new Date(inicio.getTime() + minutos * 60_000).toISOString() }
}
const publico = (metodo: 'get' | 'post', ruta: string) => {
  const cliente = request(app)
  return cliente[metodo](`/api/v1/public/venues/${slug}${ruta}`).set('cf-connecting-ip', `10.83.${Math.floor(++n / 250)}.${n % 250}`)
}
const semana = (dia: object, mas: object = {}) => ({ ...Object.fromEntries(DIAS.map(d => [d, dia])), ...mas }) as any
const ponerSemana = (operatingHours: object) => prisma.reservationSettings.update({ where: { venueId }, data: { operatingHours } })
const poner = (from: string, horario: any, mas: object = {}) => ponerFechasEspeciales({ venueId, from, horario, ...mas })
const apartar = (fecha: string, hora: string) =>
  publico('post', '/reservations/hold').send({ productIds: [facial], partySize: 1, ...a(fecha, hora) })
const reservar = (fecha: string, hora: string, mas: object = {}) =>
  publico('post', '/reservations').send({
    guestName: 'Ana',
    guestPhone: `55${String(++n).padStart(8, '0')}`,
    productId: facial,
    duration: 60,
    partySize: 1,
    ...a(fecha, hora),
    ...mas,
  })
const horas = async (fecha: string) => {
  const r = await publico('get', `/availability?date=${fecha}&duration=60&productId=${facial}&type=appointment`)
  expect(r.status).toBe(200)
  return r.body.slots.map((s: { startsAt: string }) => formatInTimeZone(new Date(s.startsAt), TZ, 'HH:mm')) as string[]
}
const apuntar = (fecha: string, hora: string, mas: Record<string, unknown> = {}) => {
  const duration = (mas.duration as number | undefined) ?? 60
  const startsAt = en(fecha, hora)
  const endsAt = new Date(startsAt.getTime() + duration * 60_000)
  return prisma.reservation.create({
    data: {
      venueId,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration,
      status: 'CONFIRMED',
      confirmationCode: `F${RUN}${++n}`,
      guestName: `Persona ${n}`,
      partySize: 1,
      ...mas,
    } as any,
  })
}
const nuevaClase = (fecha: string, hora: string) =>
  prisma.classSession.create({
    data: { venueId, productId: yoga, startsAt: en(fecha, hora), endsAt: new Date(a(fecha, hora).endsAt), duration: 60, capacity: 10 },
  })
const reservarClase = (classSessionId: string) =>
  createClassReservation(venueId, { classSessionId, guestName: 'Eva', guestPhone: '5512345678' }, {}, false)
const desdeLaApp = (fecha: string, hora: string, mas: object) =>
  createReservationForConsumer(consumerId!, slug, {
    startsAt: en(fecha, hora),
    endsAt: new Date(a(fecha, hora).endsAt),
    duration: 60,
    partySize: 1,
    ...mas,
  } as any)
const giro = (type: 'RESTAURANT' | 'SPA') => prisma.venue.update({ where: { id: venueId }, data: { type } })
const NO_ESE_DIA = { message: 'Ese día el negocio cambió su horario. Elige otra clase.', code: 'CLASS_DATE_CLOSED', statusCode: 409 }

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })).id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: orgId, timezone: TZ, status: 'ACTIVE', type: 'SPA', seatCapExempt: true },
    })
  ).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug } })).id
  const producto = (name: string, type: 'APPOINTMENTS_SERVICE' | 'CLASS') =>
    prisma.product.create({
      data: { venueId, categoryId, name, sku: `${name}-${RUN}`, price: 100, availableOnline: true, type, duration: 60 },
    })
  facial = (await producto('Facial', 'APPOINTMENTS_SERVICE')).id
  yoga = (await producto('Yoga', 'CLASS')).id
  staffId = (await prisma.staff.create({ data: { email: `${slug}@test.mx`, firstName: 'Recepción', lastName: 'Prueba' } })).id
  consumerId = (await prisma.consumer.create({ data: { email: `${slug}@consumer.mx`, firstName: 'Lía', phone: '5587654321' } })).id
})
beforeEach(async () => {
  await prisma.reservationSettings.deleteMany({ where: { venueId } })
  await prisma.reservationSettings.create({
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 5,
      classUpfrontDefault: 'at_venue',
      operatingHours: semana(abre(['09:00', '20:00']), { sunday: CERRADO }),
    },
  })
})
afterEach(async () => {
  if (!venueId) return
  await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
  await prisma.aggregatorBooking.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await giro('SPA')
})
afterAll(async () => {
  if (venueId) {
    await prisma.aggregatorOutbox.deleteMany({ where: { venueId } })
    await prisma.aggregatorProductLink.deleteMany({ where: { venueId } })
    await prisma.aggregatorConnection.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (consumerId) await prisma.consumer.deleteMany({ where: { id: consumerId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('citas', () => {
  it('🔴 cierra ese viernes: no salen horas, no se aparta ni se reserva; el siguiente sigue igual', async () => {
    expect(await horas(viernes)).toContain('12:00')
    await poner(viernes, CERRADO)
    expect(await horas(viernes)).toEqual([])
    for (const r of [await apartar(viernes, '12:00'), await reservar(viernes, '12:00')]) {
      expect([r.status, r.body.message]).toEqual([409, 'Este horario ya no está disponible. Por favor elige otro horario.'])
    }
    expect((await reservar(otroDia(viernes, 7), '12:00')).status).toBe(201)
  })

  it('🔴 la liga vieja sin servicio y la app de clientes tampoco entran ese día; antes de cerrarlo, sí', async () => {
    const sinServicio = () => reservar(viernes, '12:00', { productId: undefined })
    const app_ = () => desdeLaApp(viernes, '12:00', { productId: facial })
    expect((await sinServicio()).status).toBe(201)
    await expect(app_()).resolves.toBeTruthy()
    await poner(viernes, CERRADO)
    expect((await sinServicio()).status).toBe(409)
    await expect(app_()).rejects.toMatchObject({ statusCode: 409 })
  })

  it('le pone otro horario: cierra a las 15:00 ese día, y la última cita es la que termina a esa hora', async () => {
    await poner(viernes, abre(['10:00', '15:00']))
    const h = await horas(viernes)
    expect([h[0], h.at(-1)]).toEqual(['10:00', '14:00'])
    expect((await reservar(viernes, '14:30')).status).toBe(409)
    expect((await reservar(viernes, '14:00')).status).toBe(201)
  })

  it('abre un domingo que la semana tiene cerrado, y al quitarlo vuelve a cerrar', async () => {
    await poner(domingo, abre(['10:00', '14:00']))
    expect((await reservar(domingo, '11:00')).status).toBe(201)
    expect((await poner(domingo, null)).specialDates).toEqual([])
    expect(await horas(domingo)).toEqual([])
  })

  it('sin ajustes guardados también cuenta: vale la semana de fábrica menos esa fecha', async () => {
    await prisma.reservationSettings.deleteMany({ where: { venueId } })
    await poner(viernes, CERRADO)
    const { operatingHours } = await getReservationSettings(venueId)
    expect(operatingHours.fechas).toEqual({ [viernes]: CERRADO })
    expect(operatingHours.monday.enabled).toBe(true)
  })

  it('la página pública y los ajustes enseñan la semana como siempre y las fechas aparte', async () => {
    await poner(viernes, CERRADO)
    const { body } = await publico('get', '/info')
    expect(Object.keys(body.operatingHours).sort()).toEqual([...DIAS].sort())
    expect(body.specialDates).toEqual([{ date: viernes, ...CERRADO }])
    // Guardar la semana desde un panel de hoy no borra la fecha.
    await updateReservationSettings(venueId, { operatingHours: semana(abre(['08:00', '20:00'])) })
    expect((await verFechasEspeciales(venueId)).specialDates).toEqual([{ date: viernes, ...CERRADO }])
  })
})

describe('clases', () => {
  const enLista = async (fecha: string, ruta: string) =>
    (await publico('get', `/availability?${ruta.replace(/FECHA/g, fecha)}`)).body.slots.map((s: any) => s.classSessionId)
  const LISTAS = [`dateFrom=FECHA&dateTo=FECHA&type=class`, `date=FECHA&type=class`, `date=FECHA&type=class&productId=PRODUCTO`]
  const listas = (fecha: string) => Promise.all(LISTAS.map(l => enLista(fecha, l.replace('PRODUCTO', yoga))))

  it('🔴 la clase de ese día no sale en ninguna lista ni se reserva; recepción sí la puede usar', async () => {
    const clase = await nuevaClase(viernes, '10:00')
    const otra = await nuevaClase(sabado, '10:00')
    expect(await listas(viernes)).toEqual([[clase.id], [clase.id], [clase.id]])
    const suya = await reservarClase(otra.id)
    await poner(viernes, CERRADO)
    expect(await listas(viernes)).toEqual([[], [], []])
    await expect(reservarClase(clase.id)).rejects.toMatchObject(NO_ESE_DIA)
    await expect(desdeLaApp(viernes, '10:00', { classSessionId: clase.id })).rejects.toMatchObject(NO_ESE_DIA)

    const cambiar = (rescheduledBy: string) =>
      rescheduleClassReservation({ venueId, reservationId: suya.id, newClassSessionId: clase.id, rescheduledBy })
    await expect(cambiar('CUSTOMER')).rejects.toMatchObject(NO_ESE_DIA)
    // No perdió la que tenía.
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: suya.id } })).status).toBe('CONFIRMED')
    await expect(cambiar(staffId!)).resolves.toBeTruthy()
  })

  it('una clase fuera del horario de la semana se sigue reservando: sólo la frena una fecha', async () => {
    const madrugadora = await nuevaClase(viernes, '06:00')
    await expect(reservarClase(madrugadora.id)).resolves.toBeTruthy()
    await poner(otroDia(viernes, 7), CERRADO)
    await expect(reservarClase(madrugadora.id)).resolves.toBeTruthy()
  })

  it('TotalPass: la clase de un día cerrado se le niega como cancelada', async () => {
    const clase = await nuevaClase(viernes, '10:00')
    const conn = await prisma.aggregatorConnection.create({
      data: { venueId, provider: 'TOTALPASS', externalPlaceId: `p-${RUN}`, webhookToken: `t-${RUN}`, status: 'ACTIVE' },
    })
    await prisma.aggregatorProductLink.create({ data: { connectionId: conn.id, venueId, productId: yoga, externalPlanId: '1' } })
    await prisma.aggregatorSessionLink.create({
      data: { connectionId: conn.id, venueId, classSessionId: clase.id, externalOccurrenceId: `o-${RUN}` },
    })
    const pedir = (quien: string) =>
      ingestBookingRequested(
        { id: conn.id, venueId, provider: 'TOTALPASS' },
        {
          kind: 'BOOKING_REQUESTED',
          externalBookingId: `${quien}-${RUN}`,
          externalOccurrenceId: `o-${RUN}`,
          externalUserId: `${quien}${RUN}`,
          externalPlanCode: null,
          placeId: null,
          user: { name: quien, email: null, phone: null },
          seatRef: null,
        },
        new Date(),
      )
    expect(await pedir('Uno')).toMatchObject({ decision: 'ACCEPTED' })
    await poner(viernes, CERRADO)
    expect(await pedir('Dos')).toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
    expect(await pedir('Uno')).toMatchObject({ decision: 'DUPLICATE' })
  })
})

describe('las reservas que quedan fuera', () => {
  const fuera = async (...args: Parameters<typeof poner>) => {
    const { outside } = await poner(...args)
    expect(outside.reservations.length).toBe(outside.total)
    return outside.reservations.map(r => formatInTimeZone(r.startsAt, TZ, 'dd HH:mm'))
  }
  const dia = (fecha: string) => fecha.slice(8)

  it('🔴 cuenta las que no caben, sin tocarlas; repetirlo da lo mismo, y ver no guarda', async () => {
    const dentro = await apuntar(viernes, '10:00', { productId: facial, productIds: [facial] })
    const tarde = await apuntar(viernes, '14:30', { productId: facial, productIds: [facial] })
    await apuntar(viernes, '16:00', { status: 'CANCELLED' })
    await apuntar(sabado, '16:00')
    const nuevo = abre(['09:00', '15:00'])

    const vista = await poner(viernes, nuevo, { soloVer: true })
    expect(await prisma.reservationDateOverride.count({ where: { venueId } })).toBe(0)
    const hecho = await poner(viernes, nuevo)
    expect(hecho).toEqual(vista)
    expect(hecho.outside).toEqual({
      total: 1,
      version: expect.any(String),
      reservations: [
        {
          id: tarde.id,
          confirmationCode: tarde.confirmationCode,
          startsAt: tarde.startsAt,
          partySize: 1,
          name: tarde.guestName,
          service: 'Facial',
        },
      ],
    })
    expect(await poner(viernes, nuevo)).toEqual(vista)
    expect(await prisma.reservation.findMany({ where: { id: { in: [dentro.id, tarde.id] }, status: 'CONFIRMED' } })).toHaveLength(2)
  })

  it('la madrugada es de esa noche hasta las 4:00 en punto; después, ya no', async () => {
    await ponerSemana(semana(abre(['18:00', '02:00'])))
    await apuntar(sabado, '01:00')
    await apuntar(sabado, '04:00')
    await apuntar(sabado, '04:01')
    expect(await fuera(viernes, CERRADO)).toEqual([`${dia(sabado)} 01:00`, `${dia(sabado)} 04:00`])
  })

  it('si la noche cerraba más tarde que las 4:00, llega hasta ahí', async () => {
    await ponerSemana(semana(CERRADO, { friday: abre(['22:00', '06:00']) }))
    await apuntar(sabado, '05:00')
    expect(await fuera(viernes, CERRADO)).toEqual([`${dia(sabado)} 05:00`])
  })

  it('🔴 si mientras lo revisaba reservó alguien más, no se guarda: el dueño siempre vio a quién deja fuera', async () => {
    await apuntar(viernes, '11:00')
    const vio = (await poner(viernes, CERRADO, { soloVer: true })).outside
    await apuntar(viernes, '12:00')
    await expect(poner(viernes, CERRADO, { version: vio.version })).rejects.toMatchObject({ statusCode: 409, code: 'OUTSIDE_CHANGED' })
    expect(await prisma.reservationDateOverride.count({ where: { venueId } })).toBe(0)

    const ahora = (await poner(viernes, CERRADO, { soloVer: true })).outside
    expect(ahora.total).toBe(2)
    expect((await poner(viernes, CERRADO, { version: ahora.version })).outside).toEqual(ahora)

    // Quitar, igual: el domingo abría sólo por su fecha, hasta las 6:00 del lunes.
    await poner(domingo, abre(['20:00', '06:00']))
    const alQuitar = (await poner(domingo, null, { soloVer: true })).outside
    expect(alQuitar.total).toBe(0)
    await apuntar(otroDia(domingo, 1), '05:00', { duration: 30 })
    await expect(poner(domingo, null, { version: alQuitar.version })).rejects.toMatchObject({ code: 'OUTSIDE_CHANGED' })
    expect((await verFechasEspeciales(venueId)).specialDates.map(f => f.date)).toContain(domingo)
  })

  it('la que movieron de hora, o ya es de otra persona, también cuenta como cambio', async () => {
    const cita = await apuntar(viernes, '11:00')
    const { version } = (await poner(viernes, CERRADO, { soloVer: true })).outside
    for (const data of [
      { startsAt: en(viernes, '12:00'), endsAt: en(viernes, '13:00') },
      { startsAt: cita.startsAt, guestName: 'Beto' },
    ]) {
      await prisma.reservation.update({ where: { id: cita.id }, data })
      await expect(poner(viernes, CERRADO, { version })).rejects.toMatchObject({ code: 'OUTSIDE_CHANGED' })
    }
  })

  it('de una fecha a otra, cada reserva una sola vez', async () => {
    await ponerSemana(semana(abre(['18:00', '02:00'])))
    await apuntar(viernes, '19:00')
    await apuntar(sabado, '01:00')
    await apuntar(domingo, '01:00')
    expect(await fuera(viernes, CERRADO, { to: domingo })).toEqual([
      `${dia(viernes)} 19:00`,
      `${dia(sabado)} 01:00`,
      `${dia(domingo)} 01:00`,
    ])
  })

  it('al quitar la fecha se cuenta contra la semana', async () => {
    await poner(domingo, abre(['10:00', '14:00']))
    await apuntar(domingo, '11:00')
    expect(await fuera(domingo, null)).toEqual([`${dia(domingo)} 11:00`])
  })

  it('una MESA cabe si llega una hora antes de cerrar aunque se quede más; una cita, sólo si termina', async () => {
    await giro('RESTAURANT')
    await apuntar(viernes, '14:00', { duration: 120 })
    await apuntar(viernes, '14:05', { duration: 120 })
    await apuntar(viernes, '14:00', { duration: 120, productId: facial, productIds: [facial] })
    const { outside } = await poner(viernes, abre(['10:00', '15:00']))
    expect(outside.reservations.map(r => [formatInTimeZone(r.startsAt, TZ, 'HH:mm'), r.service])).toEqual([
      ['14:00', 'Facial'],
      ['14:05', null],
    ])
  })

  it('🔴 unas vacaciones con muchas reservas: se enseñan todas las contadas, hasta 500', async () => {
    const r = a(viernes, '12:00')
    await prisma.reservation.createMany({
      data: Array.from({ length: 503 }, (_, i) => ({
        venueId,
        startsAt: r.startsAt,
        endsAt: r.endsAt,
        blockedEndsAt: r.endsAt,
        duration: 60,
        status: 'CONFIRMED' as const,
        confirmationCode: `M${RUN}${i}`,
        partySize: 1,
      })),
    })
    const { outside } = await poner(viernes, CERRADO, { soloVer: true })
    expect([outside.total, outside.reservations.length]).toEqual([503, 500])
    // De las que no caben en la lista también se da cuenta: una cancela y entra otra, y el total es el mismo.
    const ultima = await prisma.reservation.findFirstOrThrow({ where: { venueId }, orderBy: { id: 'desc' } })
    await prisma.reservation.update({ where: { id: ultima.id }, data: { status: 'CANCELLED' } })
    await apuntar(viernes, '13:00')
    expect((await poner(viernes, CERRADO, { soloVer: true })).outside).toMatchObject({ total: 503, reservations: outside.reservations })
    await expect(poner(viernes, CERRADO, { version: outside.version })).rejects.toMatchObject({ code: 'OUTSIDE_CHANGED' })
  })
})

describe('lo que no se deja guardar', () => {
  const noDeja = (p: Promise<unknown>, texto: string) =>
    expect(p).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(texto) })

  it('ayer, al revés, demasiados días de una vez o un día abierto sin horas', async () => {
    await noDeja(poner(otroDia(hoy, -1), CERRADO), 'de hoy en adelante')
    await noDeja(poner(sabado, CERRADO, { to: viernes }), 'posterior a la inicial')
    await noDeja(poner(viernes, CERRADO, { to: otroDia(viernes, 92) }), 'el máximo es 92')
    await noDeja(poner(viernes, abre()), 'Pon a qué hora abre y cierra')
    expect(await prisma.reservationDateOverride.count({ where: { venueId } })).toBe(0)
    await expect(poner(viernes, CERRADO, { to: otroDia(viernes, 91) })).resolves.toBeTruthy()
  })

  it('más de 366 fechas por delante; quitar siempre se puede', async () => {
    await prisma.reservationDateOverride.createMany({
      data: Array.from({ length: 366 }, (_, i) => ({ venueId, date: otroDia(sabado, i), enabled: false, ranges: [] })),
    })
    await noDeja(poner(viernes, CERRADO), 'Ya tienes 366')
    await expect(poner(sabado, abre(['10:00', '12:00']))).resolves.toBeTruthy()
    expect((await poner(sabado, null)).specialDates).toHaveLength(365)
  })

  it('dos noches encimadas, desde la fecha y desde la semana', async () => {
    await noDeja(poner(viernes, abre(['20:00', '10:00'])), 'se encima con el turno del sábado')
    await poner(viernes, abre(['20:00', '05:00']))
    await noDeja(
      updateReservationSettings(venueId, { operatingHours: semana(abre(['04:00', '20:00'])) }),
      'se encima con el turno del sábado',
    )
    // 🔴 Una noche que ya terminó no estorba: el DUEÑO ya ni la ve para quitarla.
    await poner(viernes, null)
    const anteayer = otroDia(new Date().toISOString().slice(0, 10), -2)
    await prisma.reservationDateOverride.create({
      data: { venueId, date: anteayer, enabled: true, ranges: [{ open: '18:00', close: '02:00' }] },
    })
    await expect(updateReservationSettings(venueId, { operatingHours: semana(abre(['01:00', '20:00'])) })).resolves.toBeTruthy()
    // Otro ajuste sin tocar el horario se guarda como siempre.
    await expect(updateReservationSettings(venueId, { minNoticeMin: 30 })).resolves.toBeTruthy()
  })
})

describe('dos cosas a la vez', () => {
  it('🔴 reservar mientras se cierra: o ya no entra, o sale en el conteo; cita y clase, las 12 veces', async () => {
    for (let i = 0; i < 6; i++) {
      const clase = await nuevaClase(viernes, '10:00')
      for (const entra of [
        async () => (await reservar(viernes, '12:00')).status === 201,
        () =>
          reservarClase(clase.id).then(
            () => true,
            e => {
              expect(e).toMatchObject({ statusCode: 409 })
              return false
            },
          ),
      ]) {
        const [entro, { outside }] = await Promise.all([entra(), poner(viernes, CERRADO)])
        expect({ entro, contadas: outside.total }).toEqual({ entro, contadas: entro ? 1 : 0 })
        await prisma.reservation.deleteMany({ where: { venueId } })
        await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
        // Desde el panel, que manda lo que el dueño vio (nadie): o ella no entra, o él no guarda sin verla.
        const { version } = (await poner(viernes, CERRADO, { soloVer: true })).outside
        const [reservo, guardo] = await Promise.all([
          entra(),
          poner(viernes, CERRADO, { version }).then(
            () => true,
            e => {
              expect(e).toMatchObject({ code: 'OUTSIDE_CHANGED' })
              return false
            },
          ),
        ])
        expect(reservo).toBe(!guardo)
        await prisma.reservation.deleteMany({ where: { venueId } })
        await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
      }
    }
  })

  it('dos personas guardan la misma fecha: queda una sola, completa', async () => {
    await Promise.all([poner(viernes, CERRADO), poner(viernes, abre(['10:00', '12:00']))])
    const filas = await prisma.reservationDateOverride.findMany({ where: { venueId } })
    expect(filas).toHaveLength(1)
    expect(filas[0].ranges).toEqual(filas[0].enabled ? [{ open: '10:00', close: '12:00' }] : [])
  })
})
