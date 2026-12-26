/**
 * hz:fa9494ad:D9 · «Puede que esta cita ya exista». El POS nuevo pide `checkDuplicates`: si ya hay una cita ACTIVA de la misma persona
 * (el mismo cliente o el mismo teléfono, aunque se haya escrito distinto) a la misma hora (al minuto) con los mismos servicios, el
 * SERVIDOR no crea otra y contesta 409 POSSIBLE_DUPLICATE_RESERVATION con la cita que ya existe. Sin la bandera, nada cambia.
 */
import { Prisma, PrismaClient } from '@prisma/client'

jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import prisma from '@/utils/prismaClient'
import { createReservation } from '@/services/dashboard/reservation.dashboard.service'
import { POSSIBLE_DUPLICATE_RESERVATION } from '@/services/reservation/citaIgual'

const fixtureKey = `d9-cita-duplicada-${process.pid}-${Date.now()}`
const inspector = new PrismaClient()
const staffIds: string[] = []
let organizationId: string
let venueId: string
let productA: string
let productB: string
let staffA: string
let customerId: string
let sequence = 0

function nextWindow(durationMin = 60) {
  sequence += 1
  const startsAt = new Date(Date.now() + (48 * 60 + sequence * 180) * 60_000)
  startsAt.setUTCSeconds(0, 0)
  return { startsAt, endsAt: new Date(startsAt.getTime() + durationMin * 60_000) }
}

const conBandera = { writeOrigin: 'DASHBOARD' as const, checkDuplicates: true }

async function errorDe(p: Promise<unknown>) {
  try {
    await p
  } catch (e) {
    return e as { statusCode?: number; code?: string; details?: any; message?: string }
  }
  throw new Error('se esperaba un rechazo')
}

async function cleanup() {
  if (venueId) await prisma.venue.deleteMany({ where: { id: venueId } })
  if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
}

