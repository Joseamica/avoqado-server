/**
 * hz:dfe25992:D22: en línea ya no entran más grupos de los que caben. La CLIENTA (página y «Cambiar horario») se topa con las mesas y con
 * «Máximo por horario»; el personal (panel y POS) ve qué mesas quedan de verdad y puede sentar de más.
 */
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import * as reservas from '@/services/dashboard/reservation.dashboard.service'
import * as panel from '@/controllers/dashboard/reservation.dashboard.controller'
import { mergeOrders, splitOrderBySeat, splitOrderItems, updateOrderDetails } from '@/services/mobile/order.mobile.service'
import { juntarCuantosSonEnTx } from '@/services/reservation/cuantosSon'
import { updateGuestInfo } from '@/services/tpv/order.tpv.service'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'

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
const slug = `itest-cupo-${RUN}`
const NO_CABE = [409, 'SIN_MESA', 'Este horario ya no está disponible. Por favor elige otro horario.']
const NO_RECIBE = [400, 'SIN_RESERVA_DE_MESA', 'Este negocio no recibe reservas de mesa en línea por ahora. Llámale para reservar.']
let orgId: string | undefined
let venueId: string
let categoryId: string
let n = 0

const dia = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)
const h = (hora: number, min = 0, masDias = 0) => {
  const d = new Date(`${dia}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + masDias)
  d.setUTCHours(hora, min, 0, 0)
  return d
}
const iso = (hora: number, min = 0) => h(hora, min).toISOString()
// Cada petición, otro visitante: el tope público es por IP real.
const ip = () => `10.81.${Math.floor(++n / 250)}.${n % 250}`
const publica = (metodo: 'get' | 'post', ruta: string) =>
  request(app)[metodo](`/api/v1/public/venues/${slug}${ruta}`).set('cf-connecting-ip', ip())

/** La CLIENTA guarda desde la página. */
const reservar = (partySize: number, inicio = h(20), extra: object = {}, min = 60) =>
  publica('post', '/reservations').send({
    guestName: `Grupo ${++n}`,
    guestPhone: `55${String(n).padStart(8, '0')}`,
    startsAt: inicio.toISOString(),
    endsAt: new Date(inicio.getTime() + min * 60_000).toISOString(),
    duration: min,
    partySize,
    ...extra,
  })
const motivo = (r: { status: number; body: any }) => [r.status, r.body.code, r.body.message]
/** Las horas que ve la CLIENTA. */
const horas = async (partySize?: number): Promise<string[]> => {
  const r = await publica('get', `/availability?date=${dia}&duration=60&type=appointment${partySize ? `&partySize=${partySize}` : ''}`)
  expect(r.status).toBe(200)
  return r.body.slots.filter((s: any) => s.available).map((s: any) => s.startsAt)
}
const ficha = async () => (await publica('get', '/info')).body

/** El panel y el POS preguntan por la misma ruta. El POS no manda personas ni mesa. */
const delPanel = async (query: object): Promise<Array<{ startsAt: string; mesas: string[] }>> => {
  const res = { json: jest.fn() }
  const next = jest.fn()
  await panel.getAvailability({ params: { venueId }, query: { date: dia, duration: '60', ...query } } as any, res as any, next)
  expect(next).not.toHaveBeenCalled()
  return res.json.mock.calls[0][0].slots.map((s: any) => ({
    startsAt: s.startsAt.toISOString(),
    mesas: s.availableTables.map((t: any) => t.id),
  }))
}
const mesasLibres = async (hora: string, query: object = {}) => (await delPanel(query)).find(s => s.startsAt === hora)?.mesas ?? null
/** RECEPCIÓN guarda desde el panel o el POS. */
const recepcion = async (partySize: number, inicio = h(20), extra: object = {}) => {
  const res: any = { json: jest.fn(), status: jest.fn(() => res) }
  const next = jest.fn()
  await panel.createReservation(
    {
      params: { venueId },
      authContext: { userId: undefined },
      body: {
        startsAt: inicio,
        endsAt: new Date(inicio.getTime() + 3_600_000),
        duration: 60,
        partySize,
        guestName: 'Por teléfono',
        channel: 'PHONE',
        ...extra,
      },
    } as any,
    res,
    next,
  )
  if (next.mock.calls.length) throw next.mock.calls[0][0]
  return { status: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0][0] }
}
const mesas = async (caps: number[], extra: object = {}) => {
  const creadas = []
  for (const capacity of caps)
    creadas.push(await prisma.table.create({ data: { venueId, number: `M${++n}`, capacity, qrCode: `qr-${RUN}-${n}`, ...extra } }))
  return creadas
}
const producto = (type: 'APPOINTMENTS_SERVICE' | 'EVENT' | 'CLASS' | 'SERVICE' | 'FOOD_AND_BEV') =>
  prisma.product.create({
    data: { venueId, categoryId, name: type, sku: `${type}-${RUN}-${++n}`, price: 100, type, duration: 60, eventCapacity: 20 },
  })
const ajustes = (data: object) => prisma.reservationSettings.update({ where: { venueId }, data })
const cuantas = () => prisma.reservation.count({ where: { venueId, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } } })

/** «Cambiar horario» como lo hace la página: pide horas, aparta y mueve con su apartado. */
const cambiar = (r: { body: any }) => {
  const base = `/reservations/${r.body.cancelSecret}/reschedule`
  return {
    horas: async (): Promise<string[]> => {
      const d = await publica('get', `${base}/availability?date=${dia}`)
      expect(d.status).toBe(200)
      return d.body.slots.map((s: any) => s.startsAt)
    },
    apartar: (hora: string) => publica('post', `${base}/hold`).send({ startsAt: hora }),
    mover: (hora: string, holdId?: string) => publica('post', base).send({ startsAt: hora, holdId }),
  }
}
const fila = (r: { body: any }) => prisma.reservation.findFirstOrThrow({ where: { venueId, confirmationCode: r.body.confirmationCode } })
const ponerMesa = async (r: { body: any }, tableId: string) =>
  prisma.reservation.update({ where: { id: (await fila(r)).id }, data: { tableId } })
/** `integration-setup` cambia la bitácora por un doble: se revisa lo que se le mandó. */
const bitacoraDelCambio = (entityId: string) =>
  (logAction as jest.Mock).mock.calls.map(c => c[0]).find(r => r.entityId === entityId && r.action === 'RESERVATION_RESCHEDULED')?.data

const abierto = (open: string, close: string) =>
  Object.fromEntries(
    ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(k => [
      k,
      { enabled: true, ranges: [{ open, close }] },
    ]),
  ) as any
const semana = abierto('09:00', '23:00')

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })).id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: orgId, timezone: 'UTC', status: 'ACTIVE', seatCapExempt: true, type: 'RESTAURANT' },
    })
  ).id
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })).id
  await prisma.reservationSettings.create({
    // Cada grupo se queda una hora en su mesa: así la cuenta se lee sola. Lo que pasa en automático tiene sus propias pruebas.
    data: { venueId, publicBookingEnabled: true, minNoticeMin: 0, maxAdvanceDays: 60, operatingHours: semana, tableDurationMin: 60 },
  })
})
afterEach(async () => {
  if (!venueId) return
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.venue.update({ where: { id: venueId }, data: { type: 'RESTAURANT' } })
  await ajustes({
    pacingMaxPerSlot: null,
    capacityMode: 'pacing',
    showStaffPicker: false,
    tableDurationMin: 60,
    operatingHours: semana,
    publicBookingEnabled: true,
    maxAdvanceDays: 60,
  })
})
afterAll(async () => {
  if (venueId) {
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  await prisma.staff.deleteMany({ where: { email: `r${RUN}@test.mx` } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('la CLIENTA reserva mesa en la página', () => {
  it('con mesas de 2, 4 y 6, de seis grupos de 4 entran dos; la hora deja de salir para 4 y sigue para 2', async () => {
    await mesas([2, 4, 6])
    expect((await ficha()).tableBooking).toEqual({ maxPartySize: 6 })
    expect(await horas(4)).toContain(iso(20))
    const r = []
    for (let i = 0; i < 6; i++) r.push(await reservar(4))
    expect(r.map(x => x.status)).toEqual([201, 201, 409, 409, 409, 409])
    expect(motivo(r[2])).toEqual(NO_CABE)
    expect(await horas(4)).not.toContain(iso(20))
    expect(await horas(4)).toContain(iso(21))
    expect(await horas(2)).toContain(iso(20))
    expect(await horas()).toContain(iso(20)) // sin personas, pregunta para 1
    expect(await cuantas()).toBe(2)
  })

  it('un grupo más grande que toda mesa no cabe', async () => {
    await mesas([2, 4, 6])
    expect(await horas(40)).toEqual([])
    expect(motivo(await reservar(40))).toEqual(NO_CABE)
  })

  it('sin mesas ni «Máximo por horario» no recibe reservas de mesa; el panel sí ofrece horas', async () => {
    expect((await ficha()).tableBooking).toBeNull()
    expect(await horas(4)).toEqual([])
    expect(motivo(await reservar(4))).toEqual(NO_RECIBE)
    expect(await cuantas()).toBe(0)
    expect((await delPanel({ partySize: '4' })).map(s => s.startsAt)).toContain(iso(20))
    expect((await recepcion(4)).status).toBe(201)
  })

  it.each([
    ['inactivas', [4, 4], { active: false }],
    ['fichas de barra', [4, 4], { isTabSlot: true }],
    ['que no dicen para cuántas personas son', [0, 0], {}],
  ])('las mesas %s no cuentan: como sin mesas', async (_nombre, caps, extra) => {
    await mesas(caps, extra)
    expect((await ficha()).tableBooking).toBeNull()
    expect(await horas(2)).toEqual([])
    expect(motivo(await reservar(2))).toEqual(NO_RECIBE)
  })

  it('sin mesas y con máximo 2: entran dos y la ficha no pone tope de personas', async () => {
    await ajustes({ pacingMaxPerSlot: 2 })
    expect((await ficha()).tableBooking).toEqual({ maxPartySize: null })
    const r = []
    for (let i = 0; i < 3; i++) r.push(await reservar(10))
    expect(r.map(x => x.status)).toEqual([201, 201, 409])
    expect(motivo(r[2])).toEqual(NO_CABE)
    expect(await horas(10)).not.toContain(iso(20))
    expect(await horas(10)).toContain(iso(21))
  })

  it('con mesas de sobra, «Máximo por horario» también se respeta al guardar', async () => {
    await mesas([4, 4, 4])
    await ajustes({ pacingMaxPerSlot: 1 })
    expect((await reservar(2, h(20, 30))).status).toBe(201)
    expect(await horas(2)).not.toContain(iso(20))
    expect(motivo(await reservar(2))).toEqual(NO_CABE)
    expect((await reservar(2, h(19, 30))).status).toBe(201)
  })

  it.each([
    ['«Personal disponible»', () => ajustes({ capacityMode: 'per_staff' })],
    ['«Permitir que el cliente elija profesionista»', () => ajustes({ showStaffPicker: true })],
    ['una clase activa', () => producto('CLASS')],
    ['un servicio activo', () => producto('APPOINTMENTS_SERVICE')],
  ])('con %s no recibe reservas de mesa en línea', async (_nombre, prender) => {
    await mesas([4])
    await prender()
    expect((await ficha()).tableBooking).toBeNull()
    expect(await horas(2)).toEqual([])
    expect(motivo(await reservar(2))).toEqual(NO_RECIBE)
    expect(await cuantas()).toBe(0)
  })

  it('dos a la vez por la última mesa: una entra', async () => {
    await mesas([4])
    const r = await Promise.all([reservar(4), reservar(4)])
    expect(r.map(x => x.status).sort()).toEqual([201, 409])
    expect(motivo(r.find(x => x.status === 409)!)).toEqual(NO_CABE)
    expect(await cuantas()).toBe(1)
  })

  it('una que cruza la medianoche ocupa la mesa del día siguiente', async () => {
    await mesas([4])
    await ajustes({ tableDurationMin: 120, operatingHours: abierto('00:00', '23:59') })
    expect((await reservar(4, h(22, 30))).status).toBe(201)
    expect(motivo(await reservar(4, h(0, 0, 1)))).toEqual(NO_CABE)
    expect((await reservar(4, h(0, 30, 1))).status).toBe(201)
  })

  it('las mesas que ya puso RECEPCIÓN cuentan', async () => {
    const [a, b] = await mesas([4, 4])
    await recepcion(4, h(20), { tableId: a.id })
    expect((await reservar(4)).status).toBe(201)
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    // La que entró en línea no trae mesa: si RECEPCIÓN le pone la otra, siguen siendo dos
    await prisma.reservation.updateMany({ where: { venueId, tableId: null }, data: { tableId: b.id } })
    expect(motivo(await reservar(2))).toEqual(NO_CABE)
  })

  it('LA LLAVE (hz:0f02ba7c:D5): última mesa, sin pago en línea, el mismo número dos veces → la MISMA reserva', async () => {
    await mesas([4])
    const pedido = {
      holdIdSinConfirmar: `c${Date.now().toString(36)}${String(++n).padStart(16, '0')}`,
      guestName: 'Ana',
      guestPhone: '5500000000',
    }
    const primera = await reservar(4, h(20), pedido)
    const segunda = await reservar(4, h(20), pedido)
    expect([primera.status, segunda.status]).toEqual([201, 201])
    expect(segunda.body).toEqual(primera.body)
    expect(await cuantas()).toBe(1)
    // Y otra persona, con su propio número, ya no
    expect(motivo(await reservar(4, h(20), { ...pedido, holdIdSinConfirmar: `${pedido.holdIdSinConfirmar.slice(0, -1)}x` }))).toEqual(
      NO_CABE,
    )
  })

  it('LA LLAVE: los dos envíos a la vez → la MISMA reserva', async () => {
    await mesas([4])
    const pedido = {
      holdIdSinConfirmar: `c${Date.now().toString(36)}${String(++n).padStart(16, '0')}`,
      guestName: 'Ana',
      guestPhone: '5500000000',
    }
    const [a, b] = await Promise.all([reservar(4, h(20), pedido), reservar(4, h(20), pedido)])
    expect([a.status, b.status]).toEqual([201, 201])
    expect(b.body.confirmationCode).toBe(a.body.confirmationCode)
    expect(await cuantas()).toBe(1)
  })
})

const RELOJES = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate'] as const
const TIEMPOS = ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] as const
const son = (hora: number, min = 0, masDias = 0) => jest.useFakeTimers({ now: h(hora, min, masDias), doNotFake: [...RELOJES, ...TIEMPOS] })
afterEach(() => jest.useRealTimers())

/** El DUEÑO no ha dicho cuánto se queda cada mesa: el SERVIDOR lo calcula según cuántas personas son. */
describe('cuánto se queda cada grupo en su mesa', () => {
  beforeEach(() => ajustes({ tableDurationMin: null }))
  const dura = async (r: { body: any }) => {
    const { duration, startsAt, endsAt, blockedEndsAt } = await fila(r)
    expect([endsAt, blockedEndsAt]).toEqual([new Date(startsAt.getTime() + duration * 60_000), endsAt])
    return duration
  }

  it('lo dice el SERVIDOR según el grupo, no la página: 2 h hasta 4 personas, 2 h y media hasta 6 y 3 h de 7 en adelante', async () => {
    await mesas([4, 6, 8])
    expect(await dura(await reservar(4))).toBe(120)
    expect(await dura(await reservar(6, h(20), {}, 15))).toBe(150)
    expect(await dura(await reservar(7, h(20), {}, 240))).toBe(180)
    const { slots } = (await publica('get', `/availability?date=${dia}&duration=60&type=appointment&partySize=6`)).body
    expect(slots.find((s: any) => s.startsAt === iso(9))).toMatchObject({ endsAt: iso(11, 30) })
  })

  it('a la hora siguiente la mesa sigue ocupada', async () => {
    await mesas([4])
    await reservar(4, h(14))
    const salen = await horas(4)
    expect([iso(12), iso(12, 15), iso(15), iso(15, 45), iso(16)].map(x => salen.includes(x))).toEqual([true, false, false, false, true])
    expect(motivo(await reservar(4, h(15)))).toEqual(NO_CABE)
  })

  it('la que RECEPCIÓN apuntó por teléfono de 60 minutos también se queda lo que suele quedarse un grupo así', async () => {
    await mesas([4])
    await recepcion(4, h(14))
    expect(motivo(await reservar(4, h(15)))).toEqual(NO_CABE)
    expect((await reservar(4, h(16))).status).toBe(201)
  })

  it('la última llegada es una hora antes de cerrar, aunque la mesa dure más; con menos de una hora, lo que dure', async () => {
    await mesas([4, 8]) // cierra a las 23:00
    const salen = await horas(8)
    expect([iso(22), iso(22, 15)].map(x => salen.includes(x))).toEqual([true, false])
    expect((await reservar(8, h(22))).status).toBe(201)
    await ajustes({ tableDurationMin: 45 })
    expect((await horas(4)).at(-1)).toBe(iso(22, 15))
    expect(await dura(await reservar(4, h(22, 15)))).toBe(45)
  })

  it('ni la que ya pasó mientras ella llenaba sus datos (r6 #4)', async () => {
    await mesas([4])
    son(18, 0)
    expect((await horas(4))[0]).toBe(iso(18))
    son(18, 1)
    expect((await horas(4))[0]).toBe(iso(18, 15))
    expect(motivo(await reservar(4, h(18)))).toEqual(NO_CABE)
    expect((await reservar(4, h(18, 15))).status).toBe(201)
  })

  // hz:dfe25992:D33 + D22: la noche es del día en que ABRE; cada hora se guarda en su fecha verdadera.
  it('un bar que cierra a las 2:00: la 1:00 a. m. es la última llegada, y la lista contesta lo mismo que el guardado', async () => {
    await mesas([4])
    await ajustes({ operatingHours: abierto('18:00', '02:00'), tableDurationMin: null })
    const manana = h(0, 0, 1).toISOString().slice(0, 10)
    const de = async (fecha: string, noche: string) =>
      (await publica('get', `/availability?date=${fecha}&duration=60&type=appointment&partySize=4${noche}`)).body.slots
        .filter((s: any) => s.available)
        .map((s: any) => s.startsAt)
    const madrugada = (xs: string[]) => xs.filter(x => x >= h(0, 0, 1).toISOString() && x < h(3, 0, 1).toISOString())
    const noche = madrugada(await de(dia, '&serviceDay=true'))
    expect(noche.at(-1)).toBe(h(1, 0, 1).toISOString())
    expect(madrugada(await de(manana, ''))).toEqual(noche)
    expect((await delPanel({ date: manana })).map(s => s.startsAt).filter(x => madrugada([x]).length)).toEqual(noche)
    for (const min of [0, 30, 60, 75, 90, 119]) {
      const r = await reservar(4, h(0, min, 1))
      expect([min, r.status]).toEqual([min, noche.includes(h(0, min, 1).toISOString()) || min < 60 ? 201 : 409])
      await prisma.reservation.deleteMany({ where: { venueId } })
    }
  })

  it('… y a la 1:00 se topa con las mesas, con «Máximo por horario» y con quien llegó a las 23:30', async () => {
    await mesas([4])
    await ajustes({ operatingHours: abierto('18:00', '02:00'), tableDurationMin: null })
    const una = h(1, 0, 1)
    const laDa = async () =>
      (await publica('get', `/availability?date=${dia}&duration=60&type=appointment&partySize=4&serviceDay=true`)).body.slots.some(
        (s: any) => s.available && s.startsAt === una.toISOString(),
      )
    const [a, b] = await Promise.all([reservar(4, una), reservar(4, una)])
    expect([a.status, b.status].sort()).toEqual([201, 409])
    expect(await laDa()).toBe(false)
    await prisma.reservation.deleteMany({ where: { venueId } })

    expect((await reservar(4, h(23, 30))).status).toBe(201) // dos horas: hasta la 1:30
    expect(await laDa()).toBe(false)
    expect(motivo(await reservar(4, una))).toEqual(NO_CABE)
    await prisma.reservation.deleteMany({ where: { venueId } })

    await mesas([4, 4])
    await ajustes({ pacingMaxPerSlot: 1 })
    const primera = await reservar(4, una)
    expect(primera.status).toBe(201)
    expect(await laDa()).toBe(false)
    expect(motivo(await reservar(4, una))).toEqual(NO_CABE)

    // «Cambiar horario» a esa misma noche, desde las 20:00.
    await ajustes({ pacingMaxPerSlot: null })
    const otra = await reservar(4)
    const cambio = cambiar(otra)
    const apartado = await cambio.apartar(una.toISOString())
    expect((await cambio.mover(una.toISOString(), apartado.body.holdId)).status).toBe(200)
    expect((await fila(otra)).startsAt).toEqual(una)
  })

  it('una hora en que el restaurante no recibe tampoco se guarda', async () => {
    await mesas([4])
    for (const hora of [h(4), h(8, 45), h(22, 15), h(20, 7)]) expect(motivo(await reservar(4, hora))).toEqual(NO_CABE)
    const cerrado = Object.fromEntries(Object.keys(semana).map(k => [k, { enabled: false, ranges: [] }]))
    await ajustes({ operatingHours: cerrado })
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    expect(await cuantas()).toBe(0)
    // RECEPCIÓN sí puede: ella sabe por qué
    expect((await recepcion(4, h(4))).status).toBe(201)
  })

  it('«Cambiar horario» también llega hasta una hora antes de cerrar, y cuenta igual', async () => {
    await mesas([4])
    const suya = await reservar(4, h(12))
    await recepcion(4, h(17))
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([iso(15), iso(15, 15), iso(18), iso(19), iso(22), iso(22, 15)].map(x => salen.includes(x))).toEqual([
      true,
      false,
      false,
      true,
      true,
      false,
    ])
    expect(motivo(await liga.apartar(iso(18)))).toEqual(NO_CABE)
    expect((await liga.apartar(iso(22, 15))).status).toBe(409)
    const ap = await liga.apartar(iso(22))
    expect((await liga.mover(iso(22), ap.body.holdId)).status).toBe(200)
    expect(await dura(suya)).toBe(120)
  })

  it('una reserva vieja de 30 minutos también llega a más tardar una hora antes de cerrar (r3 #2)', async () => {
    await mesas([4])
    const suya = await recepcion(4, h(12), { endsAt: h(12, 30), duration: 30 })
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } }) })
    expect((await liga.horas()).at(-1)).toBe(iso(22))
    expect((await liga.apartar(iso(22, 15))).status).toBe(409)
    expect((await liga.apartar(iso(22))).status).toBe(201)
  })

  it('el DUEÑO adelanta el cierre mientras ella tiene su hora apartada: al confirmar ya no se recibe a nadie (r3 #3)', async () => {
    await mesas([4])
    const suya = await reservar(4, h(12))
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(22))
    await ajustes({ operatingHours: abierto('09:00', '22:00') })
    expect(motivo(await liga.mover(iso(22), ap.body.holdId))).toEqual(NO_CABE)
    expect((await fila(suya)).startsAt).toEqual(h(12))
  })

  it('RECEPCIÓN apunta lo que quiere, y la mesa de esa llamada tampoco le sale libre a la hora siguiente: ahí siguen (r3 #1)', async () => {
    const [a] = await mesas([4])
    const suya = await recepcion(4, h(14), { tableId: a.id })
    expect(suya.body.duration).toBe(60)
    expect(await horas(4)).not.toContain(iso(15))
    expect(await mesasLibres(iso(15), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(15))).toEqual([]) // el POS, que pregunta sin personas, sí ve la hora
    expect(await mesasLibres(iso(16), { partySize: '4' })).toEqual([a.id])
    expect((await recepcion(4, h(15), { tableId: a.id })).status).toBe(201) // y si la quiere sentar de todos modos, puede
    expect((await delPanel({ partySize: '4' })).at(-1)?.startsAt).toBe(iso(22))
  })

  it('dos llamadas seguidas en la misma mesa: a la hora siguiente a RECEPCIÓN le sale la mesa que la página vende (r4 A)', async () => {
    const [a] = await mesas([4, 4])
    await recepcion(4, h(18), { tableId: a.id })
    await recepcion(4, h(19), { tableId: a.id })
    expect(await horas(4)).toContain(iso(20))
    expect(await mesasLibres(iso(20), { partySize: '4' })).toEqual([a.id])
    expect((await recepcion(4, h(20), { tableId: a.id })).status).toBe(201)
  })

  it('toda hora que da la página le sale también a RECEPCIÓN, aunque no haya mesa que ponerle: se guarda sin mesa (r5 #4 y #7)', async () => {
    const [a] = await mesas([4, 4])
    await ajustes({ tableDurationMin: null })
    await recepcion(4, h(18), { tableId: a.id })
    await recepcion(4, h(19), { tableId: a.id, endsAt: h(21), duration: 120 })
    // A las 19:00 siguen ahí los de antes, así que los de las 19:00 van a la otra. A las 20:15 `a` ya se desocupó, pero sigue apuntada a ellos
    expect(await horas(4)).toContain(iso(20, 15))
    expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([])
    const salen = (await delPanel({ partySize: '4' })).map(s => s.startsAt)
    expect((await horas(4)).filter(hora => !salen.includes(hora))).toEqual([])
    expect(salen).not.toContain(iso(19, 30)) // con las dos ocupadas sigue sin salir
  })

  it.each([
    [null, 2, '120'],
    [null, 8, '180'],
    [null, 4, '30'],
    [30, 4, '120'],
    [120, 6, '60'],
  ])('… hasta la última llegada: con %s minutos en Ajustes, para %i y apuntando %s (r6 #2)', async (minutos, personas, duration) => {
    await mesas([8])
    await ajustes({ tableDurationMin: minutos })
    const [pagina, panel] = [await horas(personas), await delPanel({ partySize: String(personas), duration })]
    expect(pagina.at(-1)).toBe(minutos === 30 ? iso(22, 30) : iso(22))
    expect(pagina.filter(hora => !panel.some(s => s.startsAt === hora && s.mesas.length > 0))).toEqual([])
  })

  it('… pero si el DUEÑO no prendió su página de reservas, su calendario dice lo que ella apuntó, como hoy', async () => {
    const [a] = await mesas([4])
    await ajustes({ publicBookingEnabled: false })
    await recepcion(4, h(14), { tableId: a.id })
    expect(await mesasLibres(iso(14, 45), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(15), { partySize: '4' })).toEqual([a.id])
    expect((await delPanel({ partySize: '4', duration: '120' })).at(-1)?.startsAt).toBe(iso(21))
  })
})

it('el último día que se puede reservar sólo salen las horas que de verdad se guardan (r3 #11)', async () => {
  await mesas([4, 4])
  await ajustes({ maxAdvanceDays: 7 })
  son(14, 0, -7)
  const salen = await horas(4)
  expect(salen.at(-1)).toBe(iso(14))
  expect((await reservar(4, h(14))).status).toBe(201)
  expect((await reservar(4, h(14, 15))).status).toBe(422)
  expect((await delPanel({ partySize: '4' })).at(-1)?.startsAt).toBe(iso(22)) // RECEPCIÓN apunta cuando el negocio lo decide
})

/** Con el reloj a media tarde: lo que la CLIENTA no puede ver desde su casa. */
it('RECEPCIÓN cambia de hora a un grupo de 6 y el panel no manda cuántos son: se cuentan los suyos, no uno (r17, qué sobra)', async () => {
  await ajustes({ tableDurationMin: null })
  const [a] = await mesas([6])
  const suya = (await recepcion(6, h(14), { tableId: a.id })).body
  await recepcion(6, h(20, 15), { tableId: a.id, duration: 150, endsAt: h(22, 45) })
  const deMesa = { reservationId: suya.id }
  expect(await mesasLibres(iso(17, 30), deMesa)).toEqual([a.id])
  expect((await mesasLibres(iso(18), { ...deMesa, partySize: '6' })) ?? []).toEqual([])
  expect((await mesasLibres(iso(18), deMesa)) ?? []).toEqual([]) // seis se quedan 2 h 30: chocan con las 20:15
})

describe('quién está sentado ahora', () => {
  beforeEach(() => ajustes({ tableDurationMin: null }))

  /** El MESERO abre una cuenta en la mesa. */
  const sentar = async (tableId: string, desde: Date, covers: number | null = 4, reservationId?: string) => {
    const dinero = { subtotal: 0, taxAmount: 0, total: 0 }
    const { id } = await prisma.order.create({
      data: { venueId, orderNumber: `ORD-${RUN}-${++n}`, tableId, covers, createdAt: desde, reservationId, ...dinero },
    })
    await prisma.table.update({ where: { id: tableId }, data: { status: 'OCCUPIED', currentOrderId: id } })
    return id
  }
  /** Otra cuenta de la misma mesa, sin moverle nada al plano. */
  const otraCuenta = async (tableId: string, desde: Date, covers: number | null, extra: object = {}) => {
    const dinero = { subtotal: 0, taxAmount: 0, total: 0 }
    const datos = { venueId, orderNumber: `ORD-${RUN}-${++n}`, tableId, covers, createdAt: desde, ...dinero, ...extra }
    return (await prisma.order.create({ data: datos })).id
  }
  /** El MESERO separa productos en otra cuenta: hereda la mesa y las personas, no la reserva ni la hora en que llegaron. */
  const separar = async (sourceOrderId: string, desde: Date, tableId?: string) => {
    const de = await prisma.order.findUniqueOrThrow({ where: { id: sourceOrderId } })
    const newOrderId = await otraCuenta(tableId ?? de.tableId!, desde, de.covers)
    await prisma.separacionDeCuenta.create({
      data: { venueId, sourceOrderId, newOrderId, movidos: [], respuesta: {}, huellaOrigen: 'x', huellaNueva: 'x', antes: {} },
    })
    return newOrderId
  }
  /** El MESERO toca «Dividir por puesto»: la original se queda con el puesto 1 y nace una cuenta de «1» por cada uno de los demás. */
  const dividirPorPuesto = async (orderId: string, desde: Date, puestos = 2) => {
    const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
    await prisma.orderItem.createMany({ data: Array.from({ length: puestos }, (_, i) => ({ orderId, seat: i + 1, ...precio })) })
    const { created } = await splitOrderBySeat(venueId, orderId)
    await prisma.order.updateMany({ where: { id: { in: created.map(c => c.id) } }, data: { createdAt: desde } })
    return created.map(c => c.id)
  }
  const pagar = (id: string) => prisma.order.update({ where: { id }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
  /** «Llegó» abre la cuenta y no marca la mesa en el plano. */
  const llego = async (tableId: string, desde: Date, reservationId: string) => {
    await prisma.reservation.update({ where: { id: reservationId }, data: { status: 'CHECKED_IN', checkedInAt: desde } })
    return otraCuenta(tableId, desde, null, { reservationId })
  }

  it('la gente que se sentó sin reservar ocupa su mesa: no se ofrece ni se guarda hasta que suele desocuparse', async () => {
    const [a] = await mesas([4])
    son(19, 30)
    await sentar(a.id, h(19))
    const salen = await horas(4)
    expect([iso(20, 45), iso(21)].map(x => salen.includes(x))).toEqual([false, true])
    expect(motivo(await reservar(4, h(20, 45)))).toEqual(NO_CABE)
    expect((await reservar(4, h(21))).status).toBe(201)
  })

  it('llegaron media hora tarde y todavía no tienen mesa: las dos horas cuentan desde que llegaron', async () => {
    await mesas([4])
    const { id } = (await recepcion(4, h(18))).body
    await prisma.reservation.update({ where: { id }, data: { status: 'CHECKED_IN', checkedInAt: h(18, 30) } })
    son(19)
    const salen = await horas(4)
    expect([iso(20, 15), iso(20, 30)].map(x => salen.includes(x))).toEqual([false, true])
  })

  it('… y si ya les habían abierto su cuenta, cuentan desde que la abrieron aunque tocaran «Llegó» más tarde', async () => {
    const [a] = await mesas([4])
    const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
    await sentar(a.id, h(18))
    await prisma.reservation.update({ where: { id }, data: { status: 'CHECKED_IN', checkedInAt: h(18, 45) } })
    son(19)
    expect(await horas(4)).toContain(iso(20))
  })

  it('si la sobremesa se alarga, su mesa no se vende para la siguiente media hora', async () => {
    const [a] = await mesas([4])
    son(19, 30)
    await sentar(a.id, h(16))
    const salen = await horas(4)
    expect([iso(19, 45), iso(20)].map(x => salen.includes(x))).toEqual([false, true])
  })

  it('nadie tocó «Llegó» y el sistema la pasó a «No asistió»: el grupo puede estar comiendo, así que su mesa no se vuelve a ofrecer', async () => {
    await mesas([4])
    const suya = await fila(await reservar(4, h(19)))
    son(19, 20)
    await reservas.markNoShow(venueId, suya.id, 'SYSTEM')
    const salen = await horas(4)
    expect([iso(20, 45), iso(21)].map(x => salen.includes(x))).toEqual([false, true])
    expect(motivo(await reservar(4, h(20)))).toEqual(NO_CABE)
  })

  it('si fue RECEPCIÓN quien dijo que no llegaron, la mesa se ofrece otra vez', async () => {
    await mesas([4])
    const suya = await fila(await reservar(4, h(19)))
    son(19, 20)
    await reservas.markNoShow(venueId, suya.id, 'staff-de-recepcion')
    expect(await horas(4)).toContain(iso(19, 30))
    expect((await reservar(4, h(20))).status).toBe(201)
  })

  it('el grupo que sí llegó no ocupa dos mesas cuando le abren su cuenta', async () => {
    const [a] = await mesas([4, 4])
    await reservar(4, h(19))
    son(19, 30)
    await sentar(a.id, h(19, 5))
    expect(await horas(4)).toContain(iso(19, 45))
    expect((await reservar(4, h(19, 45))).status).toBe(201)
    expect(motivo(await reservar(4, h(20)))).toEqual(NO_CABE)
  })

  it('la mesa ya tiene reserva y siguen ahí los de antes: al empezar la hora no se vende otra vez (r4 B)', async () => {
    const [a] = await mesas([6, 4])
    await ponerMesa(await reservar(4, h(19, 30)), a.id)
    son(19, 0)
    await sentar(a.id, h(18, 45), 6)
    for (const minuto of [29, 30, 50]) {
      son(19, minuto)
      expect(await horas(4)).not.toContain(iso(20, 45))
    }
    expect(motivo(await reservar(4, h(20, 45)))).toEqual(NO_CABE)
  })

  it('la cuenta dice de qué reserva es: aunque ésa ya acabó, no se toma por la que sigue en esa mesa (r6 #1)', async () => {
    const [a, b] = await mesas([4, 4])
    await ajustes({ tableDurationMin: 30 })
    const antes = await reservar(2, h(18, 30))
    await ponerMesa(antes, b.id)
    await ponerMesa(await reservar(4, h(19, 15)), a.id)
    son(18, 50)
    await sentar(a.id, h(18, 50), 2, (await fila(antes)).id) // los movieron de `b` a `a`
    for (const [hora, minuto] of [
      [18, 59],
      [19, 1],
    ]) {
      son(hora, minuto)
      expect(await horas(4)).not.toContain(iso(19, 15))
      expect(await mesasLibres(iso(19, 15), { partySize: '4' })).toBeNull()
    }
    expect(motivo(await reservar(4, h(19, 15)))).toEqual(NO_CABE)
  })

  it('… y cuántos son: 6 en una mesa de 4 siguen ocupando dos aunque se acabe su rato (r7 #1)', async () => {
    const [a, b] = await mesas([4, 6, 2])
    await ajustes({ tableDurationMin: null }) // 6 personas se quedan dos horas y media: su reserva acaba a las 20:30
    const suya = await fila(await reservar(6, h(18)))
    await ponerMesa(await reservar(6, h(20, 30)), b.id)
    son(18, 30)
    await sentar(a.id, h(18, 5), null, suya.id) // «Llegó» abre la cuenta sin decir cuántos son
    for (const minuto of [29, 31]) {
      son(20, minuto)
      expect([minuto, await horas(2)]).toEqual([minuto, expect.not.arrayContaining([iso(20, 45)])])
      expect(await mesasLibres(iso(20, 45), { partySize: '2' })).toBeNull()
    }
    expect(motivo(await reservar(2, h(20, 45)))).toEqual(NO_CABE)
  })

  it('… y si llegaron menos y el MESERO lo corrigió, son los que dijo él: la otra mesa se ofrece', async () => {
    const [a, b] = await mesas([4, 6, 2])
    await ajustes({ tableDurationMin: null })
    const suya = await fila(await reservar(6, h(18)))
    await ponerMesa(await reservar(6, h(20, 30)), b.id)
    son(20, 31)
    await sentar(a.id, h(18, 5), 4, suya.id)
    expect(await horas(2)).toContain(iso(20, 45))
  })

  it('… también mientras dura su reserva: el MESERO corrige a 4 y la mesa de 2 no se guarda para ellos (r8 #2)', async () => {
    const [a, b] = await mesas([4, 6, 2])
    await ajustes({ tableDurationMin: null })
    const suya = await fila(await reservar(6, h(18)))
    await ponerMesa(await reservar(6, h(20, 30)), b.id)
    son(19, 0)
    await sentar(a.id, h(18, 5), 4, suya.id)
    expect(await horas(2)).toContain(iso(20))
    expect(await mesasLibres(iso(20), { partySize: '2' })).toHaveLength(1)
    expect((await reservar(2, h(20))).status).toBe(201)
  })

  it('«Llegó» abre la cuenta sin marcar la mesa en el plano: mientras no paguen, la mesa sigue siendo suya (r8 #1)', async () => {
    const [a] = await mesas([4])
    const menu = await producto('SERVICE') // en el POS, RECEPCIÓN apunta la mesa con un servicio con precio
    const { id } = (await recepcion(4, h(18), { tableId: a.id, productId: menu.id })).body
    const staff = await prisma.staff.create({ data: { email: `r${RUN}@test.mx`, firstName: 'Re', lastName: 'Cepción' } })
    son(18, 5)
    const next = jest.fn()
    const peticion = { params: { venueId, id }, authContext: { userId: staff.id }, body: {}, headers: {}, get: () => undefined }
    await panel.checkInReservation(peticion as any, { json: jest.fn() } as any, next)
    expect(next.mock.calls).toEqual([])
    const cuenta = await prisma.order.findFirstOrThrow({ where: { venueId, reservationId: id } })
    expect([cuenta.tableId, (await prisma.table.findUniqueOrThrow({ where: { id: a.id } })).status]).toEqual([a.id, 'AVAILABLE'])
    // Su rato acababa a las 20:00 y siguen en la sobremesa
    son(20, 1)
    expect(await horas(4)).not.toContain(iso(20, 15))
    expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toBeNull()
    expect(motivo(await reservar(4, h(20, 15)))).toEqual(NO_CABE)
    // Pagaron: la mesa se ofrece otra vez
    await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
    expect(await horas(4)).toContain(iso(20, 15))
  })

  it('… y si en esa mesa quedó sin cobrar la cuenta de otra reserva, manda la de hoy: a los que están ahí no se les busca otra mesa', async () => {
    const [a] = await mesas([4, 2])
    const ayer = (await recepcion(4, new Date(h(18).getTime() - 86_400_000), { tableId: a.id })).body
    const hoy = (await recepcion(4, h(18), { tableId: a.id })).body
    await sentar(a.id, new Date(h(18, 5).getTime() - 86_400_000), null, ayer.id)
    await sentar(a.id, h(18, 5), null, hoy.id)
    await prisma.table.update({ where: { id: a.id }, data: { status: 'AVAILABLE', currentOrderId: null } })
    son(19)
    expect(await horas(2)).toContain(iso(19, 15))
  })

  describe('una comida por mesa: da lo mismo en cuántas cuentas la partieron y cuál se paga primero (r9)', () => {
    it.each(['la original', 'la que separaron', 'ninguna'])('separan la cuenta de un grupo que llegó y pagan primero %s', async primero => {
      const [a, b] = await mesas([4, 4])
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      const original = await llego(a.id, h(18, 5), id)
      const separada = await separar(original, h(19, 15))
      if (primero !== 'ninguna') await pagar(primero === 'la original' ? original : separada)
      son(19, 20)
      expect(await mesasLibres(iso(19, 45), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
      expect((await reservar(4, h(19, 45))).status).toBe(201)
    })

    it('la abrieron sin internet a las 18:05 y llegó a las 19:00: están ahí desde las 18:05, y con «Sin comensales» son los que caben', async () => {
      const [a, b] = await mesas([4, 4])
      const id = await sentar(a.id, h(19), 0)
      await prisma.order.update({ where: { id }, data: { clientCreatedAt: h(18, 5) } })
      son(19, 15)
      expect(await mesasLibres(iso(20), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it('separan otra vez de la que ya habían separado, y sólo queda la última', async () => {
      const [a, b] = await mesas([4, 4])
      const original = await sentar(a.id, h(18, 5))
      const segunda = await separar(original, h(19))
      await separar(segunda, h(19, 30))
      await pagar(original)
      await pagar(segunda)
      son(19, 45)
      expect(await mesasLibres(iso(20), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it('la ronda que mandaron sin red llega con la cuenta ya cobrada: la cuenta aparte es la misma comida', async () => {
      const [a, b] = await mesas([4, 4])
      const cobrada = await sentar(a.id, h(18, 5))
      await pagar(cobrada)
      const aparte = await otraCuenta(a.id, h(19, 30), 2, { rondaTardiaDeId: cobrada, rondaTardiaAparato: 'tablet' })
      await prisma.table.update({ where: { id: a.id }, data: { status: 'OCCUPIED', currentOrderId: aparte } })
      son(19, 45)
      expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it('mueven una parte de la cuenta a la mesa de junto: los 4 siguen siendo 4, no 8', async () => {
      const [a, chica, c] = await mesas([4, 2, 4])
      const original = await sentar(a.id, h(18, 30))
      const parte = await separar(original, h(18, 45), chica.id)
      await prisma.table.update({ where: { id: chica.id }, data: { status: 'OCCUPIED', currentOrderId: parte } })
      son(19)
      expect(await mesasLibres(iso(19, 15), { partySize: '4' })).toEqual([c.id])
      // Sin saber que eran 4, a la mesa de 2 se le buscaba otra para los que no caben
    })

    it('se paga la cuenta de los de antes con el siguiente grupo ya en la mesa: manda la que sigue viva (r9 #2)', async () => {
      const [a, b] = await mesas([4, 4])
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      const deAntes = await sentar(a.id, h(16), 2)
      await llego(a.id, h(18, 5), id)
      await pagar(deAntes) // la mesa sigue ocupada y el plano sigue apuntando a la pagada
      son(18, 10)
      expect(await mesasLibres(iso(18, 30), { partySize: '4' })).toEqual([b.id])
      expect(await horas(4)).toContain(iso(18, 30))
      son(19)
      expect(await mesasLibres(iso(20), { partySize: '4' })).toEqual([b.id])
    })

    it('el MESERO divide por puesto: cada cuenta dice «1» y la mesa sigue siendo de los 4', async () => {
      const [a, b] = await mesas([4, 4])
      await dividirPorPuesto(await sentar(a.id, h(18, 5)), h(19))
      son(19, 15)
      expect(await mesasLibres(iso(19, 45), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it.each([
      ['de 6 a 4: su mesa se desocupa a las dos horas', 6, 4, true],
      ['de 4 a 4', 4, 4, true],
      ['de 4 a 6: a las dos horas y media', 4, 6, false],
      ['de 6 a 6', 6, 6, false],
    ])('el MESERO corrige cuántos son, %s, como si hubieran reservado ese número (r9 #3)', async (_, reservaron, son_, cabe) => {
      const [a] = await mesas([6, 4])
      await ajustes({ tableDurationMin: null, pacingMaxPerSlot: 1 })
      const { id } = (await recepcion(reservaron, h(18), { tableId: a.id })).body
      const cuenta = await llego(a.id, h(18, 5), id)
      await prisma.order.update({ where: { id: cuenta }, data: { covers: son_ } })
      son(19)
      expect((await horas(4)).includes(iso(20, 15))).toBe(cabe)
      expect((await reservar(4, h(20, 15))).status).toBe(cabe ? 201 : 409)
    })

    it('… y al pagar e irse no cambia lo que ya se ofrecía: eran 6, corrigió a 4, y la mesa sigue saliendo a las dos horas', async () => {
      const [a] = await mesas([6])
      await ajustes({ tableDurationMin: null })
      const { id } = (await recepcion(6, h(18), { tableId: a.id })).body
      const cuenta = await llego(a.id, h(18), id)
      await prisma.order.update({ where: { id: cuenta }, data: { covers: 4 } })
      son(19)
      const cenando = await horas(4)
      expect(cenando).toContain(iso(20, 15))
      await pagar(cuenta)
      expect(await horas(4)).toEqual(cenando)
    })

    it('la visita nueva que abrieron sin internet, junto a una cuenta que quedó debiendo: la mesa es de los que acaban de llegar', async () => {
      const [a, b] = await mesas([4, 4])
      await sentar(a.id, h(15)) // se fueron sin pagar, y el plano sigue apuntando a la suya (D51)
      await otraCuenta(a.id, h(19, 10), 4, { clientCreatedAt: h(19) })
      son(19, 15)
      expect(await mesasLibres(iso(20, 45), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(21), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it('abierta sin internet y dividida por puesto: las de los demás heredan la hora, y sigue mandando la que dice 6', async () => {
      const [a] = await mesas([6])
      await ajustes({ tableDurationMin: null }) // 6 personas se quedan dos horas y media; una, dos
      const cuenta = await sentar(a.id, h(18, 10), 6)
      await prisma.order.update({ where: { id: cuenta }, data: { clientCreatedAt: h(18) } })
      await dividirPorPuesto(cuenta, h(19), 6)
      son(19, 15)
      const salen = await horas(6)
      expect([iso(20, 15), iso(20, 30)].map(x => salen.includes(x))).toEqual([false, true])
    })

    it('a la cuenta de un grupo que llegó con reserva le juntan la ronda tardía de los de antes: siguen siendo ellos', async () => {
      const [a, b] = await mesas([4, 4])
      const deAntes = await sentar(a.id, h(16))
      await pagar(deAntes)
      const { id } = (await recepcion(4, h(19), { tableId: a.id })).body
      const suya = await llego(a.id, h(19, 5), id)
      await prisma.order.update({ where: { id: suya }, data: { rondaTardiaDeId: deAntes, rondaTardiaAparato: 'tablet' } })
      son(19, 15)
      expect(await mesasLibres(iso(20, 30), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(21, 15), { partySize: '4' })).toEqual([a.id, b.id])
    })

    it('llegaron antes de su hora y mueven una parte a la mesa de junto: las dos son suyas hasta que acaba su reserva (r10 #1)', async () => {
      const [a, chica] = await mesas([4, 2])
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      const parte = await separar(await llego(a.id, h(17, 40), id), h(18, 45), chica.id)
      await prisma.table.update({ where: { id: chica.id }, data: { status: 'OCCUPIED', currentOrderId: parte } })
      son(19)
      const salen = await horas(4)
      expect([iso(19, 45), iso(20)].map(x => salen.includes(x))).toEqual([false, true])
    })

    it('«Máximo por horario» acaba a la misma hora que su mesa, aunque tocaran «Llegó» después de abrirles la cuenta (r10 #2)', async () => {
      const [a] = await mesas([4])
      await ajustes({ tableDurationMin: null, pacingMaxPerSlot: 1 })
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      await sentar(a.id, h(18), 4, id)
      await prisma.reservation.update({ where: { id }, data: { status: 'CHECKED_IN', checkedInAt: h(18, 14) } })
      son(19)
      const salen = await horas(4)
      expect([iso(19, 45), iso(20)].map(x => salen.includes(x))).toEqual([false, true])
    })

    it.each(['la original', 'la del puesto'])(
      'un grupo que llegó divide por puesto y pagan primero %s: su mesa se desocupa a la misma hora, y para el máximo también (r10 #3, r11 #1)',
      async primero => {
        const [a, b] = await mesas([4, 4])
        const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
        const original = await llego(a.id, h(18, 5), id)
        const [puesto] = await dividirPorPuesto(original, h(19, 15))
        await pagar(primero === 'la original' ? original : puesto)
        son(19, 16)
        expect(await mesasLibres(iso(19, 45), { partySize: '4' })).toEqual([b.id])
        expect(await mesasLibres(iso(20, 15), { partySize: '4' })).toEqual([a.id, b.id])
        await ajustes({ pacingMaxPerSlot: 1 })
        const salen = await horas(4)
        expect([iso(20), iso(20, 15)].map(x => salen.includes(x))).toEqual([false, true])
        expect((await reservar(4, h(20, 15))).status).toBe(201)
      },
    )

    it('ya se fueron y en su mesa se sentó gente sin reservar: no se les busca otra, y el máximo los suelta a su hora', async () => {
      const [a, b] = await mesas([4, 4])
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      await pagar(await llego(a.id, h(18, 5), id))
      await sentar(a.id, h(19, 15), 2)
      son(19, 20)
      expect(await mesasLibres(iso(19, 45), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(21), { partySize: '4' })).toEqual([b.id])
      expect(await mesasLibres(iso(21, 15), { partySize: '4' })).toEqual([a.id, b.id])
      await ajustes({ pacingMaxPerSlot: 1 })
      const salen = await horas(4)
      expect([iso(20), iso(20, 15)].map(x => salen.includes(x))).toEqual([false, true])
    })

    it.each([
      ['sin otra mesa libre', [6, 4], false],
      ['con otra de 6 libre: ésa se sigue dando', [6, 4, 6], true],
    ])(
      'el MESERO pasa a la mesa de 6 la cuenta de un puesto de otra: los 6, con su cuenta abierta, siguen ahí · %s (r12 #1)',
      async (_, salon, hayOtra) => {
        const [a, b] = await mesas(salon)
        const seis = (await recepcion(6, h(18), { tableId: a.id, duration: 240, endsAt: h(22) })).body
        const cuatro = (await recepcion(4, h(18, 15), { tableId: b.id })).body
        await llego(a.id, h(18), seis.id)
        const [puesto] = await dividirPorPuesto(await llego(b.id, h(18, 15), cuatro.id), h(18, 25))
        son(18, 30)
        const loQueSale = async () => [
          await horas(6),
          await horas(4),
          await delPanel({ partySize: '6' }),
          await delPanel({ partySize: '4' }),
        ]
        const antes = await loQueSale()
        expect((antes[0] as string[]).includes(iso(20, 15))).toBe(hayOtra)
        await moveOrderToTable(venueId, puesto, a.id)
        expect(await loQueSale()).toEqual(antes)
        expect((await reservar(6, h(20, 15))).status).toBe(hayOtra ? 201 : 409)
      },
    )

    it('… y cuentan desde que les abrieron su cuenta, aunque tocaran «Llegó» más tarde', async () => {
      const [a, b] = await mesas([6, 4])
      const seis = (await recepcion(6, h(18), { tableId: a.id })).body
      const cuatro = (await recepcion(4, h(18), { tableId: b.id })).body
      await llego(a.id, h(18), seis.id)
      const [puesto] = await dividirPorPuesto(await llego(b.id, h(18, 1), cuatro.id), h(18, 5))
      await moveOrderToTable(venueId, puesto, a.id)
      son(18, 30)
      const antes = [await horas(6), await delPanel({ partySize: '6' })]
      await prisma.reservation.update({ where: { id: seis.id }, data: { checkedInAt: h(18, 28) } })
      expect([await horas(6), await delPanel({ partySize: '6' })]).toEqual(antes)
      // … también para «Máximo por horario», aunque ya pasara su rato y no se hayan ido
      await ajustes({ pacingMaxPerSlot: 1 })
      for (const minuto of [30, 59]) {
        son(minuto === 30 ? 18 : 20, minuto)
        const salen: string[][] = []
        for (const checkedInAt of [h(18), h(18, 28)]) {
          await prisma.reservation.update({ where: { id: seis.id }, data: { checkedInAt } })
          salen.push(await horas(2))
        }
        expect(salen[1]).toEqual(salen[0])
      }
    })

    it('son 6 en una mesa de 4 y otra de 2, y les pasan la cuenta de un puesto de otra mesa: siguen ocupando la de 2 (r13 #1)', async () => {
      const [a, b, c] = await mesas([4, 4, 2])
      const seis = (await recepcion(4, h(18), { duration: 240, endsAt: h(22) })).body
      await prisma.order.update({ where: { id: await llego(a.id, h(18), seis.id) }, data: { covers: 6 } })
      const cuatro = (await recepcion(4, h(18, 15), { tableId: b.id, duration: 165, endsAt: h(21) })).body
      const [puesto] = await dividirPorPuesto(await llego(b.id, h(18, 15), cuatro.id), h(18, 25))
      son(18, 30)
      const loQueSale = async () => [await horas(2), await delPanel({ partySize: '2' })]
      const antes = await loQueSale()
      expect(antes[0]).not.toContain(iso(19, 45))
      await moveOrderToTable(venueId, puesto, a.id)
      expect(await loQueSale()).toEqual(antes)
      expect((await mesasLibres(iso(19, 45), { partySize: '2' })) ?? []).not.toContain(c.id)
      expect((await reservar(2, h(19, 45))).status).toBe(409)
    })

    it('pasan la cuenta completa de una mesa a la de otro grupo: los dos siguen contando, y los que ahí no caben ocupan otra (r13 #1)', async () => {
      const [a, b] = await mesas([6, 4])
      const seis = (await recepcion(6, h(18), { tableId: a.id })).body
      const cuatro = (await recepcion(4, h(18), { tableId: b.id })).body
      await llego(a.id, h(18), seis.id)
      const suya = await llego(b.id, h(18), cuatro.id)
      son(18, 30)
      const antes = [await horas(4), await delPanel({ partySize: '4' })]
      await moveOrderToTable(venueId, suya, a.id)
      const [salen, panel_] = [await horas(4), await delPanel({ partySize: '4' })]
      expect(salen.filter(x => !(antes[0] as string[]).includes(x))).toEqual([])
      expect(panel_.filter(s => s.startsAt < iso(20)).flatMap(s => s.mesas)).toEqual([])
    })

    it('el plano sigue apuntando a una cuenta ya pagada y en la mesa hay otro grupo: los que ya se fueron no llenan el máximo (r13 #2)', async () => {
      const [a, b] = await mesas([4, 4])
      await ajustes({ pacingMaxPerSlot: 2 })
      const primero = (await recepcion(4, h(16), { tableId: a.id, duration: 120, endsAt: h(18) })).body
      const segundo = (await recepcion(4, h(18), { tableId: a.id, duration: 120, endsAt: h(20) })).body
      const suya = await sentar(a.id, h(16), 4, primero.id)
      await prisma.reservation.update({ where: { id: primero.id }, data: { status: 'CHECKED_IN', checkedInAt: h(16) } })
      const viva = await llego(a.id, h(18), segundo.id)
      await pagar(suya)
      for (const [hora, minuto] of [
        [18, 30],
        [19, 0],
        [19, 30],
      ]) {
        son(hora, minuto)
        const pedida = iso(hora, minuto + 15)
        await prisma.table.update({ where: { id: a.id }, data: { currentOrderId: suya } })
        const salen = await horas(4)
        expect(salen).toContain(pedida)
        expect(await mesasLibres(pedida, { partySize: '4' })).toEqual([b.id])
        await prisma.table.update({ where: { id: a.id }, data: { currentOrderId: viva } })
        expect(await horas(4)).toEqual(salen)
      }
    })

    it.each([
      ['4 con reserva hasta las 22:00', [6, 4], h(22)],
      ['8 sin reserva, que se quedan hasta las 21:00', [6, 8], h(21)],
    ])(
      'un grupo tiene cuenta en dos mesas, una de ellas con otro grupo: las dos se desocupan cuando acaba, paguen o no los otros · %s (r13 #3)',
      async (quienes, salon, acaban) => {
        const [a, b] = await mesas(salon)
        const enB = quienes.includes('sin reserva')
          ? await sentar(b.id, h(18), 8)
          : await llego(b.id, h(18), (await recepcion(4, h(18), { tableId: b.id, duration: 240, endsAt: acaban })).body.id)
        const deA = (await recepcion(4, h(18, 15), { tableId: a.id })).body
        const enA = await llego(a.id, h(18, 15), deA.id)
        const [puesto] = await dividirPorPuesto(enB, h(18, 25))
        await moveOrderToTable(venueId, puesto, a.id)
        son(18, 30)
        const antes = [await horas(6), await delPanel({ partySize: '6' })]
        expect((antes[0] as string[])[0]).toBe(acaban.toISOString())
        await pagar(enA)
        expect([await horas(6), await delPanel({ partySize: '6' })]).toEqual(antes)
      },
    )

    it.each([
      ['a las 16:00', 0],
      ['a las 16:01', 1],
    ])(
      'los del turno anterior, con su cuenta abierta %s, no han pagado: la otra mesa se ofrece desde que se van ellos (r14 #1)',
      async (_, minuto) => {
        const [a, b] = await mesas([4, 4])
        const antes = (await recepcion(4, h(16), { tableId: a.id, duration: 120, endsAt: h(18) })).body
        const ahora = (await recepcion(4, h(18), { tableId: a.id, duration: 120, endsAt: h(20) })).body
        const vieja = await llego(a.id, h(16, minuto), antes.id)
        await llego(a.id, h(18), ahora.id)
        son(18, 6)
        const salen = await horas(4)
        expect(salen).toEqual(expect.arrayContaining([iso(19, 15), iso(19, 30), iso(19, 45)]))
        expect(await mesasLibres(iso(19, 15), { partySize: '4' })).toEqual([b.id])
        await pagar(vieja)
        expect((await horas(4)).filter(x => x >= iso(18, 45))).toEqual(salen.filter(x => x >= iso(18, 45)))
        expect((await reservar(4, h(19, 15))).status).toBe(201)
      },
    )

    it.each([
      ['la suya se lee antes', [2, 4, 4]],
      ['la suya se lee después', [4, 2, 4]],
    ])(
      'no caben en su mesa de 2 y les pasan un puesto a la de otro grupo: al irse ellos se abre la hora, se lea la que se lea primero · %s (r14 #1)',
      async (_, salon) => {
        const ms = await mesas(salon)
        const [x, y] = [ms.find(m => m.capacity === 2)!, ms.find(m => m.capacity === 4)!]
        const deX = (await recepcion(4, h(18), { duration: 120, endsAt: h(20) })).body
        const deY = (await recepcion(4, h(18, 15), { tableId: y.id, duration: 225, endsAt: h(22) })).body
        const enX = await llego(x.id, h(18), deX.id)
        await llego(y.id, h(18, 15), deY.id)
        const [puesto] = await dividirPorPuesto(enX, h(18, 25))
        await moveOrderToTable(venueId, puesto, y.id)
        son(18, 30)
        const salen = await horas(4)
        expect(salen).toContain(iso(20, 45))
        expect(salen).not.toContain(iso(19, 45))
      },
    )

    it.each([
      ['en una mesa de 4: ocupan otra', [4, 4], false],
      ['en una mesa de 8: caben', [8, 4], true],
    ])('dos reservas se sientan juntas %s, y juntar sus cuentas no cambia ninguna hora (r14 #2)', async (_, salon, seOfrece) => {
      const [a, b] = await mesas(salon as number[])
      const una = (await recepcion(4, h(18), { tableId: a.id, duration: 180, endsAt: h(21) })).body
      const otra = (await recepcion(4, h(18, 15), { tableId: b.id, duration: 225, endsAt: h(22) })).body
      const enA = await llego(a.id, h(18), una.id)
      const enB = await llego(b.id, h(18, 15), otra.id)
      const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
      await prisma.orderItem.createMany({ data: [enA, enB].map(orderId => ({ orderId, ...precio })) })
      await moveOrderToTable(venueId, enB, a.id)
      son(18, 30)
      const loQueSale = async () => [await horas(4), await delPanel({ partySize: '4' })] as const
      const antes = await loQueSale()
      expect(antes[0].includes(iso(19, 45))).toBe(seOfrece)
      await mergeOrders(venueId, enA, enB)
      expect(await loQueSale()).toEqual(antes)
      expect((await reservar(4, h(19, 45))).status).toBe(seOfrece ? 201 : 409)
    })

    it.each([
      ['no hay otra', [4, 6], false],
      ['hay otra de 2', [4, 6, 2], true],
    ])(
      'uno en una mesa de 4, y ahí mismo pasan a otros 5: una silla más sí, dos ya son otra mesa · %s (r15 #1)',
      async (_, salon, seOfrece) => {
        const [a, b] = await mesas(salon as number[])
        const uno = (await recepcion(1, h(18), { tableId: a.id, duration: 180, endsAt: h(21) })).body
        const cinco = (await recepcion(5, h(18, 15), { tableId: b.id, duration: 225, endsAt: h(22) })).body
        await llego(a.id, h(18), uno.id)
        await moveOrderToTable(venueId, await llego(b.id, h(18, 15), cinco.id), a.id)
        son(18, 30)
        expect((await horas(6)).includes(iso(19, 45))).toBe(seOfrece)
        expect((await reservar(6, h(19, 45))).status).toBe(seOfrece ? 201 : 409)
      },
    )

    it.each([
      ['la suya se lee antes', [2, 4, 4, 4]],
      ['la suya se lee después', [4, 2, 4, 4]],
    ])(
      'dos grupos que no caben en su mesa: pasarle un puesto de uno a la mesa del otro no cambia ninguna hora, se lea la que se lea primero · %s (r15 #2)',
      async (_, salon) => {
        const ms = await mesas(salon)
        const [x, y] = [ms.find(m => m.capacity === 2)!, ms.find(m => m.capacity === 4)!]
        const deX = (await recepcion(4, h(18), { duration: 180, endsAt: h(21) })).body
        const deY = (await recepcion(6, h(18, 15), { duration: 165, endsAt: h(21) })).body
        const enX = await llego(x.id, h(18), deX.id)
        await llego(y.id, h(18, 15), deY.id)
        const [puesto] = await dividirPorPuesto(enX, h(18, 25))
        son(18, 30)
        const loQueSale = async () => [await horas(4), await delPanel({ partySize: '4' })]
        const antes = await loQueSale()
        await moveOrderToTable(venueId, puesto, y.id)
        expect(await loQueSale()).toEqual(antes)
      },
    )

    it.each([
      ['2 y 6 en una mesa de 8: caben, y la otra se sigue ofreciendo', [8, 6], [2, 2], [6, 6], true],
      ['8 sin anotar cuántos y 4: no caben en 8', [8, 4], [8, null], [4, 4], false],
    ])(
      'dos reservas en la misma mesa, y al juntar sus cuentas pasa el servicio por grupo con su número de personas · %s (r15 #3)',
      async (_, salon, [deUna, cuentaUna], [deOtra, cuentaOtra], seOfrece) => {
        const cargo = await prisma.serviceCharge.create({
          data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10, autoApplyMinCovers: deOtra as number },
        })
        const [a, b] = await mesas(salon as number[])
        const una = (await recepcion(deUna as number, h(18), { tableId: a.id, duration: 180, endsAt: h(21) })).body
        const otra = (await recepcion(deOtra as number, h(18, 15), { tableId: b.id, duration: 225, endsAt: h(22) })).body
        const enA = await llego(a.id, h(18), una.id)
        const enB = await llego(b.id, h(18, 15), otra.id)
        await prisma.order.update({ where: { id: enA }, data: { covers: cuentaUna } })
        await prisma.order.update({ where: { id: enB }, data: { covers: cuentaOtra } })
        const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
        await prisma.orderItem.createMany({ data: [enA, enB].map(orderId => ({ orderId, ...precio })) })
        const delCargo = { serviceChargeId: cargo.id, name: 'Servicio', type: 'PERCENTAGE' as const, value: 10, amount: 10 }
        await prisma.orderServiceCharge.create({ data: { orderId: enB, isAutomatic: true, ...delCargo } })
        await moveOrderToTable(venueId, enB, a.id)
        son(18, 30)
        const cuantos = seOfrece ? 6 : 4
        const loQueSale = async () => [await horas(cuantos), await delPanel({ partySize: String(cuantos) })] as const
        const antes = await loQueSale()
        expect(antes[0].includes(iso(19, 45))).toBe(seOfrece)
        await mergeOrders(venueId, enA, enB)
        expect((await prisma.order.findUniqueOrThrow({ where: { id: enA } })).covers).toBe(cuentaOtra)
        expect(await loQueSale()).toEqual(antes)
        expect((await reservar(cuantos, h(19, 45))).status).toBe(seOfrece ? 201 : 409)
      },
    )

    it.each([
      ['reservaron 8 y la otra cuenta dice 4: siguen siendo 8 y ocupan las dos de 4', 8, 4, false],
      ['reservaron 2 y la otra cuenta dice 6: son 6 y ocupan las dos de 4', 2, 6, false],
      ['reservaron 4 y la otra cuenta dice 2: siguen siendo 4 y sólo ocupan la suya', 4, 2, true],
    ])(
      'a la cuenta de una reserva le juntan otra del mismo grupo y pasa el servicio por grupo con su número: juntar nunca baja cuántos son · %s (r17 #2)',
      async (_, reservaron, dice, seOfrece) => {
        await ajustes({ tableDurationMin: 120 })
        const cargo = await prisma.serviceCharge.create({
          data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10, autoApplyMinCovers: 2 },
        })
        const [a] = await mesas([4, 4])
        const suya = (await recepcion(reservaron as number, h(18), { duration: 120, endsAt: h(20) })).body
        const cuenta = await llego(a.id, h(18), suya.id)
        const bebidas = await otraCuenta(a.id, h(18, 10), dice as number)
        const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
        await prisma.orderItem.createMany({ data: [cuenta, bebidas].map(orderId => ({ orderId, ...precio })) })
        const delCargo = { serviceChargeId: cargo.id, name: 'Servicio', type: 'PERCENTAGE' as const, value: 10, amount: 10 }
        await prisma.orderServiceCharge.create({ data: { orderId: bebidas, isAutomatic: true, ...delCargo } })
        await mergeOrders(venueId, cuenta, bebidas)
        expect((await prisma.order.findUniqueOrThrow({ where: { id: cuenta } })).covers).toBe(dice)
        son(18, 30)
        expect((await horas(4)).includes(iso(19))).toBe(seOfrece)
        expect(!!(await mesasLibres(iso(19), { partySize: '4' }))?.length).toBe(seOfrece)
        expect((await reservar(4, h(19))).status).toBe(seOfrece ? 201 : 409)
      },
    )

    it.each(['la original', 'una de los puestos'])(
      'dos reservas juntan sus cuentas, las dividen por puesto y pagan primero %s: los dos grupos siguen ahí (r15 #4)',
      async primero => {
        const [a, b] = await mesas([4, 4])
        const una = (await recepcion(4, h(18), { tableId: a.id, duration: 180, endsAt: h(21) })).body
        const otra = (await recepcion(4, h(18, 15), { tableId: b.id, duration: 225, endsAt: h(22) })).body
        const enA = await llego(a.id, h(18), una.id)
        const enB = await llego(b.id, h(18, 15), otra.id)
        const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
        await prisma.orderItem.createMany({ data: [enA, enB].map(orderId => ({ orderId, ...precio })) })
        await moveOrderToTable(venueId, enB, a.id)
        await mergeOrders(venueId, enA, enB)
        const puestos = await dividirPorPuesto(enA, h(18, 25), 8)
        son(18, 30)
        const loQueSale = async () => [await horas(4), await delPanel({ partySize: '4' })] as const
        const antes = await loQueSale()
        expect(antes[0]).not.toContain(iso(19, 45))
        await pagar(primero === 'la original' ? enA : puestos[0])
        expect(await loQueSale()).toEqual(antes)
        expect((await reservar(4, h(19, 45))).status).toBe(409)
      },
    )

    describe('al juntar cuentas, cuántos hay en la mesa no cambia; lo último que dice el MESERO manda (r18)', () => {
      const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
      const conProducto = (...ids: string[]) => prisma.orderItem.createMany({ data: ids.map(orderId => ({ orderId, ...precio })) })
      /** El servicio por grupo que ya trae esa cuenta: al juntarla pasa a la otra con su número de personas. */
      const conServicio = async (orderId: string) => {
        const cargo = { name: 'Servicio', type: 'PERCENTAGE' as const, value: 10 }
        const { id } = await prisma.serviceCharge.create({ data: { venueId, ...cargo, autoApplyMinCovers: 2 } })
        await prisma.orderServiceCharge.create({ data: { orderId, isAutomatic: true, serviceChargeId: id, ...cargo, amount: 10 } })
      }
      const loQueSale = async (n: number) => [await horas(n), await delPanel({ partySize: String(n) })] as const

      it.each([
        ['8 y la cuenta de bebidas dice 4', 8, 4],
        ['2 y la cuenta de bebidas dice 6', 2, 6],
      ])('reservaron %s: juntarla primero con una cuenta separada da lo mismo que juntarla con la original (#1)', async (_, son8, dice) => {
        await ajustes({ tableDurationMin: 120 })
        const [a] = await mesas([4, 4])
        const suya = (await recepcion(son8 as number, h(18), { duration: 120, endsAt: h(20) })).body
        const cuenta = await llego(a.id, h(18), suya.id)
        const bebidas = await otraCuenta(a.id, h(18, 10), dice as number)
        await conProducto(cuenta, cuenta, bebidas)
        await prisma.order.update({ where: { id: cuenta }, data: { subtotal: 200, total: 200, remainingBalance: 200 } })
        await conServicio(bebidas)
        const [cafe] = await prisma.orderItem.findMany({ where: { orderId: cuenta } })
        await splitOrderItems(venueId, cuenta, [cafe.id])
        const { newOrderId } = await prisma.separacionDeCuenta.findFirstOrThrow({ where: { venueId, sourceOrderId: cuenta } })
        await mergeOrders(venueId, newOrderId, bebidas)
        await mergeOrders(venueId, cuenta, newOrderId)
        son(18, 30)
        expect(await horas(4)).not.toContain(iso(19))
        expect((await mesasLibres(iso(19), { partySize: '4' })) ?? []).toHaveLength(0)
        expect((await reservar(4, h(19))).status).toBe(409)
      })

      it.each([
        ['corrigieron a 4 antes de juntarlas', async (enA: string) => void (await updateOrderDetails(venueId, enA, { covers: 4 }))],
        [
          'ya traía la de bebidas del mismo grupo, que decía 6',
          async (enA: string, mesa: string) => {
            const bebidas = await otraCuenta(mesa, h(18, 5), 6)
            await conProducto(bebidas)
            await conServicio(bebidas)
            await mergeOrders(venueId, enA, bebidas)
          },
        ],
      ])('dos reservas, de 2 y de 6, se juntan; la de 2 %s: se siguen contando los dos grupos (#2)', async (_, antesDeJuntar) => {
        const [a, b] = await mesas([8, 6])
        const una = (await recepcion(2, h(18), { tableId: a.id, duration: 180, endsAt: h(21) })).body
        const otra = (await recepcion(6, h(18, 15), { tableId: b.id, duration: 225, endsAt: h(22) })).body
        const enA = await llego(a.id, h(18), una.id)
        const enB = await llego(b.id, h(18, 15), otra.id)
        await conProducto(enA, enB)
        await prisma.order.update({ where: { id: enB }, data: { covers: 6 } })
        await conServicio(enB)
        await moveOrderToTable(venueId, enB, a.id)
        await antesDeJuntar(enA, a.id)
        son(18, 30)
        const antes = await loQueSale(6)
        expect(antes[0]).not.toContain(iso(19, 45))
        await mergeOrders(venueId, enA, enB)
        expect(await loQueSale(6)).toEqual(antes)
        expect((await reservar(6, h(19, 45))).status).toBe(409)
      })

      it.each([
        ['8 y la cuenta de bebidas dice 4', 8, null, 4],
        ['4 y la cuenta de otra reserva dice 6', 4, 6, null],
      ])('reservaron %s: al pagar la que quedó, su mesa se sigue ofreciendo a la misma hora', async (_, reservaron, deOtra, bebidas) => {
        const [a, b] = await mesas([8, 6])
        const suya = (await recepcion(reservaron as number, h(18), { tableId: a.id })).body
        const cuenta = await llego(a.id, h(18), suya.id)
        let laOtra: string
        if (deOtra) {
          const otra = (await recepcion(deOtra as number, h(18), { tableId: b.id })).body
          laOtra = await llego(b.id, h(18), otra.id)
          await prisma.order.update({ where: { id: laOtra }, data: { covers: deOtra as number } })
        } else laOtra = await otraCuenta(a.id, h(18, 10), bebidas as number)
        await conProducto(cuenta, laOtra)
        await conServicio(laOtra)
        await ajustes({ tableDurationMin: null, pacingMaxPerSlot: deOtra ? 2 : 1 })
        son(18, 30)
        const cenando = await loQueSale(4)
        await mergeOrders(venueId, cuenta, laOtra)
        expect(await loQueSale(4)).toEqual(cenando)
        await pagar(cuenta)
        expect(await loQueSale(4)).toEqual(cenando)
      })

      const corrige = {
        'el POS': (id: string) => updateOrderDetails(venueId, id, { covers: 2 }),
        'la terminal': (id: string) => updateGuestInfo(venueId, id, { covers: 2 }),
      }
      it.each([
        ['después', false, 'el POS'],
        ['después', true, 'el POS'],
        ['después', true, 'la terminal'],
        ['antes', false, 'el POS'],
      ] as const)(
        'reservaron 4, llegaron 2 y el MESERO lo corrige %s de juntarles otra cuenta de 2 (con servicio: %s) en %s: la otra mesa queda libre (#3)',
        async (cuando, servicio, donde) => {
          await ajustes({ tableDurationMin: 120 })
          const [a] = await mesas([2, 2])
          const suya = (await recepcion(4, h(18), { duration: 120, endsAt: h(20) })).body
          const cuenta = await llego(a.id, h(18), suya.id)
          const bebidas = await otraCuenta(a.id, h(18, 10), 2)
          await conProducto(cuenta, bebidas)
          if (servicio) await conServicio(bebidas)
          if (cuando === 'antes') await corrige[donde](cuenta)
          await mergeOrders(venueId, cuenta, bebidas)
          son(18, 30)
          if (cuando === 'después') {
            expect(await horas(2)).not.toContain(iso(19))
            await corrige[donde](cuenta)
          }
          expect(await horas(2)).toContain(iso(19))
          expect(await mesasLibres(iso(19), { partySize: '2' })).toHaveLength(1)
          expect((await reservar(2, h(19))).status).toBe(201)
        },
      )

      describe('la separada se queda con todo: lo que ahí diga el MESERO vale para el grupo (r19)', () => {
        /** Parte la cuenta y la vuelve a juntar toda, pero conservando la que salió de ella. */
        const juntaEnLaSeparada = async (cuenta: string, como: 'por producto' | 'por puesto') => {
          await conProducto(cuenta, cuenta)
          await prisma.order.update({ where: { id: cuenta }, data: { subtotal: 200, total: 200, remainingBalance: 200 } })
          const items = await prisma.orderItem.findMany({ where: { orderId: cuenta }, select: { id: true } })
          let separada: string
          if (como === 'por producto') {
            await splitOrderItems(venueId, cuenta, [items[0].id])
            separada = (await prisma.separacionDeCuenta.findFirstOrThrow({ where: { venueId, sourceOrderId: cuenta } })).newOrderId
          } else {
            for (const [i, { id }] of items.entries()) await prisma.orderItem.update({ where: { id }, data: { seat: i + 1 } })
            separada = (await splitOrderBySeat(venueId, cuenta)).created[0].id
          }
          await mergeOrders(venueId, separada, cuenta)
          return separada
        }
        const cuantosDice = {
          'el POS': (id: string, covers: number) => updateOrderDetails(venueId, id, { covers }),
          'la terminal': (id: string, covers: number) => updateGuestInfo(venueId, id, { covers }),
        }

        it.each([
          ['por producto', 'el POS', true],
          ['por producto', 'la terminal', false],
          ['por puesto', 'el POS', false],
          ['por puesto', 'la terminal', true],
        ] as const)('separada %s, y corrige en %s (con reserva: %s): son 4, y luego son 2 (#1)', async (como, donde, conReserva) => {
          await ajustes({ tableDurationMin: 120 })
          const [a] = await mesas([2, 2])
          const suya = conReserva ? (await recepcion(2, h(18), { duration: 120, endsAt: h(20) })).body : null
          const cuenta = suya ? await llego(a.id, h(18), suya.id) : await otraCuenta(a.id, h(18), 2)
          const separada = await juntaEnLaSeparada(cuenta, como)
          son(18, 30)
          expect(await horas(2)).toContain(iso(19))
          await cuantosDice[donde](separada, 4)
          expect(await horas(2)).not.toContain(iso(19))
          expect((await mesasLibres(iso(19), { partySize: '2' })) ?? []).toHaveLength(0)
          expect((await reservar(2, h(19))).status).toBe(409)
          await cuantosDice[donde](separada, 2)
          expect(await horas(2)).toContain(iso(19))
        })

        it.each(['por producto', 'por puesto'] as const)(
          'la cuenta de bebidas, separada %s y vuelta a juntar, corregida a 4 y juntada con la de la reserva de 2: siguen siendo 4 (#2)',
          async como => {
            await ajustes({ tableDurationMin: 120 })
            const [a] = await mesas([2, 2])
            const suya = (await recepcion(2, h(18), { duration: 120, endsAt: h(20) })).body
            const cuenta = await llego(a.id, h(18), suya.id)
            await conProducto(cuenta)
            const bebidas = await juntaEnLaSeparada(await otraCuenta(a.id, h(18, 10), 2), como)
            await conServicio(bebidas)
            await updateOrderDetails(venueId, bebidas, { covers: 4 })
            await mergeOrders(venueId, cuenta, bebidas)
            son(18, 30)
            expect(await horas(2)).not.toContain(iso(19))
            expect((await reservar(2, h(19))).status).toBe(409)
          },
        )

        it('a la separada, y no a la original, le juntan otra del grupo que dice 6: son 6 desde ese momento', async () => {
          await ajustes({ tableDurationMin: 120 })
          const [a] = await mesas([2, 6])
          const suya = (await recepcion(2, h(18), { tableId: a.id, duration: 120, endsAt: h(20) })).body
          const cuenta = await llego(a.id, h(18), suya.id)
          await conProducto(cuenta, cuenta)
          await prisma.order.update({ where: { id: cuenta }, data: { subtotal: 200, total: 200, remainingBalance: 200 } })
          const [cafe] = await prisma.orderItem.findMany({ where: { orderId: cuenta } })
          await splitOrderItems(venueId, cuenta, [cafe.id])
          const { newOrderId } = await prisma.separacionDeCuenta.findFirstOrThrow({ where: { venueId, sourceOrderId: cuenta } })
          const bebidas = await otraCuenta(a.id, h(18, 10), 6)
          await conProducto(bebidas)
          await mergeOrders(venueId, newOrderId, bebidas)
          son(18, 30)
          expect(await horas(6)).not.toContain(iso(19))
          expect((await reservar(6, h(19))).status).toBe(409)
        })

        // Dos personas a la vez (r20): la original sigue abierta en la mesa A y su parte está en la B, con la cuenta de bebidas del mismo grupo.
        const enDosMesas = async (enBebidas: number) => {
          await ajustes({ tableDurationMin: 120 })
          const [a, b] = await mesas([2, 2, 2])
          const suya = (await recepcion(2, h(18), { tableId: a.id, duration: 120, endsAt: h(20) })).body
          const cuenta = await llego(a.id, h(18), suya.id)
          const [separada] = await dividirPorPuesto(cuenta, h(18, 5))
          await moveOrderToTable(venueId, separada, b.id)
          const bebidas = await otraCuenta(b.id, h(18, 10), enBebidas)
          await conProducto(bebidas)
          return { cuenta, separada, bebidas }
        }
        /** Quien cobra la original la tiene tomada hasta que se llama `acaba`. */
        const cobrando = async (cuenta: string) => {
          let acaba = () => {}
          const fin = new Promise<void>(listo => (acaba = listo))
          let cobro: Promise<unknown> = Promise.resolve()
          await new Promise<void>((tomada, falla) => {
            cobro = prisma.$transaction(
              async tx => {
                await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${cuenta} FOR UPDATE`
                tomada()
                await fin
              },
              { timeout: 15_000 },
            )
            cobro.catch(falla)
          })
          return { acaba, cobro }
        }

        it('CAJERA cobra en la original mientras el MESERO junta en la otra mesa las bebidas de 6: siguen siendo 6 (r20 #2)', async () => {
          const { cuenta, separada, bebidas } = await enDosMesas(6)
          const { acaba, cobro } = await cobrando(cuenta)
          const junta = mergeOrders(venueId, separada, bebidas)
          await new Promise(r => setTimeout(r, 400))
          acaba()
          await Promise.all([cobro, junta])
          son(18, 30)
          expect(await horas(2)).not.toContain(iso(19))
          expect((await reservar(2, h(19))).status).toBe(409)
        })

        it('si las bebidas no traen a nadie más, juntarlas no toca la original ni espera a quien la cobra', async () => {
          const { cuenta, separada, bebidas } = await enDosMesas(2)
          const { acaba, cobro } = await cobrando(cuenta)
          const junta = mergeOrders(venueId, separada, bebidas).then(() => 'ya')
          const quien = await Promise.race([junta, new Promise(r => setTimeout(() => r('espera al cobro'), 2_500))])
          acaba()
          await Promise.all([cobro, junta])
          expect(quien).toBe('ya')
          son(18, 30)
          expect(await horas(2)).toContain(iso(19))
        })

        it.each([2, 4])(
          'otro MESERO corrige la original a 6 justo mientras se juntan las bebidas de %i: manda lo que dijo (r20 #1)',
          async enBebidas => {
            const { cuenta, separada, bebidas } = await enDosMesas(enBebidas)
            await prisma.$transaction(async tx => {
              let leidas = 0
              const enMedio = {
                $queryRaw: async (...pregunta: Parameters<typeof tx.$queryRaw>) => {
                  const filas = await tx.$queryRaw(...pregunta)
                  if (++leidas === 2) await updateGuestInfo(venueId, cuenta, { covers: 6 }) // ya leyó cuántos eran y todavía no escribe
                  return filas
                },
                $executeRaw: (...orden: Parameters<typeof tx.$executeRaw>) => tx.$executeRaw(...orden),
              }
              await juntarCuantosSonEnTx(enMedio as unknown as typeof tx, venueId, separada, bebidas)
              expect(leidas).toBe(2)
            })
            await mergeOrders(venueId, separada, bebidas)
            son(18, 30)
            expect(await horas(2)).not.toContain(iso(19))
            expect((await reservar(2, h(19))).status).toBe(409)
          },
        )
      })

      it('la ronda tardía de una cuenta separada y ya pagada se junta con la original: el grupo sigue en su mesa', async () => {
        await ajustes({ tableDurationMin: 120 })
        const [a] = await mesas([4])
        const cuenta = await otraCuenta(a.id, h(18), 4)
        const [separada] = await dividirPorPuesto(cuenta, h(18, 10))
        await pagar(separada)
        const tardia = await otraCuenta(a.id, h(18, 20), 4, { rondaTardiaDeId: separada, rondaTardiaAparato: 'tablet' })
        await conProducto(tardia)
        son(18, 30)
        expect(await horas(4)).not.toContain(iso(19))
        await mergeOrders(venueId, cuenta, tardia)
        expect(await horas(4)).not.toContain(iso(19))
        expect((await reservar(4, h(19))).status).toBe(409)
      })
    })

    it.each([
      ['reservaron 4 y llegaron 6: tampoco cabe nadie después', 4, 6, false],
      ['reservaron 6 y llegaron 4: la mesa de 2 se sigue ofreciendo', 6, 4, true],
    ])('el MESERO corrige cuántos son, separa un producto y toca «Deshacer»: %s (r16 #1)', async (_, reservaron, llegaron, seOfrece) => {
      await ajustes({ tableDurationMin: 120 })
      const [a] = await mesas([4, 2])
      const suya = (await recepcion(reservaron as number, h(18), { tableId: a.id, duration: 120, endsAt: h(20) })).body
      const cuenta = await llego(a.id, h(18), suya.id)
      await prisma.order.update({
        where: { id: cuenta },
        data: { covers: llegaron as number, subtotal: 200, total: 200, remainingBalance: 200 },
      })
      const precio = { quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, productName: 'Café' }
      await prisma.orderItem.createMany({ data: [1, 2].map(() => ({ orderId: cuenta, ...precio })) })
      son(18, 30)
      const loQueSale = async () => [await horas(2), await delPanel({ partySize: '2' })] as const
      const antes = await loQueSale()
      expect(antes[0].includes(iso(19))).toBe(seOfrece)
      const [cafe] = await prisma.orderItem.findMany({ where: { orderId: cuenta } })
      await splitOrderItems(venueId, cuenta, [cafe.id])
      expect(await loQueSale()).toEqual(antes)
      const { newOrderId } = await prisma.separacionDeCuenta.findFirstOrThrow({ where: { venueId, sourceOrderId: cuenta } })
      await mergeOrders(venueId, cuenta, newOrderId, undefined, { porCuenta: true, deshacerSeparacion: true })
      expect(await loQueSale()).toEqual(antes)
      expect((await reservar(2, h(19))).status).toBe(seOfrece ? 201 : 409)
    })

    it.each([
      ['antes', [4, 6, 4], 0, 2],
      ['después', [4, 6, 4], 2, 0],
    ])(
      '6 pasan a la mesa de otros 2, que tienen un puesto en otra de 4: ahí caben los ocho, se lea %s la de los dos (r16 #2)',
      async (_, salon, enSuMesa, otraDeCuatro) => {
        const ms = await mesas(salon as number[])
        const [a, b, c] = [ms[enSuMesa as number], ms[1], ms[otraDeCuatro as number]]
        const seis = (await recepcion(6, h(18), { tableId: b.id, duration: 150, endsAt: h(20, 30) })).body
        const dos = (await recepcion(2, h(18, 30), { tableId: a.id, duration: 120, endsAt: h(20, 30) })).body
        const enB = await llego(b.id, h(18), seis.id)
        const enA = await llego(a.id, h(18, 30), dos.id)
        await moveOrderToTable(venueId, enB, a.id)
        const [puesto] = await dividirPorPuesto(enA, h(18, 40))
        await moveOrderToTable(venueId, puesto, c.id)
        son(18, 45)
        expect(await horas(6)).toContain(iso(19, 45))
        expect((await reservar(6, h(19, 45))).status).toBe(201)
      },
    )

    it('ya pagaron y se fueron, y en su mesa hay gente que llegó antes, o la suya no la había puesto nadie: no se les busca otra', async () => {
      const [a, b] = await mesas([4, 6, 4])
      // a los de A les pasaron la cuenta de un puesto de B, que se sentó antes
      const enB = await sentar(b.id, h(18), 6)
      const deA = (await recepcion(4, h(18, 15))).body
      const enA = await llego(a.id, h(18, 15), deA.id)
      const [puesto] = await dividirPorPuesto(enB, h(18, 25))
      await moveOrderToTable(venueId, puesto, a.id)
      son(18, 30)
      const antes = await horas(4)
      expect(antes).toContain(iso(18, 45))
      await pagar(enA)
      expect(await horas(4)).toEqual(antes)
      // … ni a los de una reserva que quedó debiendo, aunque toquen su «Llegó» más tarde
      await prisma.reservation.update({ where: { id: deA.id }, data: { status: 'CHECKED_IN', checkedInAt: h(18, 29) } })
      expect(await horas(4)).toEqual(antes)
    })

    it('pagaron y liberaron su mesa: su reserva no se toma por la de otros sin reserva', async () => {
      const [a, b] = await mesas([4, 4])
      const r = (await recepcion(4, h(18), { duration: 240, endsAt: h(22) })).body
      const suya = await llego(a.id, h(18), r.id)
      await sentar(b.id, h(18, 5), 4)
      son(18, 30)
      const antes = await horas(4)
      expect(antes[0]).toBe(iso(20, 15))
      await pagar(suya)
      expect(await horas(4)).toEqual(antes)
    })

    it('«Sin comensales» y con cuenta en dos mesas: son los que caben en la suya, paguen o no los de la otra', async () => {
      const [a, b] = await mesas([6, 2])
      const enB = await sentar(b.id, h(18), 0)
      const enA = await llego(a.id, h(18, 5), (await recepcion(6, h(18, 5), { tableId: a.id })).body.id)
      const [puesto] = await dividirPorPuesto(enB, h(18, 25))
      await moveOrderToTable(venueId, puesto, a.id)
      son(18, 30)
      const antes = await horas(2)
      expect(antes[0]).toBe(iso(20))
      await pagar(enA)
      expect(await horas(2)).toEqual(antes)
    })

    it('su mesa tiene además una cuenta vieja sin cobrar, y una parte de la suya está en la de otro grupo: da lo mismo que paguen la vieja', async () => {
      const [a, b] = await mesas([6, 4])
      const vieja = await otraCuenta(b.id, h(11, 30), 5)
      const tres = (await recepcion(3, h(15), { duration: 30, endsAt: h(15, 30) })).body
      const suya = await llego(b.id, h(14, 36), tres.id)
      const [puesto] = await dividirPorPuesto(suya, h(15, 7))
      await prisma.order.update({ where: { id: puesto }, data: { tableId: a.id } })
      await sentar(a.id, h(15, 56), 0)
      son(16, 30)
      const loQueSale = async () => [await horas(2), await delPanel({ partySize: '2' })]
      const antes = await loQueSale()
      await pagar(vieja)
      expect(await loQueSale()).toEqual(antes)
    })

    it('«Sin comensales», y a su mesa se pasó otro grupo: no se les busca otra por un número que nadie dijo', async () => {
      const [a, b] = await mesas([6, 6])
      const tres = (await recepcion(3, h(15, 30), { duration: 120, endsAt: h(17, 30) })).body
      const suya = await llego(b.id, h(15, 30), tres.id)
      await sentar(a.id, h(15, 56), 0)
      await prisma.order.update({ where: { id: suya }, data: { tableId: a.id } })
      son(16)
      expect(await horas(6)).toContain(iso(16, 15))
      expect(await mesasLibres(iso(16, 15), { partySize: '6' })).toEqual([b.id])
    })

    it('llegaron los 6, su mesa sigue libre y sin cuenta, y el MESERO abre la de otro grupo: no se toman por ellos y su mesa no se vende', async () => {
      const [, cuatro, seis] = await mesas([2, 4, 6])
      const { id } = (await recepcion(6, h(18), { tableId: seis.id })).body
      await prisma.reservation.update({ where: { id }, data: { status: 'CHECKED_IN', checkedInAt: h(18, 11) } })
      await sentar(cuatro.id, h(18, 12), 4)
      son(18, 15)
      expect(await horas(6)).not.toContain(iso(18, 30))
      expect((await mesasLibres(iso(18, 30), { partySize: '4' })) ?? []).toEqual([])
      expect((await reservar(6, h(19))).status).toBe(409)
      // … y si los sientan en otra porque la suya tiene gente, sí son ellos
      await sentar(seis.id, h(18, 5), 6)
      expect(await horas(6)).toContain(iso(20, 45))
    })

    it.each([
      ['de 4 a 6: siguen siendo 6', 4, 6, [false, false]],
      ['de 6 a 4: siguen siendo 4', 6, 4, [true, true]],
    ])(
      'el MESERO corrige %s, separa y junta la original: pasar las 20:05 no cambia para el máximo lo que ya se sabía (r11 #2)',
      async (_, reservaron, son_, cabe) => {
        const [a] = await mesas([6, 4])
        await ajustes({ tableDurationMin: null, pacingMaxPerSlot: 1 })
        const { id } = (await recepcion(reservaron, h(18), { tableId: a.id })).body
        const original = await llego(a.id, h(17, 40), id)
        await prisma.order.update({ where: { id: original }, data: { covers: son_, createdAt: h(18) } })
        const mergedIntoOrderId = await separar(original, h(19))
        await prisma.order.update({ where: { id: original }, data: { status: 'CANCELLED', mergedIntoOrderId } })
        const cabian: boolean[] = []
        for (const minuto of [-45, 1]) {
          son(20, minuto)
          cabian.push((await horas(4)).includes(iso(20, 15)))
        }
        expect(cabian).toEqual(cabe[0] ? [true, false] : cabe) // a las 20:01 los de 4 siguen ahí: media hora más, para su mesa y para el máximo
        expect((await reservar(4, h(20, 15))).status).toBe(409)
      },
    )

    it('les abrieron la cuenta media hora después de llegar: su mesa y el máximo acaban a la misma hora, se pregunte cuando se pregunte (r11 #2)', async () => {
      const [a, b] = await mesas([4, 4])
      await ajustes({ tableDurationMin: null, pacingMaxPerSlot: 1 })
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      await prisma.reservation.update({ where: { id }, data: { status: 'CHECKED_IN', checkedInAt: h(18) } })
      await sentar(a.id, h(18, 35), 4, id)
      for (const [hora, min] of [
        [19, 59],
        [20, 1],
      ]) {
        son(hora, min)
        const salen = await horas(4)
        expect([iso(20, 15), iso(20, 45)].map(x => salen.includes(x))).toEqual([false, true])
        expect(await mesasLibres(iso(20, 45), { partySize: '4' })).toEqual([a.id, b.id])
      }
    })

    it('eran 4, el MESERO corrige a 6, separa y junta la original en la separada: para el máximo siguen siendo 6 (r10 #4)', async () => {
      const [a] = await mesas([6, 4])
      await ajustes({ tableDurationMin: null, pacingMaxPerSlot: 1 })
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      const original = await llego(a.id, h(18, 5), id)
      await prisma.order.update({ where: { id: original }, data: { covers: 6 } })
      const mergedIntoOrderId = await separar(original, h(19))
      await prisma.order.update({ where: { id: original }, data: { status: 'CANCELLED', mergedIntoOrderId } })
      son(19, 15)
      const salen = await horas(4)
      expect([iso(20, 15), iso(20, 45)].map(x => salen.includes(x))).toEqual([false, true])
    })

    it('con más de 500 cuentas sin cobrar en el negocio, ninguna mesa se queda fuera (r9 #4)', async () => {
      const [a, b] = await mesas([4, 2])
      const { id } = (await recepcion(4, h(18), { tableId: a.id })).body
      await llego(a.id, h(18, 5), id)
      const dinero = { subtotal: 0, taxAmount: 0, total: 0 }
      await prisma.order.createMany({
        data: Array.from({ length: 501 }, () => ({
          ...{ venueId, orderNumber: `ORD-${RUN}-${++n}`, tableId: b.id, createdAt: h(19), covers: 2, ...dinero },
        })),
      })
      son(20, 1)
      expect(await horas(4)).not.toContain(iso(20, 15))
    })
  })

  it('… y al revés: una pareja en la mesa de 8 no se cuenta como 8 (r7 #1)', async () => {
    const [grande] = await mesas([8, 2])
    const suya = await fila(await reservar(2, h(18)))
    son(18, 30)
    await sentar(grande.id, h(18, 5), null, suya.id)
    await ajustes({ tableDurationMin: null }) // 8 personas se quedan 3 horas; una pareja, 2
    expect(await horas(8)).toContain(iso(20, 15))
  })

  it('RECEPCIÓN tampoco la ve libre, y puede guardar ahí de todos modos (r4 F)', async () => {
    const [a, b] = await mesas([4, 4])
    son(19, 30)
    await sentar(a.id, h(19))
    expect(await mesasLibres(iso(20, 45), { partySize: '4' })).toEqual([b.id])
    expect(await mesasLibres(iso(21), { partySize: '4' })).toEqual([a.id, b.id])
    expect((await recepcion(4, h(20, 45), { tableId: a.id })).status).toBe(201)
    // Sin su página de reservas, su calendario enseña lo mismo que hoy
    await ajustes({ publicBookingEnabled: false })
    await prisma.reservation.deleteMany({ where: { venueId } })
    expect(await mesasLibres(iso(20, 45), { partySize: '4' })).toEqual([a.id, b.id])
  })

  it('RECEPCIÓN edita la reserva de un grupo que ya se sentó: su propia mesa le sale libre', async () => {
    const [a] = await mesas([4])
    const suya = await fila(await reservar(3, h(19)))
    son(19, 30)
    await sentar(a.id, h(19, 5), 3)
    expect(await mesasLibres(iso(19, 45), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(19, 45), { partySize: '4', reservationId: suya.id })).toEqual([a.id])
  })

  it('al cambiar de hora se cuenta igual', async () => {
    const [a] = await mesas([4])
    const suya = await reservar(4, h(22))
    son(19, 30)
    await sentar(a.id, h(19))
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([iso(20, 45), iso(21)].map(x => salen.includes(x))).toEqual([false, true])
    expect(motivo(await liga.apartar(iso(20, 45)))).toEqual(NO_CABE)
  })
})

