/**
 * El mapa de lugares de una clase, contra Postgres de verdad (hz:02940462).
 * D1: el personal cambia a una persona de lugar en la misma clase, sin tocar su reserva y sin que dos queden en el mismo.
 * D2: si la dueña quita lugares, las clases ya programadas no ofrecen más personas que lugares (en línea y por pase).
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { buildSessionPublication } from '@/services/aggregators/core/sessionSync.service'
import { getClassSessionSlots } from '@/services/dashboard/reservationAvailability.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { cambiarLugarEnLaClase } from '@/services/reservation/cambiarLugar.service'
import { resolveLegacyCatalogActor } from '@/services/master-catalog/catalogGovernance.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn(async () => true) }) }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))

const RUN = `mapa-${Date.now()}-${process.pid}`
const EMPIEZA = new Date(Date.now() + 3 * 24 * 3600e3)
EMPIEZA.setUTCHours(18, 0, 0, 0) // mediodía en la Ciudad de México
const TERMINA = new Date(EMPIEZA.getTime() + 3600e3)
/** `n` lugares: ids «0-0», «0-1»…; se ven como «1», «2»… */
const mapa = (n: number) => ({
  rows: 1,
  cols: 10,
  spots: Array.from({ length: n }, (_, i) => ({ id: `0-${i}`, row: 0, col: i, label: `${i + 1}`, enabled: true })),
})

let orgId: string
let venueId: string
let slug: string
let staffId: string
let producto: string
let clase: string

const ponMapa = (n: number | null) =>
  prisma.product.update({ where: { id: producto }, data: { layoutConfig: n === null ? Prisma.DbNull : mapa(n) } })
const nuevaClase = async (capacity: number, startsAt = EMPIEZA) =>
  (
    await prisma.classSession.create({
      data: { venueId, productId: producto, startsAt, endsAt: new Date(startsAt.getTime() + 3600e3), duration: 60, capacity },
    })
  ).id