beforeAll(async () => {
  try {
    const organization = await prisma.organization.create({
      data: { name: fixtureKey, slug: fixtureKey, email: `${fixtureKey}@example.test`, phone: '5500000000' },
    })
    organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { organizationId, name: fixtureKey, slug: fixtureKey, timezone: 'UTC' },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({
      data: { venueId, name: `${fixtureKey}-servicios`, slug: `${fixtureKey}-servicios`, availableDays: [] },
    })
    await prisma.reservationSettings.create({
      data: { venueId, minNoticeMin: 0, maxAdvanceDays: 365, capacityMode: 'pacing', googleCalendarPushEnabled: false },
    })
    const servicio = (suffix: string, duration: number) =>
      prisma.product.create({
        data: {
          venueId,
          categoryId: category.id,
          sku: `${fixtureKey}-${suffix}`,
          name: `${fixtureKey}-${suffix}`,
          type: 'APPOINTMENTS_SERVICE',
          duration,
          price: new Prisma.Decimal(500),
          tags: [],
          allergens: [],
        },
      })
    productA = (await servicio('a', 60)).id
    productB = (await servicio('b', 30)).id

    const staff = await prisma.staff.create({
      data: { email: `${fixtureKey}-staff@example.test`, firstName: 'Staff', lastName: fixtureKey, active: true },
    })
    staffA = staff.id
    staffIds.push(staffA)
    const membership = await prisma.staffVenue.create({ data: { venueId, staffId: staffA, role: 'MANAGER', active: true } })
    await prisma.productStaff.createMany({
      data: [productA, productB].map(productId => ({ venueId, productId, staffVenueId: membership.id })),
    })
    const allDay = Object.fromEntries(
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(day => [
        day,
        { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
      ]),
    )
    await prisma.staffSchedule.create({ data: { venueId, staffVenueId: membership.id, weekly: allDay } })

    const customer = await prisma.customer.create({
      data: { venueId, firstName: 'Ana', lastName: 'Prueba', phone: '+525512345678' },
    })
    customerId = customer.id
  } catch (error) {
    await cleanup()
    throw error
  }
})

beforeEach(async () => {
  sequence = 0
  await prisma.reservation.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  try {
    await cleanup()
  } finally {
    await inspector.$disconnect()
  }
})

describe('D9 · Puede que esta cita ya exista', () => {
  it('sin la bandera (panel, POS viejo, MCP), dos citas iguales se crean como hoy', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, { writeOrigin: 'DASHBOARD' })
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, { writeOrigin: 'DASHBOARD' })
    expect(await inspector.reservation.count({ where: { venueId } })).toBe(2)
  })

  it('el mismo cliente, a la misma hora y con el mismo servicio → 409 con la cita que ya existe, sin crear otra', async () => {
    const w = nextWindow()
    const primera = await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)

    const e = await errorDe(createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera))

    expect(e).toMatchObject({ statusCode: 409, code: POSSIBLE_DUPLICATE_RESERVATION })
    expect(e.details?.existing).toMatchObject({ id: primera.id, confirmationCode: primera.confirmationCode, nombre: 'Ana Prueba' })
    expect(await inspector.reservation.count({ where: { venueId } })).toBe(1)
  })

  it('un invitado con el teléfono escrito distinto es la misma persona (A5 #4 de D6)', async () => {
    const w = nextWindow()
    await createReservation(
      venueId,
      { ...w, duration: 60, productId: productA, guestName: 'Luis', guestPhone: '+52 55 8765 4321' },
      conBandera,
    )

    const e = await errorDe(
      createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Luis', guestPhone: '5587654321' }, conBandera),
    )
    expect(e).toMatchObject({ statusCode: 409, code: POSSIBLE_DUPLICATE_RESERVATION })
  })

  it('el teléfono guardado con espacios y escrito junto es la misma persona (Codex r2 #1)', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Eva', guestPhone: '55 2468 1357' }, conBandera)
    const e = await errorDe(
      createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Eva', guestPhone: '5524681357' }, conBandera),
    )
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
  })

  it('con más de una página de citas en el mismo minuto, encuentra la que coincide (Codex r2 #2)', async () => {
    const w = nextWindow()
    const base = await createReservation(
      venueId,
      { ...w, duration: 60, productId: productA, guestName: 'Otra', guestPhone: '5500000000' },
      { writeOrigin: 'DASHBOARD' },
    )
    const fila = await inspector.reservation.findUniqueOrThrow({ where: { id: base.id } })
    // Copias de una cita de OTRA persona, sin sus campos únicos.
    const resto: Record<string, unknown> = { ...fila }
    for (const campo of ['id', 'confirmationCode', 'cancelSecret', 'idempotencyKey', 'changeRequestKey', 'changedToReservationId']) {
      delete resto[campo]
    }
    await inspector.reservation.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        ...(resto as any),
        confirmationCode: `D9P${process.pid}${i}`.slice(0, 20),
        guestPhone: `55${String(10000000 + i)}`,
      })),
    })
    const buscada = await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, { writeOrigin: 'DASHBOARD' })

    const e = await errorDe(createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera))
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
    expect(e.details?.existing?.id).toBe(buscada.id)
  })

  it('un servicio del tipo viejo SERVICE también avisa (Codex r3 #2)', async () => {
    const viejo = await prisma.product.update({ where: { id: productB }, data: { type: 'SERVICE' } })
    try {
      const w = nextWindow(30)
      await createReservation(venueId, { ...w, duration: 30, productId: viejo.id, customerId }, conBandera)
      const e = await errorDe(createReservation(venueId, { ...w, duration: 30, productId: viejo.id, customerId }, conBandera))
      expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
    } finally {
      await prisma.product.update({ where: { id: productB }, data: { type: 'APPOINTMENTS_SERVICE' } })
    }
  })

  it('si coinciden la ficha exacta y otra persona con el mismo teléfono, avisa con la de la ficha (Codex r5 #1)', async () => {
    const w = nextWindow()
    await createReservation(
      venueId,
      { ...w, duration: 60, productId: productA, guestName: 'Invitada', guestPhone: '5512345678' },
      { writeOrigin: 'DASHBOARD' },
    )
    const deLaFicha = await createReservation(
      venueId,
      { ...w, duration: 60, productId: productA, customerId },
      { writeOrigin: 'DASHBOARD' },
    )

    const e = await errorDe(createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera))
    expect(e.details?.existing?.id).toBe(deLaFicha.id)
  })

  it('un invitado con el teléfono del cliente registrado también es la misma persona', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)
    const e = await errorDe(
      createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Ana', guestPhone: '55 1234 5678' }, conBandera),
    )
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
  })

  it('«misma hora» es al minuto: una cita de 10:30:15 empata con una nueva de 10:30 (Codex p1 #3)', async () => {
    const w = nextWindow()
    const conSegundos = new Date(w.startsAt.getTime() + 15_000)
    await createReservation(
      venueId,
      { startsAt: conSegundos, endsAt: new Date(conSegundos.getTime() + 60 * 60_000), duration: 60, productId: productA, customerId },
      { writeOrigin: 'DASHBOARD' },
    )
    const e = await errorDe(createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera))
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
  })

  it('el servicio guardado como escalar viejo empata con la lista [A] del POS nuevo (Codex p1 #2)', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, { writeOrigin: 'DASHBOARD' })
    const e = await errorDe(
      createReservation(venueId, { ...w, duration: 60, productId: productA, productIds: [productA], customerId }, conBandera),
    )
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
  })

  it('A sola no empata con A + B: son citas distintas (Codex p1 #2)', async () => {
    const w = nextWindow(90)
    await createReservation(
      venueId,
      { ...w, duration: 5, productId: productA, productIds: [productA, productB], customerId },
      { writeOrigin: 'DASHBOARD', windowSemantics: 'base' },
    )
    const otra = nextWindow()
    await createReservation(
      venueId,
      { startsAt: w.startsAt, endsAt: otra.endsAt, duration: 60, productId: productA, customerId },
      { ...conBandera },
    ).catch(e => {
      // Puede chocar por agenda, pero NUNCA como duplicado.
      expect((e as { code?: string }).code).not.toBe(POSSIBLE_DUPLICATE_RESERVATION)
    })
  })

  it('otra hora, otro servicio, otra persona o una cita cancelada no avisan', async () => {
    const w = nextWindow()
    const base = await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)

    const otraHora = nextWindow()
    await createReservation(venueId, { ...otraHora, duration: 60, productId: productA, customerId }, conBandera)
    await createReservation(venueId, { ...w, duration: 30, productId: productB, customerId }, conBandera)
    await createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Otra', guestPhone: '5511112222' }, conBandera)

    await inspector.reservation.update({ where: { id: base.id }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)

    expect(await inspector.reservation.count({ where: { venueId } })).toBe(5)
  })

  it('una mesa sin servicio también avisa (hz:b0318b41:D1)', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, customerId }, conBandera)
    const e = await errorDe(createReservation(venueId, { ...w, duration: 60, customerId }, conBandera))
    expect(e).toMatchObject({ statusCode: 409, code: POSSIBLE_DUPLICATE_RESERVATION })
    // Con un servicio es otra cosa: no es la misma reserva.
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)
    expect(await inspector.reservation.count({ where: { venueId } })).toBe(2)
  })

  it('«Crear otra» (allowDuplicate) la crea igual', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, conBandera)
    await createReservation(venueId, { ...w, duration: 60, productId: productA, customerId }, { ...conBandera, allowDuplicate: true })
    expect(await inspector.reservation.count({ where: { venueId } })).toBe(2)
  })

  it('sin cliente ni teléfono no se puede saber si es la misma persona: no avisa', async () => {
    const w = nextWindow()
    await createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Sin datos' }, conBandera)
    await createReservation(venueId, { ...w, duration: 60, productId: productA, guestName: 'Sin datos' }, conBandera)
    expect(await inspector.reservation.count({ where: { venueId } })).toBe(2)
  })

  it('el aviso va ANTES del choque de especialista: con la misma profesionista sale el folio, no «no disponible» (Codex p1 #1)', async () => {
    const w = nextWindow()
    const primera = await createReservation(
      venueId,
      { ...w, duration: 60, productId: productA, customerId, assignedStaffId: staffA },
      conBandera,
    )
    const e = await errorDe(
      createReservation(venueId, { ...w, duration: 60, productId: productA, customerId, assignedStaffId: staffA }, conBandera),
    )
    expect(e).toMatchObject({ code: POSSIBLE_DUPLICATE_RESERVATION })
    expect(e.details?.existing?.confirmationCode).toBe(primera.confirmationCode)
  })
})