describe('el personal: panel y POS', () => {
  it('el panel enseña libres sólo las mesas que de verdad quedan, contando las reservas en línea sin mesa', async () => {
    const [dos, cuatro, seis] = await mesas([2, 4, 6])
    expect(await mesasLibres(iso(20))).toEqual([dos.id, cuatro.id, seis.id])
    await reservar(4)
    // Al grupo de 4 le alcanza cualquiera de las dos grandes: las tres se pueden dar todavía
    expect(await mesasLibres(iso(20), { partySize: '2' })).toEqual([dos.id, cuatro.id, seis.id])
    await reservar(4)
    expect(await mesasLibres(iso(20), { partySize: '2' })).toEqual([dos.id])
    expect(await mesasLibres(iso(20), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(20), { tableId: seis.id })).toBeNull()
    expect(await mesasLibres(iso(20), { tableId: dos.id })).toEqual([dos.id])
    expect(await mesasLibres(iso(21), { partySize: '4' })).toEqual([cuatro.id, seis.id])
  })

  it('«Máximo por horario» se cuenta con lo que dura su mesa, igual que en la página: a RECEPCIÓN no le sale una hora que el DUEÑO ya cerró (r7 #2)', async () => {
    const [a] = await mesas([4, 4])
    await ajustes({ pacingMaxPerSlot: 1, tableDurationMin: null, operatingHours: abierto('09:00', '22:00') })
    await recepcion(4, h(20), { tableId: a.id }) // apuntado por una hora; un grupo de 4 se queda dos
    expect(await horas(4)).not.toContain(iso(21))
    expect(await mesasLibres(iso(21), { partySize: '4', duration: '120' })).toBeNull()
    expect(await mesasLibres(iso(21))).toBeNull() // el POS no dice cuántos son
    expect((await recepcion(4, h(21))).status).toBe(201) // y puede guardar ahí de todos modos
    // Sin su página de reservas, su calendario enseña lo mismo que hoy
    await prisma.reservation.deleteMany({ where: { venueId, startsAt: h(21) } })
    await ajustes({ publicBookingEnabled: false })
    expect(await mesasLibres(iso(21), { partySize: '4' })).toHaveLength(2)
  })

  it('la mesa dura 30 minutos y RECEPCIÓN apunta de una hora: las horas de la página también le salen, sin mesa si no cabe todo su rato (r10 #5)', async () => {
    const [a] = await mesas([4])
    await ajustes({ tableDurationMin: 30, pacingMaxPerSlot: 1 })
    await recepcion(4, h(19, 45), { tableId: a.id })
    const deLaPagina = await horas(4)
    expect([iso(18, 45), iso(19), iso(19, 15), iso(19, 30)].map(x => deLaPagina.includes(x))).toEqual([true, true, true, false])
    expect(await mesasLibres(iso(18, 45), { partySize: '4' })).toEqual([a.id])
    for (const x of [iso(19), iso(19, 15)]) {
      expect(await mesasLibres(x, { partySize: '4' })).toEqual([])
      expect(await mesasLibres(x)).toEqual([]) // el POS no dice cuántos son
    }
    expect(await mesasLibres(iso(19, 30), { partySize: '4' })).toBeNull()
  })

  it('… tampoco le sale libre otra mesa si en su hora entera ya se llega al máximo (r11 #3)', async () => {
    const [a, b] = await mesas([4, 4])
    await ajustes({ tableDurationMin: 30, pacingMaxPerSlot: 1 })
    await recepcion(4, h(19, 45), { tableId: a.id })
    expect(await horas(4)).toContain(iso(19, 15))
    expect(await mesasLibres(iso(18, 45), { partySize: '4' })).toEqual([a.id, b.id])
    for (const query of [{ partySize: '4' }, {}]) expect(await mesasLibres(iso(19, 15), query)).toEqual([])
    expect(await mesasLibres(iso(19, 15), { tableId: b.id })).toBeNull()
    expect(await mesasLibres(iso(19, 15), { partySize: '4', duration: '30' })).toEqual([a.id, b.id])
  })

  it('con el salón lleno por internet, a las 20:30 no hay mesa libre; RECEPCIÓN guarda ahí de todos modos y sólo se cierra ese rato', async () => {
    const [a] = await mesas([4, 4])
    await reservar(4)
    await reservar(4)
    expect(await mesasLibres(iso(20, 30), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(20, 30), { tableId: a.id })).toBeNull()
    const sentada = await recepcion(4, h(20, 30), { tableId: a.id })
    expect([sentada.status, sentada.body.tableId]).toEqual([201, a.id])
    // r2 #1: hay tres grupos en dos mesas a las 20:30, y las 19:00 y las 21:00 siguen saliendo en la página
    const salen = await horas(4)
    expect([iso(19), iso(20), iso(20, 30), iso(21), iso(21, 30)].map(x => salen.includes(x))).toEqual([true, false, false, true, true])
  })

  it('al apuntar una cita tampoco sale libre la mesa que le toca a un grupo en línea, y la hora sigue saliendo (r2 #4)', async () => {
    const [a] = await mesas([4])
    await reservar(4)
    const cita = await producto('APPOINTMENTS_SERVICE') // el DUEÑO empieza a dar citas
    expect(await mesasLibres(iso(20), { productId: cita.id, partySize: '1' })).toEqual([])
    expect(await mesasLibres(iso(20), { productId: cita.id })).toEqual([])
    expect(await mesasLibres(iso(21), { productId: cita.id, partySize: '1' })).toEqual([a.id])
  })

  it('el POS, que pregunta sin personas, ve las mismas horas con el salón lleno que vacío', async () => {
    await mesas([4, 4])
    const vacio = (await delPanel({})).map(s => s.startsAt)
    expect(vacio).toContain(iso(20))
    await reservar(4)
    await reservar(4)
    expect((await delPanel({})).map(s => s.startsAt)).toEqual(vacio)
    expect(await mesasLibres(iso(20))).toEqual([])
  })

  it('y RECEPCIÓN guarda en una de esas horas llenas: 201', async () => {
    await mesas([4, 4])
    await reservar(4)
    await reservar(4)
    expect((await recepcion(4)).status).toBe(201)
    expect((await recepcion(40)).status).toBe(201)
    expect(await cuantas()).toBe(4)
  })

  it('mover y agrandar una reserva tampoco topa al personal', async () => {
    await mesas([4])
    await reservar(4)
    const otra = await fila(await reservar(4, h(12)))
    const context = { writeOrigin: 'DASHBOARD' } as const
    await reservas.updateReservation(venueId, otra.id, { startsAt: h(20), endsAt: h(21), duration: 60 }, context, 'x')
    expect((await reservas.updateReservation(venueId, otra.id, { partySize: 40 }, context, 'x')).partySize).toBe(40)
  })

  it('al editar una reserva, su propia mesa sale libre', async () => {
    const [a] = await mesas([4])
    const suya = await recepcion(4, h(20), { tableId: a.id })
    expect(await mesasLibres(iso(20), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(20), { partySize: '4', reservationId: suya.body.id })).toEqual([a.id])
  })

  it('una mesa que no dice para cuántas personas es sigue en la lista mientras nadie la tenga puesta, como hoy', async () => {
    const [cuatro, sinDecir] = [...(await mesas([4])), ...(await mesas([0]))]
    expect(await mesasLibres(iso(20))).toEqual([cuatro.id, sinDecir.id])
    expect(await mesasLibres(iso(20), { tableId: sinDecir.id })).toEqual([sinDecir.id])
    await recepcion(2, h(20), { tableId: sinDecir.id })
    expect(await mesasLibres(iso(20), { tableId: sinDecir.id })).toBeNull()
  })
})