const persona = (guestName: string, spotIds: string[], extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
  prisma.reservation.create({
    data: {
      venueId,
      classSessionId: clase,
      productId: producto,
      startsAt: EMPIEZA,
      endsAt: TERMINA,
      blockedEndsAt: TERMINA,
      duration: 60,
      status: 'CONFIRMED',
      confirmationCode: randomUUID().slice(0, 12),
      guestName,
      partySize: spotIds.length || 1,
      spotIds,
      ...extra,
    },
  })
const cambiar = (reservationId: string, spotIds: string[], previousSpotIds?: string[]) =>
  cambiarLugarEnLaClase({ venueId, reservationId, spotIds, previousSpotIds, staffId })
const lugaresDe = async (id: string) => (await prisma.reservation.findUniqueOrThrow({ where: { id } })).spotIds
const bitacora = (entityId: string) => prisma.activityLog.findMany({ where: { venueId, entityId, action: 'RESERVATION_SPOT_CHANGED' } })
const reservarEnLinea = (extra: { spotIds?: string[]; partySize?: number; classSessionId?: string }) =>
  createClassReservation(venueId, { classSessionId: clase, guestName: 'En línea', guestPhone: '5512345678', ...extra }, {}, false)

beforeAll(async () => {
  slug = `itest-${RUN}`
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@test.com`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: RUN,
        slug,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL',
      },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `staff-${RUN}@test.com`, firstName: 'Recepción', lastName: 'X' } })).id
  await prisma.reservationSettings.create({ data: { venueId, publicBookingEnabled: true, googleCalendarPushEnabled: false } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `c-${RUN}` } })).id
  producto = (await prisma.product.create({ data: { venueId, sku: RUN, name: 'Reformer', type: 'CLASS', categoryId, price: 200 } })).id
})
beforeEach(async () => {
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await ponMapa(6)
  clase = await nuevaClase(6)
})
afterAll(async () => {
  if (!venueId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.aggregatorConnection.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.reservationSettings.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.staff.delete({ where: { id: staffId } })
  await prisma.organization.delete({ where: { id: orgId } })
})

describe('D1 · cambiar de lugar en la misma clase', () => {
  it('es la misma reserva: sólo cambia el lugar, y queda quién lo hizo', async () => {
    const antes = await persona('Ana', ['0-0'], {
      status: 'CHECKED_IN',
      checkedInAt: new Date(),
      depositAmount: 200,
      depositStatus: 'PAID',
    })
    await expect(cambiar(antes.id, ['0-4'], ['0-0'])).resolves.toEqual({ id: antes.id, spotIds: ['0-4'], previousSpotIds: ['0-0'] })

    const despues = await prisma.reservation.findUniqueOrThrow({ where: { id: antes.id } })
    expect(despues).toEqual({ ...antes, spotIds: ['0-4'], updatedAt: despues.updatedAt })
    expect(await bitacora(antes.id)).toMatchObject([{ staffId, data: { from: ['1'], to: ['5'] } }])
  })

  it('repetirlo tras perder la respuesta es «listo» y no deja otra entrada', async () => {
    const { id } = await persona('Ana', ['0-0'])
    await cambiar(id, ['0-4'], ['0-0'])
    await expect(cambiar(id, ['0-4'], ['0-0'])).resolves.toMatchObject({ spotIds: ['0-4'] })
    expect(await bitacora(id)).toHaveLength(1)
  })

  it('🔴 si otra persona ya se lo cambió, no lo pisa', async () => {
    const { id } = await persona('Ana', ['0-0'])
    await cambiar(id, ['0-4'], ['0-0'])
    await expect(cambiar(id, ['0-5'], ['0-0'])).rejects.toMatchObject({ code: 'SPOTS_CHANGED', details: { spotIds: ['0-4'] } })
    expect(await lugaresDe(id)).toEqual(['0-4'])
  })

  it('🔴 dos personas al mismo lugar al mismo tiempo: sólo una lo gana', async () => {
    const [ana, eva] = [await persona('Ana', ['0-0']), await persona('Eva', ['0-1'])]
    const r = await Promise.allSettled([cambiar(ana.id, ['0-5'], ['0-0']), cambiar(eva.id, ['0-5'], ['0-1'])])
    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(r.find(x => x.status === 'rejected')).toMatchObject({
      reason: { code: 'SPOTS_TAKEN', message: 'El lugar 6 ya está ocupado: elige otro.' },
    })
    expect([...(await lugaresDe(ana.id)), ...(await lugaresDe(eva.id))].filter(l => l === '0-5')).toHaveLength(1)
  })

  it('🔴 contra una clienta que lo aparta en línea en ese momento: tampoco quedan dos', async () => {
    const ana = await persona('Ana', ['0-0'])
    await Promise.allSettled([cambiar(ana.id, ['0-5'], ['0-0']), reservarEnLinea({ spotIds: ['0-5'] })])
    const vivas = await prisma.reservation.findMany({ where: { classSessionId: clase, spotIds: { has: '0-5' } } })
    expect(vivas).toHaveLength(1)
  })

  it('le da lugar a quien quedó sin ninguno (la dueña lo quitó, o entró por un pase) y puede conservar uno de dos', async () => {
    const sinLugar = await persona('Pase', [])
    await expect(cambiar(sinLugar.id, ['0-3'], [])).resolves.toMatchObject({ spotIds: ['0-3'] })
    const dos = await persona('Dos', ['0-0', '0-1'])
    await expect(cambiar(dos.id, ['0-1', '0-2'], ['0-0', '0-1'])).resolves.toMatchObject({ spotIds: ['0-1', '0-2'] })
  })

  it('lo que no se puede se dice y no cambia nada', async () => {
    const ana = await persona('Ana', ['0-0'])
    await expect(cambiar(ana.id, ['0-1', '0-2'])).rejects.toMatchObject({ code: 'SPOT_COUNT_MISMATCH' })
    await expect(cambiar(ana.id, ['0-9'])).rejects.toMatchObject({ code: 'SPOTS_TAKEN' })
    await expect(cambiarLugarEnLaClase({ venueId: 'otro', reservationId: ana.id, spotIds: ['0-1'], staffId })).rejects.toMatchObject({
      statusCode: 404,
    })
    const falto = await persona('Faltó', ['0-2'], { status: 'NO_SHOW' })
    await expect(cambiar(falto.id, ['0-3'])).rejects.toMatchObject({ statusCode: 400 })
    const dos = await persona('Dos', ['0-3', '0-4'])
    await expect(cambiar(dos.id, ['0-5', '0-5'])).rejects.toMatchObject({ code: 'SPOT_REPEATED' })
    await ponMapa(null)
    await expect(cambiar(ana.id, ['0-1'])).rejects.toMatchObject({ code: 'CLASS_WITHOUT_MAP' })
    expect(await lugaresDe(ana.id)).toEqual(['0-0'])
  })
})

describe('lo que se cruza con cambiar de lugar (Codex r1)', () => {
  it('🔴 mientras paga en línea no se le cambia: su reintento se reconoce por los lugares que eligió; un anticipo pedido por el personal no estorba', async () => {
    const pagando = await persona('Pagando', ['0-0'], { status: 'PENDING', depositStatus: 'PENDING', depositAmount: 200 })
    await expect(cambiar(pagando.id, ['0-4'], ['0-0'])).rejects.toMatchObject({ code: 'ONLINE_PAYMENT_PENDING' })
    expect(await lugaresDe(pagando.id)).toEqual(['0-0'])
    const pedido = await persona('Anticipo', ['0-1'], { depositStatus: 'PENDING', depositAmount: 100, depositRequestedAt: new Date() })
    await expect(cambiar(pedido.id, ['0-5'], ['0-1'])).resolves.toMatchObject({ spotIds: ['0-5'] })
  })

  it('en línea, el mismo lugar para dos personas se rechaza', async () => {
    await expect(reservarEnLinea({ spotIds: ['0-1', '0-1'] })).rejects.toMatchObject({ code: 'SPOT_REPEATED' })
  })
})

describe('D2 · la dueña quitó lugares con la clase ya programada', () => {
  // Cupo escrito: 6. Eva perdió su lugar (tenía el 6) y Ana conserva el 1. Quedan 4 lugares: 2 libres.
  beforeEach(async () => {
    await persona('Ana', ['0-0'])
    await persona('Eva', ['0-5'])
    await ponMapa(4)
  })
  const dia = EMPIEZA.toISOString().slice(0, 10)

  it('el horario dice los que de verdad quedan, por día y por rango, con el porcentaje en línea', async () => {
    await expect(getClassSessionSlots(venueId, producto, dia, 100)).resolves.toMatchObject([{ capacity: 4, enrolled: 2, remaining: 2 }])
    await expect(getClassSessionSlots(venueId, producto, dia, 50)).resolves.toMatchObject([{ capacity: 2, remaining: 0, available: false }])
    const r = await request(app).get(`/api/v1/public/venues/${slug}/availability?type=class&dateFrom=${dia}&dateTo=${dia}`)
    expect(r.body.slots).toMatchObject([{ capacity: 4, remaining: 2 }])
  })

  it('🔴 en línea no entran más personas que lugares, aunque no elijan ninguno', async () => {
    await expect(reservarEnLinea({ partySize: 3 })).rejects.toMatchObject({ code: 'CLASS_FULL', details: { available: 2 } })
    await reservarEnLinea({ spotIds: ['0-1', '0-2'] })
    await expect(reservarEnLinea({ spotIds: ['0-3'] })).rejects.toMatchObject({ code: 'CLASS_FULL', details: { available: 0 } })
  })

  it('un mapa más grande que el cupo de la clase no le da más cupo', async () => {
    await ponMapa(10)
    await expect(getClassSessionSlots(venueId, producto, dia, 100)).resolves.toMatchObject([{ capacity: 6, remaining: 4 }])
  })

  it('un lugar que ya no está en el mapa regresa al mapa (409), y con el mapa apagado no se guarda ninguno', async () => {
    await expect(reservarEnLinea({ spotIds: ['0-4'] })).rejects.toMatchObject({ code: 'SPOTS_TAKEN', details: { takenSpotIds: ['0-4'] } })
    await ponMapa(null)
    await reservarEnLinea({ spotIds: ['0-1', '0-2'] })
    const nueva = await prisma.reservation.findFirstOrThrow({ where: { classSessionId: clase, guestName: 'En línea' } })
    expect(nueva).toMatchObject({ partySize: 2, spotIds: [] })
  })

  it('en un mapa guardado antes, una casilla fuera de la cuadrícula no se dibuja y no da cupo (Codex r2 #3, r4 #2)', async () => {
    await prisma.product.update({ where: { id: producto }, data: { layoutConfig: { ...mapa(6), cols: 4 } } })
    await expect(getClassSessionSlots(venueId, producto, dia, 100)).resolves.toMatchObject([{ capacity: 4 }])
  })

  it('cambiarse a esa clase: la clienta, con los lugares del mapa; recepción decide con el cupo escrito', async () => {
    await persona('Tres', ['0-1', '0-2', '0-3'])
    const otra = await nuevaClase(6, new Date(EMPIEZA.getTime() + 24 * 3600e3))
    const viene = await persona('Viene', ['0-3'], { classSessionId: otra })
    const mover = (rescheduledBy: string) =>
      rescheduleClassReservation({ venueId, reservationId: viene.id, newClassSessionId: clase, newSpotIds: ['0-3'], rescheduledBy })
    await expect(mover('CUSTOMER')).rejects.toMatchObject({ code: 'CLASS_FULL' })
    await expect(mover(staffId)).rejects.toMatchObject({ code: 'SPOTS_TAKEN' }) // pasa el cupo; el lugar es el que no hay
  })

  it('🔴 a los pases se les publica lo mismo', async () => {
    const conexion = await prisma.aggregatorConnection.create({
      data: { venueId, provider: 'TOTALPASS', status: 'ACTIVE', webhookToken: RUN },
    })
    await prisma.aggregatorProductLink.create({
      data: { venueId, connectionId: conexion.id, productId: producto, externalPlanId: 'plan', active: true },
    })
    await expect(buildSessionPublication(clase, conexion.id)).resolves.toMatchObject({ spots: 2 })
    // Y al guardar el mapa se les dice de todo lo que ya publicaron, también lo que está más allá de sus 14 días (Codex r2 #2, r3 #1).
    const lejana = await nuevaClase(6, new Date(EMPIEZA.getTime() + 21 * 24 * 3600e3))
    for (const classSessionId of [clase, lejana]) {
      const publishedStartsAt = classSessionId === clase ? EMPIEZA : new Date(EMPIEZA.getTime() + 21 * 24 * 3600e3)
      await prisma.aggregatorSessionLink.create({
        data: { connectionId: conexion.id, venueId, classSessionId, externalOccurrenceId: classSessionId, live: true, publishedStartsAt },
      })
    }
    const guardarMapa = (n: number) =>
      updateProduct(venueId, producto, { layoutConfig: mapa(n) } as any, resolveLegacyCatalogActor(staffId, false))
    const avisadas = async () =>
      (await prisma.aggregatorOutbox.findMany({ where: { venueId, operation: 'SYNC_SESSION' } })).map(x => x.classSessionId).sort()
    await guardarMapa(4) // los mismos lugares: nada que decir
    expect(await avisadas()).toEqual([])
    await guardarMapa(3)
    expect(await avisadas()).toEqual([clase, lejana].sort())
  })
})
