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
import { getAvailability } from '@/controllers/dashboard/reservation.dashboard.controller'
import { createReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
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
const slug = `itest-a-la-vez-${RUN}`
const fecha = otroDia(formatInTimeZone(new Date(RUN), TZ, 'yyyy-MM-dd'), 7)
const semana = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(d => [
    d,
    { enabled: true, ranges: [{ open: '09:00', close: '22:00' }] },
  ]),
)
const BASE = `/api/v1/public/venues/${slug}`
const LLENO = [409, 'Este horario ya no está disponible. Por favor elige otro horario.']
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
const apartar = (ids: string[], hora: string, minutos = 60, mas: object = {}) =>
  publico('post', '/reservations/hold').send({ productIds: ids, partySize: 1, ...rato(hora, minutos), ...mas })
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
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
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

  it('🔴 RECEPCIÓN mueve al grupo de 2: su lista tampoco le ofrece la hora donde queda un lugar', async () => {
    const id = await evento(2)
    await delPersonal([id], '10:00', 30)
    await delPersonal([id], '10:30', 30)
    const grupo = await delPersonal([id], '16:00', 60, { partySize: 2 })
    // Como el panel: manda sólo la reserva y la fecha.
    const pide = async (mas: object = {}) => {
      const res = { json: jest.fn() }
      const falla = jest.fn()
      await getAvailability({ params: { venueId }, query: { date: fecha, reservationId: grupo.id, ...mas } } as any, res as any, falla)
      expect(falla).not.toHaveBeenCalled()
      return enHoras(res.json.mock.calls[0][0].slots).filter(h => h <= '13:00')
    }
    const mueve = async (hora: string) =>
      updateReservation(
        venueId!,
        grupo.id,
        { startsAt: new Date(rato(hora).startsAt), endsAt: new Date(rato(hora).endsAt) },
        { writeOrigin: 'DASHBOARD' },
      ).then(
        () => true,
        e => {
          if (e.statusCode !== 409) throw e
          return false
        },
      )
    expect(await comoAlGuardar(await pide(), mueve)).toEqual([...de('09:00', '09:00'), ...de('11:00', '13:00')])
    // Si en la misma edición baja a una persona, sí cabe.
    expect(await pide({ partySize: '1' })).toEqual(CUARTOS)
  })

  it('🔴 un evento no le quita su lugar a una cita, ni al revés: tampoco mientras se aparta el cambio', async () => {
    await ajustar({ pacingMaxPerSlot: null })
    const [servicio, taller] = [await cita(), await evento(5)]
    expect((await reservar([servicio], '10:00')).status).toBe(201)
    const { body: mia } = await reservar([taller], '16:00')
    expect(await horasDeLaLiga(mia.cancelSecret)).toContain('10:00')
    expect((await apartarCambio(mia.cancelSecret, '10:00')).status).toBe(201)
    // Aparta las 12:00 para su taller: la cita de otra a las 12:00 sigue libre, en la lista y al reservar.
    expect((await apartarCambio(mia.cancelSecret, '12:00')).status).toBe(201)
    expect(await comoAlGuardar(await horas([servicio]), cabeReservando([servicio]))).toEqual([
      ...de('09:00', '09:00'),
      ...de('11:00', '13:00'),
    ])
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

  it('🔴 si RECEPCIÓN guarda el evento primero, su cita también cuenta: la tercera a la vez no cabe', async () => {
    const [servicio, taller] = [await cita(30), await evento(5, 30)]
    const mixta = await delPersonal([taller, servicio], '10:00')
    expect(mixta.productIds).toEqual([servicio, taller])
    expect(mixta.productId).toBe(servicio)
    expect((await reservar([servicio], '10:00', 30)).status).toBe(201)
    expect(await horas([servicio], 30)).not.toContain('10:00')
    expect(dijo(await reservar([servicio], '10:00', 30))).toEqual(LLENO)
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

describe('citas con dos lugares', () => {
  /** Con 15 min de preparación: una ocupa de 10:00 a 11:15 y otra de 11:15 a 12:30. Nunca coinciden. */
  const encadenadas = async () => {
    const id = await cita(60, 15)
    expect((await reservar([id], '10:00')).status).toBe(201)
    expect((await reservar([id], '11:15')).status).toBe(201)
    return id
  }
  // La tercera a las 11:00 llena de 11:00 a 12:15, y una cita ocupa 75 min con su preparación.
  const CON_TRES = [...de('09:00', '09:45'), ...de('12:15', '13:00')]

  it('🔴 una hasta las 11:00 con su preparación y otra a las 11:15: las 11:00 se ofrecen, se apartan y quedan', async () => {
    const id = await encadenadas()
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual(CUARTOS)
    const suyo = await apartar([id], '11:00')
    expect(suyo.status).toBe(201)
    expect((await reservar([id], '11:00', 60, { holdId: suyo.body.holdId })).status).toBe(201)
  })

  it('la tercera a la vez no cabe por ninguna puerta', async () => {
    const id = await encadenadas()
    const { body: mia } = await reservar([id], '16:00')
    await delPersonal([id], '11:00')
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual(CON_TRES)
    expect((await horasDeLaLiga(mia.cancelSecret)).filter(h => h <= '13:00')).toEqual(CON_TRES)
    const conTaller = [id, await evento(5, 15)]
    for (const hora of ['10:00', '11:00', '12:00']) {
      expect(dijo(await apartar([id], hora))).toEqual(LLENO)
      expect(dijo(await reservar(conTaller, hora, 75))).toEqual(LLENO)
      expect(dijo(await apartarCambio(mia.cancelSecret, hora))).toEqual(LLENO)
      expect(dijo(await mover(mia.cancelSecret, hora))).toEqual(LLENO)
    }
    // A la IA no le cuenta la preparación (hz:bea1acdf:D1): a las 12:00 la primera ya acabó y sólo coinciden dos hasta las 12:15.
    await expect(delPersonal([id], '11:00', 60, {}, { writeOrigin: 'MCP' })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('🔴 citas y apartados se cuentan juntos: uno después de la otra es un lugar; a la vez, dos', async () => {
    const [una, doble] = [await cita(60), await cita(120)]
    expect((await reservar([una], '10:00')).status).toBe(201)
    expect((await apartar([una], '11:00')).status).toBe(201)
    const larga = await apartar([doble], '10:00', 120)
    expect(larga.status).toBe(201)
    // Ya son dos todo el rato: una apartada y, primero, una cita; luego, otra apartada.
    expect(dijo(await apartar([una], '10:00'))).toEqual(LLENO)
    expect(dijo(await apartar([una], '11:00'))).toEqual(LLENO)
    expect((await apartar([una], '12:00')).status).toBe(201)
  })

  it.each([
    ['apartan', apartar],
    ['reservan sin apartar', reservar],
  ])('🔴 tres personas %s las 11:00 en el mismo segundo y queda un lugar: entra una', async (_caso, pedir) => {
    const id = await encadenadas()
    for (let i = 0; i < 4; i++) {
      const tres = await Promise.all([1, 2, 3].map(() => pedir([id], '11:00')))
      expect(tres.map(r => r.status).sort()).toEqual([201, 409, 409])
      await prisma.slotHold.deleteMany({ where: { venueId } })
      await prisma.reservation.deleteMany({ where: { venueId, startsAt: new Date(rato('11:00').startsAt) } })
    }
  })

  it('🔴 cambiar de hora desde su liga: ve las 11:00 y sí se cambia, con apartado o sin él', async () => {
    const id = await encadenadas()
    const { body: mia } = await reservar([id], '16:00')
    expect((await horasDeLaLiga(mia.cancelSecret)).filter(h => h <= '13:00')).toEqual(CUARTOS)
    const cambio = await apartarCambio(mia.cancelSecret, '11:00')
    expect((await mover(mia.cancelSecret, '11:00', cambio.body.holdId)).status).toBe(200)
    expect((await mover(mia.cancelSecret, '10:45')).status).toBe(200)
  })

  it('🔴 con anticipo en línea: abre su pago a las 11:00, y ya con ella no cabe otra', async () => {
    const id = await encadenadas()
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
      const vio = { aPagarHoyEsperado: 50, aPagarEnLaCitaEsperado: 50 }
      const abierta = await reservar([id], '11:00', 60, vio)
      expect([abierta.status, abierta.body.checkoutUrl]).toEqual([201, 'https://pagar.example.test'])
      expect(dijo(await reservar([id], '11:00', 60, vio))).toEqual(LLENO)
      expect((await horas([id])).filter(h => h <= '13:00')).toEqual(CON_TRES)
    } finally {
      await prisma.reservationCheckout.deleteMany({ where: { venueId } })
      await ajustar({ depositMode: 'none', depositPercentage: null })
      await prisma.ecommerceMerchant.delete({ where: { id: comercio.id } })
    }
  })

  it('🔴 RECEPCIÓN, por ritmo del negocio: ve la hora que sí cabe; y como siempre, guarda aunque esté lleno', async () => {
    const id = await encadenadas()
    expect(enHoras(await deRecepcion([id])).filter(h => h <= '13:00')).toEqual(CUARTOS)
    for (let i = 0; i < 3; i++) await expect(delPersonal([id], '11:00')).resolves.toMatchObject({ status: 'CONFIRMED' })
    expect(enHoras(await deRecepcion([id]))).not.toContain('11:00')
  })
})

describe('con un solo lugar no cambia nada', () => {
  it.each([
    ['puesto por el dueño', 1],
    ['sin límite, como nace un negocio de citas', null],
  ])('%s: cualquier cita que toque el rato lo ocupa', async (_caso, limite) => {
    await ajustar({ pacingMaxPerSlot: limite })
    const id = await cita(60, 15)
    expect((await reservar([id], '10:00')).status).toBe(201)
    expect((await reservar([id], '12:15')).status).toBe(201)
    // Entre las 11:15 y las 12:15 queda una hora, y una cita ocupa 75 min con su preparación.
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual([])
    expect((await horas([id]))[0]).toBe('13:30')
  })
})

describe('con agenda por profesionista y límite de dos', () => {
  const personal: string[] = []
  let id: string
  const persona = async () => {
    const { id: staffId } = await prisma.staff.create({
      data: { firstName: `S${++n}`, lastName: 'P', email: `s${n}-${RUN}@test.mx`, organizations: { create: { organizationId: orgId! } } },
    })
    const { id: staffVenueId } = await prisma.staffVenue.create({ data: { staffId, venueId: venueId!, role: 'WAITER' } })
    await prisma.productStaff.create({ data: { venueId: venueId!, productId: id, staffVenueId } })
    await prisma.staffSchedule.create({ data: { venueId: venueId!, staffVenueId, weekly: semana } })
    personal.push(staffId)
  }
  const con = (i: number) => ({ assignedStaffId: personal[i] })
  /** Cuatro profesionistas: una atiende de 10:00 a 11:00 y otra de 11:00 a 12:00. */
  const encadenadas = async () => {
    await delPersonal([id], '10:00', 60, con(0))
    await delPersonal([id], '11:00', 60, con(1))
  }
  const estado = async (hora: string) => {
    const slot = (await deRecepcion([id], 60, { includeFull: true })).find(s => enHora(s.startsAt) === hora)
    return slot && (slot.available === false ? slot.reason : 'LIBRE')
  }
  const aviso = (occupancy: number) => ({
    statusCode: 409,
    code: 'OVER_CAPACITY_CONFIRMATION_REQUIRED',
    details: { preview: { occupancy, limit: 2 } },
  })

  beforeAll(async () => {
    await ajustar({ capacityMode: 'per_staff', showStaffPicker: true })
    id = await cita()
    for (let i = 0; i < 4; i++) await persona()
  })
  afterAll(async () => {
    await ajustar({ capacityMode: 'pacing', showStaffPicker: false })
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.slotHold.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: { in: personal } } })
  })

  it('🔴 la CLIENTA ve las 10:30 y quedan con quien está libre; la tercera a la vez, no', async () => {
    await encadenadas()
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual(CUARTOS)
    expect((await reservar([id], '10:30', 60, { staffId: personal[2] })).status).toBe(201)
    expect(await comoAlGuardar(await horas([id]), cabeReservando([id]))).toEqual([...de('09:00', '09:30'), ...de('11:30', '13:00')])
    expect(dijo(await reservar([id], '10:30', 60, { staffId: personal[3] }))).toEqual(LLENO)
  })

  it('🔴 RECEPCIÓN: donde su lista dice que hay, guarda sin confirmar; donde dice lleno, le pide confirmar con la cuenta de a la vez', async () => {
    await encadenadas()
    expect(await estado('10:30')).toBe('LIBRE')
    await delPersonal([id], '10:30', 60, con(2))
    expect(await estado('10:30')).toBe('FULL')
    await expect(delPersonal([id], '10:30', 60, con(3))).rejects.toMatchObject(aviso(2))
    await delPersonal([id], '10:30', 60, con(3), { allowOverCapacity: true })
    // Confirmar pasa por encima del límite del negocio, nunca de una persona ocupada.
    await expect(delPersonal([id], '10:30', 60, con(0), { allowOverCapacity: true })).rejects.toMatchObject({ statusCode: 409 })
    await expect(delPersonal([id], '10:30', 60, con(3), { allowOverCapacity: true })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('🔴 RECEPCIÓN mueve una cita: igual', async () => {
    await encadenadas()
    const muevela = async (staff: number, contexto: object = {}) => {
      const { id: suya } = await delPersonal([id], '16:00', 60, con(staff))
      const { startsAt, endsAt } = rato('10:30')
      return updateReservation(
        venueId!,
        suya,
        { startsAt: new Date(startsAt), endsAt: new Date(endsAt) },
        { writeOrigin: 'DASHBOARD', ...contexto },
        'recepcion',
      )
    }
    await expect(muevela(2)).resolves.toMatchObject({ assignedStaffId: personal[2] })
    await expect(muevela(3)).rejects.toMatchObject(aviso(2))
    await expect(muevela(0, { allowOverCapacity: true })).rejects.toMatchObject({ statusCode: 409 })
  })
})