/** Auditoría del código r1 #1 y #4: la cuenta sólo veía las reservas sin producto, y el POS obliga a RECEPCIÓN a elegir un servicio. */
describe('el DUEÑO bloquea un rato en su calendario de Google (r8 #3)', () => {
  const bloquear = async (startsAt: Date, endsAt: Date, otros = 0) => {
    const cuenta = { googleAccountEmail: 'x@test.mx', googleAccountSub: 'x', selectedCalendarId: 'x', selectedCalendarSummary: 'x' }
    const { id } = await prisma.googleCalendarConnection.create({
      data: { venueId, scope: 'VENUE', ...cuenta, selectedCalendarTimeZone: 'UTC', refreshTokenCiphertext: Buffer.from('x') },
    })
    const suyo = () => ({ googleConnectionId: id, venueId, externalCalendarId: 'x', externalEventId: `e-${RUN}-${++n}` })
    await prisma.externalBusyBlock.createMany({
      data: [
        ...Array.from({ length: otros }, (_, i) => ({ ...suyo(), startsAt: new Date(h(1).getTime() + i * 1000), endsAt: h(2) })),
        { ...suyo(), startsAt, endsAt },
      ],
    })
  }
  afterEach(() => prisma.googleCalendarConnection.deleteMany({ where: { venueId } }))

  it('nadie recibe una mesa que se le cruza: ni la que reserva, ni la que cambia de hora, ni le sale a RECEPCIÓN', async () => {
    const [a] = await mesas([4])
    await ajustes({ tableDurationMin: null }) // un grupo de 4 se queda dos horas
    const suya = (await recepcion(4, h(12), { tableId: a.id })).body // apuntada por una hora
    await bloquear(h(20), h(21))
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.id } }) })
    const deLaPagina = await horas(4)
    const deSuLiga = await liga.horas()
    expect([iso(18), iso(18, 15), iso(19), iso(20, 45), iso(21)].map(x => deLaPagina.includes(x))).toEqual([
      true,
      false,
      false,
      false,
      true,
    ])
    expect([iso(18), iso(18, 15), iso(19), iso(20, 45), iso(21)].map(x => deSuLiga.includes(x))).toEqual([true, false, false, false, true])
    expect(motivo(await reservar(4, h(19)))).toEqual(NO_CABE)
    expect(motivo(await liga.apartar(iso(19)))).toEqual(NO_CABE)
    expect(await mesasLibres(iso(19), { partySize: '4' })).toBeNull()
    expect(await mesasLibres(iso(18), { partySize: '4' })).toEqual([a.id])
    // A RECEPCIÓN no se le topa: apunta una hora, antes del evento
    expect(await mesasLibres(iso(19))).toEqual([]) // el POS conserva la hora, sin mesa que ofrecer
    expect((await recepcion(4, h(19))).status).toBe(201)
  })

  it('la mesa dura 30 minutos: a RECEPCIÓN le salen justo las horas que se dejan guardar con lo que ella apunta (r11 #4)', async () => {
    const [a] = await mesas([4])
    await ajustes({ tableDurationMin: 30 })
    await bloquear(h(20), h(21))
    const deLaPagina = await horas(4)
    expect([iso(19, 30), iso(19, 45)].map(x => deLaPagina.includes(x))).toEqual([true, false])
    // Una hora a las 19:30 se cruza con el bloqueo: guardarla la rechaza, así que no sale. Media hora sí.
    for (const query of [{ partySize: '4' }, {}]) {
      expect(await mesasLibres(iso(19), query)).toEqual([a.id])
      expect(await mesasLibres(iso(19, 30), query)).toBeNull()
      expect(await mesasLibres(iso(19, 30), { ...query, duration: '30' })).toEqual([a.id])
    }
    await expect(recepcion(4, h(19, 30))).rejects.toThrow('bloqueado por un evento de calendario externo')
    expect((await recepcion(4, h(19, 30), { duration: 30, endsAt: h(20) })).status).toBe(201)
  })

  it('un evento sin duración (empieza y acaba a las 20:30) cuenta igual para la página, RECEPCIÓN y «Cambiar horario» (r11 #5)', async () => {
    const [a] = await mesas([4])
    await ajustes({ tableDurationMin: null }) // un grupo de 4 se queda dos horas
    const suya = (await recepcion(4, h(12), { tableId: a.id })).body
    await bloquear(h(20, 30), h(20, 30))
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.id } }) })
    const [deLaPagina, deSuLiga] = [await horas(4), await liga.horas()]
    for (const [x, sale] of [
      [iso(18, 30), true],
      [iso(19), false],
      [iso(20, 30), true],
    ] as const) {
      expect([deLaPagina.includes(x), deSuLiga.includes(x)]).toEqual([sale, sale])
      expect(await mesasLibres(x, { partySize: '4' })).toEqual(sale ? [a.id] : null)
    }
    expect(motivo(await liga.apartar(iso(19)))).toEqual(NO_CABE)
  })

  it('con miles de eventos antes en su calendario, el de las 20:00 también cuenta para el personal (r9 #5, r10 #6)', async () => {
    await mesas([4])
    await ajustes({ tableDurationMin: null })
    await bloquear(h(20), h(21), 5_000)
    expect(await mesasLibres(iso(19), { partySize: '4' })).toBeNull()
  })

  it('lo bloquea mientras ella tiene su hora apartada: al confirmar ya no queda', async () => {
    await mesas([4])
    await ajustes({ tableDurationMin: null })
    const suya = await recepcion(4, h(12))
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } }) })
    const { holdId } = (await liga.apartar(iso(19))).body
    await bloquear(h(20), h(21))
    expect(motivo(await liga.mover(iso(19), holdId))).toEqual(NO_CABE)
  })
})

describe('una reserva de mesa guardada con un servicio sigue siendo de mesa', () => {
  const laLiga = async (id: string) => cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id } }) })

  it('RECEPCIÓN la apunta en el POS con un servicio de los de antes (`SERVICE`) y sin mesa: la página ya no ofrece ese lugar', async () => {
    const [a] = await mesas([4])
    const reservacion = await producto('SERVICE')
    expect((await ficha()).tableBooking).toEqual({ maxPartySize: 4 })
    expect(await mesasLibres(iso(20), { productId: reservacion.id })).toEqual([a.id])
    await recepcion(4, h(20), { productId: reservacion.id })
    expect(await horas(4)).not.toContain(iso(20))
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    expect(await mesasLibres(iso(20), { productId: reservacion.id })).toEqual([])
    expect((await reservar(4, h(21))).status).toBe(201)
  })

  it('RECEPCIÓN le pone un servicio a la que llegó en línea: conserva su lugar, y su liga se topa con las mesas como antes', async () => {
    await mesas([4])
    const suya = await reservar(4)
    const reservacion = await producto('SERVICE')
    await reservas.updateReservation(venueId, (await fila(suya)).id, { productId: reservacion.id }, { writeOrigin: 'DASHBOARD' }, 'x')
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    expect((await reservar(4, h(12))).status).toBe(201)
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([salen.includes(iso(12)), salen.includes(iso(18))]).toEqual([false, true])
    expect(motivo(await liga.apartar(iso(12)))).toEqual(NO_CABE)
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
  })

  it('el DUEÑO apaga la cita «Reservación» para ofrecer mesas: lo que ya estaba apuntado con ella cuenta y se cambia como mesa', async () => {
    await mesas([4, 4])
    const cita = await producto('APPOINTMENTS_SERVICE')
    await recepcion(4, h(20), { productId: cita.id })
    const suya = await recepcion(4, h(12), { productId: cita.id })
    await prisma.product.update({ where: { id: cita.id }, data: { active: false } })
    const liga = await laLiga(suya.body.id)
    // Queda una mesa a las 20:00: ya no la topa la regla de las citas (una a la vez)
    expect(await liga.horas()).toContain(iso(20))
    expect((await reservar(4)).status).toBe(201)
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    expect(await liga.horas()).not.toContain(iso(20))
    expect(motivo(await liga.apartar(iso(20)))).toEqual(NO_CABE)
  })

  it('… y sin apartado no se mueve, como cualquier mesa (auditoría del código r2 #1)', async () => {
    await mesas([4])
    const cita = await producto('APPOINTMENTS_SERVICE')
    const suya = await recepcion(4, h(12), { productId: cita.id })
    await prisma.product.update({ where: { id: cita.id }, data: { active: false } })
    await reservar(4) // la única mesa, a las 20:00
    const liga = await laLiga(suya.body.id)
    expect((await liga.mover(iso(20))).status).toBe(400)
    expect((await fila(suya)).startsAt).toEqual(h(12))
  })

  it('… y si el DUEÑO empieza a vender una clase, vuelve a ser cita: lo que su liga ofrece se aparta y se guarda (r4 D)', async () => {
    await mesas([4])
    const cita = await producto('APPOINTMENTS_SERVICE')
    const corta = { productId: cita.id, endsAt: h(12, 30), duration: 30 }
    const suya = await recepcion(4, h(12), corta)
    await prisma.product.update({ where: { id: cita.id }, data: { active: false } })
    await producto('CLASS')
    const liga = await laLiga(suya.body.id)
    const ultima = (await liga.horas()).at(-1)!
    expect(ultima).toBe(iso(22, 30)) // termina a la hora de cerrar, como cualquier cita
    const ap = await liga.apartar(ultima)
    expect(ap.status).toBe(201)
    expect((await liga.mover(ultima, ap.body.holdId)).status).toBe(200)
  })

  it('un hotel con restaurante pausa una de sus dos citas: la que ya estaba apuntada sigue siendo cita y no se encima con la otra (r2 #2)', async () => {
    await mesas([4, 4])
    const [masaje, cata] = [await producto('APPOINTMENTS_SERVICE'), await producto('APPOINTMENTS_SERVICE')]
    const suya = await recepcion(2, h(12), { productId: masaje.id })
    await recepcion(2, h(20), { productId: cata.id })
    await prisma.product.update({ where: { id: masaje.id }, data: { active: false } })
    const liga = await laLiga(suya.body.id)
    const salen = await liga.horas()
    expect([salen.includes(iso(18)), salen.includes(iso(20))]).toEqual([true, false])
    expect((await liga.apartar(iso(20))).status).toBe(409)
  })

  it('… y si a la hora nueva su mesa ya es de otro grupo, la suelta y se mueve: no le enseña el folio ajeno (r5 #6)', async () => {
    const [a] = await mesas([4, 4])
    const [masaje] = [await producto('APPOINTMENTS_SERVICE'), await producto('APPOINTMENTS_SERVICE')]
    const suya = await recepcion(2, h(12), { productId: masaje.id, tableId: a.id })
    await recepcion(2, h(20), { tableId: a.id })
    await prisma.product.update({ where: { id: masaje.id }, data: { active: false } })
    const liga = await laLiga(suya.body.id)
    expect(await liga.horas()).toContain(iso(20))
    const ap = await liga.apartar(iso(20))
    expect((await liga.mover(iso(20), ap.body.holdId)).status).toBe(200)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } })).tableId).toBeNull()
    expect(bitacoraDelCambio(suya.body.id).mesaQuitada).toBe(a.id)
  })

  it('… y también la suelta si es la única donde cabe un grupo que reservó sin mesa puesta (r6 #3)', async () => {
    const [a] = await mesas([4, 2])
    const masaje = await producto('APPOINTMENTS_SERVICE')
    const suya = await recepcion(1, h(17), { productId: masaje.id, tableId: a.id })
    await recepcion(4, h(20))
    const liga = await laLiga(suya.body.id)
    const aLas = async (hora: string) => {
      const ap = await liga.apartar(hora)
      expect((await liga.mover(hora, ap.body.holdId)).status).toBe(200)
      return (await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } })).tableId
    }
    expect(await aLas(iso(18))).toBe(a.id) // a esa hora nadie la necesita
    expect(await aLas(iso(20))).toBeNull()
  })

  it('… y sigue ocupando su mesa si después el DUEÑO empieza a vender una clase (ronda de dirección)', async () => {
    await mesas([4])
    const cita = await producto('APPOINTMENTS_SERVICE')
    await recepcion(4, h(20), { productId: cita.id }) // «Sin mesa», la única del salón
    await prisma.product.update({ where: { id: cita.id }, data: { active: false } })
    const suya = await reservar(4, h(12))
    await producto('CLASS')
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([salen.includes(iso(18)), salen.includes(iso(20))]).toEqual([true, false])
    expect(motivo(await liga.apartar(iso(20)))).toEqual(NO_CABE)
  })

  it('una petición armada a mano con un platillo tampoco se salta el tope', async () => {
    await mesas([4])
    const platillo = await producto('FOOD_AND_BEV')
    expect((await reservar(4, h(20), { productId: platillo.id })).status).toBe(201)
    expect(motivo(await reservar(4, h(20), { productId: platillo.id }))).toEqual(NO_CABE)
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
  })
})

describe('la CLIENTA cambia su horario desde la liga', () => {
  it('a una hora llena: no sale, no se aparta y sin apartado no se mueve', async () => {
    await mesas([4])
    await reservar(4)
    const suya = await reservar(4, h(12))
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([iso(12), iso(18), iso(20)].map(x => salen.includes(x))).toEqual([true, true, false])
    expect(motivo(await liga.apartar(iso(20)))).toEqual(NO_CABE)
    expect((await liga.mover(iso(20))).status).toBe(400)
    expect((await fila(suya)).startsAt).toEqual(h(12))
  })

  it('a una hora con lugar: se mueve, también encima de su propio rato', async () => {
    await mesas([4])
    const suya = await reservar(4)
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(20, 30))
    expect(ap.status).toBe(201)
    expect((await liga.mover(iso(20, 30), ap.body.holdId)).status).toBe(200)
    expect((await fila(suya)).startsAt).toEqual(h(20, 30))
  })

  it('conserva la mesa que le puso RECEPCIÓN si está libre', async () => {
    const [a] = await mesas([4, 4])
    const suya = await reservar(4)
    await ponerMesa(suya, a.id)
    await reservar(4, h(18))
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
    const { id, tableId, startsAt } = await fila(suya)
    expect([tableId, startsAt]).toEqual([a.id, h(18)])
    expect(bitacoraDelCambio(id)).toMatchObject({ origin: 'PUBLIC' })
    expect(bitacoraDelCambio(id)).not.toHaveProperty('mesaQuitada')
  })

  it('si su mesa ya la tiene otro grupo a esa hora, la suelta, se mueve y queda anotado cuál se le quitó', async () => {
    const [a] = await mesas([4, 4])
    const suya = await reservar(4)
    await ponerMesa(suya, a.id)
    await recepcion(4, h(18), { tableId: a.id })
    const liga = cambiar(suya)
    expect(await liga.horas()).toContain(iso(18)) // la mesa puesta no decide si la hora sale
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
    const { id, tableId, startsAt } = await fila(suya)
    expect([tableId, startsAt]).toEqual([null, h(18)])
    expect(bitacoraDelCambio(id).mesaQuitada).toBe(a.id)
  })

  it('RECEPCIÓN sentó a 6 en una mesa de 4: al cambiarse la suelta, porque si no le quita la suya a otro grupo (r3 #10)', async () => {
    const [cuatro] = await mesas([4, 6])
    const suya = await reservar(6)
    await ponerMesa(suya, cuatro.id)
    await reservar(4, h(18))
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
    expect((await fila(suya)).tableId).toBeNull()
  })

  it('un negocio sólo con «Máximo por horario»: la misma cuenta', async () => {
    await ajustes({ pacingMaxPerSlot: 1 })
    await reservar(4)
    const suya = await reservar(4, h(12))
    const liga = cambiar(suya)
    const salen = await liga.horas()
    expect([iso(12), iso(18), iso(20)].map(x => salen.includes(x))).toEqual([true, true, false])
    expect(motivo(await liga.apartar(iso(20)))).toEqual(NO_CABE)
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
  })

  it('con máximo 2 y sin mesas caben dos: ya no la topa la regla de las citas (una a la vez)', async () => {
    await ajustes({ pacingMaxPerSlot: 2 })
    await reservar(4)
    const suya = await reservar(4, h(12))
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(20))
    expect((await liga.mover(iso(20), ap.body.holdId)).status).toBe(200)
  })

  it('el grupo de 12 que apuntó RECEPCIÓN, aunque tenga una mesa puesta, no se cambia solo', async () => {
    const [a] = await mesas([4, 4, 6])
    const suya = await recepcion(12, h(20), { tableId: a.id })
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } }) })
    expect(await liga.horas()).toEqual([])
    expect(motivo(await liga.apartar(iso(18)))).toEqual(NO_CABE)
  })

  it('se la ganan entre apartar y mover: 409 y su reserva queda como estaba', async () => {
    const [a] = await mesas([4])
    const suya = await reservar(4, h(12))
    await ponerMesa(suya, a.id)
    const liga = cambiar(suya)
    const ap = await liga.apartar(iso(20))
    expect(ap.status).toBe(201)
    expect((await reservar(4)).status).toBe(201)
    expect(motivo(await liga.mover(iso(20), ap.body.holdId))).toEqual(NO_CABE)
    const { tableId, startsAt } = await fila(suya)
    expect([tableId, startsAt]).toEqual([a.id, h(12)])
  })

  it('un negocio que dejó de recibir reservas de mesa en línea (ya vende una clase): la liga sigue funcionando', async () => {
    await mesas([4])
    const suya = await reservar(4, h(12))
    await producto('CLASS')
    const liga = cambiar(suya)
    expect(await liga.horas()).toContain(iso(18))
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
  })

  it('sin mesas ni máximo, como hoy: la hora sale y se mueve', async () => {
    const suya = await recepcion(4, h(12))
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } }) })
    expect(await liga.horas()).toContain(iso(18))
    const ap = await liga.apartar(iso(18))
    expect((await liga.mover(iso(18), ap.body.holdId)).status).toBe(200)
  })
})

describe('un hotel con restaurante que también da masajes (hz:dfe25992:D41)', () => {
  const salonLleno = async () => {
    await prisma.venue.update({ where: { id: venueId }, data: { type: 'HOTEL_RESTAURANT' } })
    const [a, b] = await mesas([4, 4])
    for (const mesa of [a, b]) expect((await recepcion(4, h(20), { tableId: mesa.id })).status).toBe(201)
    return { a, masaje: await producto('APPOINTMENTS_SERVICE') }
  }
  /** Las horas de un servicio en la página de reservas. */
  const enLaPagina = async (productId: string, personas = 1): Promise<string[]> => {
    const r = await publica('get', `/availability?date=${dia}&duration=60&type=appointment&productId=${productId}&partySize=${personas}`)
    expect(r.status).toBe(200)
    return r.body.slots.map((s: any) => s.startsAt)
  }

  it('🔴 con todas las mesas asignadas, el masaje sale a esa hora sin mesa que ponerle, y se guarda', async () => {
    const { a, masaje } = await salonLleno()
    expect(await mesasLibres(iso(20), { productId: masaje.id, partySize: '1' })).toEqual([])
    expect(await enLaPagina(masaje.id)).toContain(iso(20))
    // Pedir ESA mesa sí la mira, y una mesa para comer sigue sin caber.
    expect(await mesasLibres(iso(20), { productId: masaje.id, partySize: '1', tableId: a.id })).toBeNull()
    expect(await mesasLibres(iso(20), { partySize: '1' })).toBeNull()
    expect((await recepcion(1, h(20), { productId: masaje.id })).status).toBe(201)
    // Ya hay un masaje: con uno a la vez, la hora deja de salir por el masaje y no por las mesas.
    expect(await mesasLibres(iso(20), { productId: masaje.id, partySize: '1' })).toBeNull()
    expect(await enLaPagina(masaje.id)).not.toContain(iso(20))
  })

  it('🔴 un masaje para más personas de las que caben en una mesa también ve sus horas', async () => {
    const { masaje } = await salonLleno()
    expect(await mesasLibres(iso(18), { productId: masaje.id, partySize: '5' })).toEqual([])
  })

  it('🔴 quien aparta otra hora para su MESA no le quita la hora a un masaje: sale, se aparta y se guarda', async () => {
    const { masaje } = await salonLleno()
    const comida = await recepcion(2, h(12))
    const { cancelSecret } = await prisma.reservation.findUniqueOrThrow({ where: { id: comida.body.id } })
    expect((await cambiar({ body: { cancelSecret } }).apartar(iso(18))).status).toBe(201)
    expect(await enLaPagina(masaje.id)).toContain(iso(18))
    expect(await mesasLibres(iso(18), { productId: masaje.id, partySize: '1' })).toHaveLength(2)
    const pide = { startsAt: iso(18), endsAt: iso(19), partySize: 1, productIds: [masaje.id] }
    const apartado = await publica('post', '/reservations/hold').send(pide)
    expect(apartado.status).toBe(201)
    // El apartado de un masaje sí ocupa el lugar de otro.
    expect(await enLaPagina(masaje.id)).not.toContain(iso(18))
    expect((await publica('post', '/reservations/hold').send(pide)).status).toBe(409)
    await prisma.slotHold.delete({ where: { id: apartado.body.holdId } })
    expect((await reservar(1, h(18), { productId: masaje.id })).status).toBe(201)
  })

  it('quien aparta otra hora para su MASAJE sí la ocupa', async () => {
    const { masaje } = await salonLleno()
    const suyo = await recepcion(1, h(12), { productId: masaje.id })
    const { cancelSecret } = await prisma.reservation.findUniqueOrThrow({ where: { id: suyo.body.id } })
    expect((await cambiar({ body: { cancelSecret } }).apartar(iso(18))).status).toBe(201)
    expect(await enLaPagina(masaje.id)).not.toContain(iso(18))
  })

  it.each([
    ['primero', 0],
    ['después', 1],
  ])('… también si su reserva trae otro servicio y el masaje va %s (auditoría del código r1)', async (_, lugar) => {
    const { masaje } = await salonLleno()
    const deAntes = await producto('SERVICE')
    const productIds = [deAntes.id]
    productIds.splice(lugar, 0, masaje.id)
    await prisma.product.update({ where: { id: masaje.id }, data: { bufferAfterMin: 30 } })
    const suya = await recepcion(1, h(12), { productId: productIds[0], productIds })
    const { cancelSecret, ...guardada } = await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } })
    expect([guardada.productId, guardada.productIds]).toEqual([productIds[0], productIds])
    expect((await cambiar({ body: { cancelSecret } }).apartar(iso(17))).status).toBe(201)
    const [apartado] = await prisma.slotHold.findMany({ where: { venueId } })
    const salen = await enLaPagina(masaje.id)
    expect(salen).not.toContain(iso(17))
    expect(salen).not.toContain(apartado.endsAt.toISOString()) // la preparación del masaje también ocupa
    const pide = { startsAt: iso(17), endsAt: iso(18), partySize: 1, productIds: [masaje.id] }
    expect((await publica('post', '/reservations/hold').send(pide)).status).toBe(409)
  })

  it('una MESA que RECEPCIÓN apuntó en el POS con un servicio de los de antes tampoco le quita la hora a un masaje', async () => {
    const { masaje } = await salonLleno()
    const comida = await recepcion(2, h(12), { productId: (await producto('SERVICE')).id })
    const { cancelSecret } = await prisma.reservation.findUniqueOrThrow({ where: { id: comida.body.id } })
    expect((await cambiar({ body: { cancelSecret } }).apartar(iso(18))).status).toBe(201)
    expect(await enLaPagina(masaje.id)).toContain(iso(18))
  })

  it('en una estética las estaciones sí son de sus citas: con todas asignadas la hora no sale, como siempre', async () => {
    await prisma.venue.update({ where: { id: venueId }, data: { type: 'SALON' } })
    await ajustes({ pacingMaxPerSlot: 5 })
    const [estacion] = await mesas([1])
    const corte = await producto('APPOINTMENTS_SERVICE')
    await recepcion(1, h(20), { productId: corte.id, tableId: estacion.id })
    expect(await mesasLibres(iso(20), { productId: corte.id, partySize: '1' })).toBeNull()
    expect(await mesasLibres(iso(18), { productId: corte.id, partySize: '1' })).toEqual([estacion.id])
  })
})

describe('lo que no es de mesa sigue igual', () => {
  it('r2 #4: una estética con «estaciones» conserva su tope de citas al cambiar de horario', async () => {
    await prisma.venue.update({ where: { id: venueId }, data: { type: 'SALON' } })
    await mesas([1, 1, 1])
    const servicio = await producto('APPOINTMENTS_SERVICE')
    await recepcion(1, h(20), { productId: servicio.id })
    const sofia = await recepcion(1, h(12)) // RECEPCIÓN la apuntó sin servicio
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: sofia.body.id } }) })
    const r = await liga.apartar(iso(20))
    expect(motivo(r)).toEqual([409, undefined, 'Este horario ya no está disponible. Por favor elige otro horario.'])
  })

  it('una estética con «estaciones»: ni `tableBooking`, ni tope de mesas al guardar sin servicio, y su mesa en conflicto como hoy', async () => {
    await prisma.venue.update({ where: { id: venueId }, data: { type: 'SALON' } })
    const [estacion] = await mesas([1])
    expect((await ficha()).tableBooking).toBeUndefined()
    expect((await reservar(1)).status).toBe(201)
    expect((await reservar(1)).status).toBe(201)
    // En su panel, una estación sigue libre mientras nadie la tenga puesta
    expect(await mesasLibres(iso(20), { partySize: '1' })).toEqual([estacion.id])
    const suya = await recepcion(1, h(12), { tableId: estacion.id })
    const otra = await recepcion(1, h(18), { tableId: estacion.id })
    const liga = cambiar({ body: await prisma.reservation.findUniqueOrThrow({ where: { id: suya.body.id } }) })
    const ap = await liga.apartar(iso(18))
    const r = await liga.mover(iso(18), ap.body.holdId)
    expect([r.status, r.body.message]).toEqual([409, `Mesa tiene conflicto con reservación ${otra.body.confirmationCode}`])
  })
})

describe('un evento activo («Cena maridaje»), que ya no se reserva en línea (hz:bea1acdf:D4)', () => {
  it('no le quita a la página las mesas, y RECEPCIÓN lo apunta sin tope', async () => {
    await mesas([2])
    const evento = await producto('EVENT')
    expect((await ficha()).tableBooking).toEqual({ maxPartySize: 2 })
    expect(await horas(2)).toContain(iso(20))
    const deOcho = () => recepcion(8, h(20), { productId: evento.id })
    expect([(await deOcho()).status, (await deOcho()).status]).toEqual([201, 201])
  })

  it('el grupo que apuntó RECEPCIÓN ocupa una mesa, como cualquier otro; en «Salón privado», sólo ésa', async () => {
    const [, privado] = await mesas([4, 4])
    const evento = await producto('EVENT')
    const suyo = await recepcion(4, h(20), { productId: evento.id })
    expect((await reservar(4)).status).toBe(201)
    expect(await horas(4)).not.toContain(iso(20))
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
    // Lo que ve RECEPCIÓN de las que faltan de poner cuenta lo mismo
    const { sinMesa } = await reservas.mesasReservadas(venueId, { startsAt: h(20), duration: 60 })
    expect(sinMesa.reservas).toBe(2)
    await prisma.reservation.update({ where: { id: suyo.body.id }, data: { tableId: privado.id } })
    expect(motivo(await reservar(4))).toEqual(NO_CABE)
  })

  it('RECEPCIÓN ve las horas del evento por el cupo del evento, aunque el salón esté lleno; y la mesa que ya es de un grupo no le sale libre', async () => {
    await mesas([4])
    const evento = await producto('EVENT')
    const paraElEvento = { productId: evento.id, partySize: '4' }
    expect(await mesasLibres(iso(20), paraElEvento)).toHaveLength(1)
    expect((await reservar(4)).status).toBe(201)
    expect(await mesasLibres(iso(20), paraElEvento)).toEqual([])
    expect(await mesasLibres(iso(20), { partySize: '4' })).toBeNull() // para una mesa, en cambio, ya no
    // Apagado el evento, con él se apunta una mesa: lo mismo que con cualquier servicio que el DUEÑO apagó
    await prisma.product.update({ where: { id: evento.id }, data: { active: false } })
    expect(await mesasLibres(iso(20), paraElEvento)).toBeNull()
  })
})

describe('el demo en vivo de avoqado.io', () => {
  it('su reserva simulada no se topa con las mesas: va como de la página, pero no hay clienta detrás', async () => {
    const simulada = () =>
      reservas.createReservation(
        venueId,
        { startsAt: h(20), endsAt: h(20, 45), duration: 45, channel: 'WEB', guestName: 'Demo', guestPhone: '5512345678', partySize: 1 },
        { writeOrigin: 'PUBLIC', skipCustomerApprovalGate: true },
      )
    expect((await simulada()).status).toBe('CONFIRMED')
    // El visitante da de alta su propio servicio antes de simular la reserva
    await producto('APPOINTMENTS_SERVICE')
    expect((await simulada()).status).toBe('CONFIRMED')
  })
})

describe('los datos de los Ajustes del panel', () => {
  const enLinea = async () => {
    const res = { json: jest.fn() }
    await panel.getSettings({ params: { venueId } } as any, res as any, jest.fn())
    return res.json.mock.calls[0][0].mesasEnLinea
  }

  it('cuántas mesas cuentan, cuántos lugares suman, cuántas no dicen para cuántas son y si ofrece servicios', async () => {
    await mesas([2, 4, 6, 0])
    await mesas([8], { active: false })
    await mesas([8], { isTabSlot: true })
    expect(await enLinea()).toEqual({ mesas: 3, lugares: 12, sinPersonas: 1, ofreceServicios: false })
    await producto('CLASS')
    expect((await enLinea()).ofreceServicios).toBe(true)
  })

  it('otro giro no los trae', async () => {
    await mesas([2])
    await prisma.venue.update({ where: { id: venueId }, data: { type: 'SALON' } })
    expect(await enLinea()).toBeUndefined()
  })
})
