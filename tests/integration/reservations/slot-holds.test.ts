import { Prisma, PrismaClient, type Reservation } from '@prisma/client'

jest.mock('@/services/whatsapp.service', () => ({
  sendReservationRescheduleWhatsApp: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationRescheduledEmail: jest.fn().mockResolvedValue(undefined) },
}))

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { rescheduleReservation as publicRescheduleReservation } from '@/controllers/public/reservation.public.controller'
import { createReservation, rescheduleAppointmentReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { countAppointmentOccupancy, getAvailableSlots } from '@/services/dashboard/reservationAvailability.service'
import * as reservationSettingsService from '@/services/dashboard/reservationSettings.service'
import { mintRescheduleAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { sendReservationRescheduleWhatsApp } from '@/services/whatsapp.service'

const fixtureKey = `slot-holds-${process.pid}-${Date.now()}`
const inspector = new PrismaClient()
const lockHolder = new PrismaClient()
const allDay = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(day => [
    day,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)

let organizationId = ''
let venueId = ''
let productA = ''
let productB = ''
let sequence = 0

type Window = { startsAt: Date; endsAt: Date }

function futureWindow(dayOffset: number, durationMin = 60, hour = 12, minute = 0): Window {
  const now = new Date()
  const startsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + dayOffset, hour, minute, 0, 0))
  return { startsAt, endsAt: new Date(startsAt.getTime() + durationMin * 60_000) }
}

function confirmationCode(prefix = 'HOLD'): string {
  sequence += 1
  return `${prefix}-${process.pid}-${sequence}`
}

async function createAppointmentReservation(
  args: {
    window?: Window
    duration?: number
    productId?: string
    productIds?: string[]
    partySize?: number
    status?: 'PENDING' | 'CONFIRMED' | 'CANCELLED'
  } = {},
): Promise<Reservation> {
  const duration = args.duration ?? 60
  const window = args.window ?? futureWindow(10 + sequence, duration)
  return prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: confirmationCode(),
      status: args.status ?? 'CONFIRMED',
      channel: 'DASHBOARD',
      startsAt: window.startsAt,
      endsAt: window.endsAt,
      // El bloque de agenda coincide con el fin del servicio: estos datos no usan buffer.
      blockedEndsAt: window.endsAt,
      duration,
      productId: args.productId ?? productA,
      productIds: args.productIds ?? [],
      assignedStaffId: null,
      partySize: args.partySize ?? 1,
      guestName: null,
      guestPhone: null,
      guestEmail: null,
    },
  })
}

async function createLegacyRescheduleHold(args: { reservation: Reservation; window: Window; productIds: string[] }) {
  return prisma.slotHold.create({
    data: {
      venueId,
      startsAt: args.window.startsAt,
      endsAt: args.window.endsAt,
      productIds: args.productIds,
      classSessionId: null,
      staffId: null,
      heldForReservationId: null,
      windowSemantics: null,
      partySize: args.reservation.partySize,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      fingerprint: null,
    },
  })
}

function consume(reservationId: string, holdId: string, startsAt: Date) {
  return rescheduleAppointmentReservation({
    venueId,
    reservationId,
    newStartsAt: startsAt,
    holdId,
    rescheduledBy: 'CUSTOMER',
    writeOrigin: 'PUBLIC',
  })
}

async function cleanupFixtures(): Promise<void> {
  if (venueId) await prisma.venue.deleteMany({ where: { id: venueId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
}

beforeAll(async () => {
  try {
    const organization = await prisma.organization.create({
      data: {
        name: fixtureKey,
        slug: fixtureKey,
        email: `${fixtureKey}@example.test`,
        phone: '5500000000',
      },
    })
    organizationId = organization.id

    const venue = await prisma.venue.create({
      data: {
        organizationId,
        name: fixtureKey,
        slug: fixtureKey,
        timezone: 'UTC',
        seatCapExempt: true,
      },
    })
    venueId = venue.id

    const category = await prisma.menuCategory.create({
      data: {
        venueId,
        name: `${fixtureKey}-services`,
        slug: `${fixtureKey}-services`,
        availableDays: [],
      },
    })
    const [first, second] = await Promise.all([
      prisma.product.create({
        data: {
          venueId,
          categoryId: category.id,
          sku: `${fixtureKey}-a`,
          name: `${fixtureKey}-a`,
          type: 'APPOINTMENTS_SERVICE',
          duration: 60,
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          tags: [],
          allergens: [],
        },
      }),
      prisma.product.create({
        data: {
          venueId,
          categoryId: category.id,
          sku: `${fixtureKey}-b`,
          name: `${fixtureKey}-b`,
          type: 'APPOINTMENTS_SERVICE',
          duration: 30,
          price: new Prisma.Decimal(50),
          eventCapacity: null,
          tags: [],
          allergens: [],
        },
      }),
    ])
    productA = first.id
    productB = second.id

    await prisma.reservationSettings.create({
      data: {
        venueId,
        minNoticeMin: 0,
        maxAdvanceDays: 365,
        capacityMode: 'pacing',
        pacingMaxPerSlot: 1,
        publicBookingEnabled: true,
        allowCustomerReschedule: true,
        minHoursBeforeCancel: null,
        googleCalendarPushEnabled: false,
        operatingHours: allDay as Prisma.InputJsonValue,
      },
    })
  } catch (error) {
    await cleanupFixtures()
    throw error
  }
})

beforeEach(async () => {
  jest.clearAllMocks()
  sequence = 0
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
  await prisma.reservationSettings.update({
    where: { venueId },
    data: {
      minNoticeMin: 0,
      maxAdvanceDays: 365,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 1,
      publicBookingEnabled: true,
      allowCustomerReschedule: true,
      minHoursBeforeCancel: null,
      operatingHours: allDay as Prisma.InputJsonValue,
    },
  })
  await Promise.all([
    prisma.product.update({ where: { id: productA }, data: { duration: 60 } }),
    prisma.product.update({ where: { id: productB }, data: { duration: 30 } }),
  ])
})

afterAll(async () => {
  try {
    await cleanupFixtures()
  } finally {
    await Promise.allSettled([inspector.$disconnect(), lockHolder.$disconnect()])
  }
})

describe('reschedule SlotHold PostgreSQL contract', () => {
  it('replaces H1 at pacing one and leaves at most one tagged sibling', async () => {
    const reservation = await createAppointmentReservation()
    const target = futureWindow(20)
    const first = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    const second = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })

    expect(second.id).not.toBe(first.id)
    expect(await inspector.slotHold.findUnique({ where: { id: first.id } })).toBeNull()
    expect(
      await inspector.slotHold.findMany({
        where: { venueId, heldForReservationId: reservation.id },
        select: { id: true, heldForReservationId: true },
      }),
    ).toEqual([{ id: second.id, heldForReservationId: reservation.id }])
  })

  it('restores H1 when replacement deletes it and then fails the target pacing gate', async () => {
    const reservation = await createAppointmentReservation()
    const firstTarget = futureWindow(21)
    const blockedTarget = futureWindow(22)
    const first = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: firstTarget.startsAt,
    })
    await createAppointmentReservation({ window: blockedTarget })

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: reservation.id,
        requestedStartsAt: blockedTarget.startsAt,
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(await inspector.slotHold.findUnique({ where: { id: first.id } })).toMatchObject({
      id: first.id,
      heldForReservationId: reservation.id,
      startsAt: firstTarget.startsAt,
    })
    expect(await inspector.slotHold.count({ where: { venueId, heldForReservationId: reservation.id } })).toBe(1)
  })

  it('rejects off-grid replacement before deleting H1', async () => {
    const reservation = await createAppointmentReservation()
    const firstTarget = futureWindow(23)
    const first = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: firstTarget.startsAt,
    })
    const offGrid = futureWindow(24, 60, 12, 7)

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: reservation.id,
        requestedStartsAt: offGrid.startsAt,
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Ese horario ya no está disponible, elige otro.' })
    expect(await inspector.slotHold.findUnique({ where: { id: first.id } })).not.toBeNull()
  })

  it.each([
    ['60→90', 60, 90],
    ['90→60', 90, 60],
  ])('keeps historical Reservation.duration after Product changes %s', async (_label, reservationDuration, currentDuration) => {
    const reservation = await createAppointmentReservation({ duration: reservationDuration })
    await prisma.product.update({ where: { id: productA }, data: { duration: currentDuration } })
    const target = futureWindow(25, reservationDuration)

    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    const stored = await inspector.slotHold.findUniqueOrThrow({ where: { id: hold.id } })

    expect(stored.endsAt).toEqual(new Date(target.startsAt.getTime() + reservationDuration * 60_000))
    expect(stored.productIds).toEqual([productA])
    expect(stored.heldForReservationId).toBe(reservation.id)
  })

  // hz:dfe25992:D31: la clienta confirma, se cae la conexión y la confirmación llega dos veces (Chrome la repite solo) o la repite ella.
  describe('a confirmation that repeats', () => {
    const appointmentWithPhone = async (window?: Window) => {
      const reservation = await createAppointmentReservation({ window })
      return prisma.reservation.update({ where: { id: reservation.id }, data: { guestPhone: '+5215500000000' } })
    }
    const mint = (reservationId: string, startsAt: Date) =>
      mintRescheduleAppointmentHold({ venueId, reservationId, requestedStartsAt: startsAt })
    const isLive = async (holdId: string) => (await inspector.slotHold.count({ where: { id: holdId } })) === 1
    // `xmin` cambia con cada escritura de la fila: igual = nadie la volvió a guardar.
    const rowVersion = async (id: string) =>
      (await inspector.$queryRaw<{ v: string }[]>`SELECT xmin::text AS v FROM "Reservation" WHERE id = ${id}`)[0].v
    /** Avisos a la clienta y renglones de bitácora (en integración, `logAction` está simulado). */
    const sideEffects = (reservationId: string) => ({
      notices: jest.mocked(sendReservationRescheduleWhatsApp).mock.calls.length,
      logRows: jest.mocked(logAction).mock.calls.filter(([c]) => c.action === 'RESERVATION_RESCHEDULED' && c.entityId === reservationId)
        .length,
    })
    /** Como la manda la página: por la liga de la clienta. */
    const confirmThroughLink = async (cancelSecret: string, body: { startsAt: string; holdId?: string }) => {
      const res = { json: jest.fn() }
      const next = jest.fn()
      await publicRescheduleReservation({ params: { venueSlug: fixtureKey, cancelSecret }, body } as any, res as any, next)
      return { answer: res.json.mock.calls[0]?.[0], error: next.mock.calls[0]?.[0] }
    }

    it('moves, logs and notifies once when it arrives twice at the same time, and both get the answer', async () => {
      const reservation = await appointmentWithPhone()
      const target = futureWindow(27)
      const hold = await mint(reservation.id, target.startsAt)

      const results = await Promise.all([
        consume(reservation.id, hold.id, target.startsAt),
        consume(reservation.id, hold.id, target.startsAt),
      ])

      const moved = expect.objectContaining({ status: 'CONFIRMED', startsAt: target.startsAt, endsAt: target.endsAt })
      expect(results).toEqual([moved, moved])
      expect(sideEffects(reservation.id)).toEqual({ notices: 1, logRows: 1 })
      expect(await inspector.slotHold.count({ where: { heldForReservationId: reservation.id } })).toBe(0)
      expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
        startsAt: target.startsAt,
        endsAt: target.endsAt,
        duration: 60,
      })
    })

    it('arriving late writes nothing and leaves the slot she is holding now alone', async () => {
      const reservation = await appointmentWithPhone()
      const [first, second] = [futureWindow(27), futureWindow(28)]
      const firstHold = await mint(reservation.id, first.startsAt)
      await consume(reservation.id, firstHold.id, first.startsAt)
      const version = await rowVersion(reservation.id)
      const secondHold = await mint(reservation.id, second.startsAt)

      await expect(consume(reservation.id, firstHold.id, first.startsAt)).resolves.toMatchObject({
        status: 'CONFIRMED',
        startsAt: first.startsAt,
      })
      expect(await rowVersion(reservation.id)).toBe(version)
      expect(sideEffects(reservation.id)).toEqual({ notices: 1, logRows: 1 })
      expect(await isLive(secondHold.id)).toBe(true)

      await expect(consume(reservation.id, secondHold.id, second.startsAt)).resolves.toMatchObject({ startsAt: second.startsAt })
      // Ya va en otro cambio: la confirmación vieja no la regresa.
      await expect(consume(reservation.id, firstHold.id, first.startsAt)).rejects.toMatchObject({ statusCode: 409 })
      expect((await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).startsAt).toEqual(second.startsAt)
      expect(sideEffects(reservation.id)).toEqual({ notices: 2, logRows: 2 })
    })

    it('picking again the time it already has does not log or notify again', async () => {
      const reservation = await appointmentWithPhone()
      const target = futureWindow(27)
      await consume(reservation.id, (await mint(reservation.id, target.startsAt)).id, target.startsAt)
      const again = await mint(reservation.id, target.startsAt)

      // Dos veces: también esta segunda confirmación puede llegar repetida.
      for (let i = 0; i < 2; i++) {
        await expect(consume(reservation.id, again.id, target.startsAt)).resolves.toMatchObject({
          status: 'CONFIRMED',
          startsAt: target.startsAt,
          endsAt: target.endsAt,
        })
      }
      expect(sideEffects(reservation.id)).toEqual({ notices: 1, logRows: 1 })
      expect(await inspector.slotHold.count({ where: { heldForReservationId: reservation.id } })).toBe(0)
    })

    it('an old tab that confirms the current time does not cost the newer tab its slot', async () => {
      const current = futureWindow(26)
      const other = futureWindow(28)
      const reservation = await appointmentWithPhone(current)
      const oldTab = await mint(reservation.id, current.startsAt)
      const newTab = await mint(reservation.id, other.startsAt)

      await expect(consume(reservation.id, oldTab.id, current.startsAt)).rejects.toMatchObject({ statusCode: 409 })
      expect(await isLive(newTab.id)).toBe(true)
      await expect(consume(reservation.id, newTab.id, other.startsAt)).resolves.toMatchObject({ startsAt: other.startsAt })
      expect(sideEffects(reservation.id)).toEqual({ notices: 1, logRows: 1 })
    })

    it('is refused when the staff changed the service meanwhile, even if they moved it to that same time', async () => {
      const reservation = await appointmentWithPhone()
      const target = futureWindow(28)
      const hold = await mint(reservation.id, target.startsAt)
      await prisma.product.update({ where: { id: productB }, data: { duration: 60 } })
      await updateReservation(
        venueId,
        reservation.id,
        { productId: productB, startsAt: target.startsAt, endsAt: target.endsAt },
        { writeOrigin: 'DASHBOARD' },
        'integration-actor',
      )

      await expect(consume(reservation.id, hold.id, target.startsAt)).rejects.toMatchObject({ statusCode: 409 })
      expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
        productId: productB,
        startsAt: target.startsAt,
      })
    })

    it('another customer cannot confirm with a slot that is not hers', async () => {
      const [mine, hers] = [await appointmentWithPhone(futureWindow(30)), await appointmentWithPhone(futureWindow(31))]
      const target = futureWindow(33)
      const hold = await mint(hers.id, target.startsAt)

      await expect(consume(mine.id, hold.id, target.startsAt)).rejects.toMatchObject({ statusCode: 409 })
      await expect(consume(hers.id, hold.id, target.startsAt)).resolves.toMatchObject({ startsAt: target.startsAt })
      // Ni siquiera después de que a ella ya la movió.
      await expect(consume(mine.id, hold.id, target.startsAt)).rejects.toMatchObject({ statusCode: 409 })
      expect(sideEffects(mine.id)).toEqual({ notices: 1, logRows: 0 })
    })

    // El plazo para cambiar se mide contra la hora de la cita: al quedar más cerca, la confirmación repetida se rechazaba aunque la primera sí guardó.
    it('is answered through her link even if the new time is already inside the notice period, and a new change is not', async () => {
      await prisma.reservationSettings.update({ where: { venueId }, data: { minHoursBeforeCancel: 48 } })
      const { cancelSecret, id } = await appointmentWithPhone(futureWindow(10))
      const target = futureWindow(1) // a menos de 36 h
      const hold = await mint(id, target.startsAt)
      const confirm = (body: { startsAt: string; holdId?: string }) => confirmThroughLink(cancelSecret, body)
      const body = { startsAt: target.startsAt.toISOString(), holdId: hold.id }

      expect(await confirm(body)).toMatchObject({ answer: { startsAt: target.startsAt }, error: undefined })
      expect(await confirm(body)).toMatchObject({ answer: { status: 'CONFIRMED', startsAt: target.startsAt }, error: undefined })
      expect(sideEffects(id)).toEqual({ notices: 1, logRows: 1 })

      for (const other of [{ ...body, holdId: 'otro-apartado' }, { startsAt: body.startsAt }]) {
        expect(await confirm(other)).toMatchObject({
          answer: undefined,
          error: { statusCode: 400, message: expect.stringMatching(/menos de 48 horas/) },
        })
      }
      // La misma llave con otra hora no abre la puerta: ese apartado ya se gastó.
      expect(await confirm({ ...body, startsAt: futureWindow(5).startsAt.toISOString() })).toMatchObject({
        answer: undefined,
        error: { statusCode: 400, message: expect.stringMatching(/menos de 48 horas/) },
      })
      expect((await inspector.reservation.findUniqueOrThrow({ where: { id } })).startsAt).toEqual(target.startsAt)
    })

    // Codex r6: la copia leyó la hora de antes, la primera la movió y el plazo alcanzó a esa hora antes de que la copia lo revisara. Aquí se
    // alarga el plazo en vez de esperar al reloj: es la misma revisión y no depende de qué tan rápida sea la máquina.
    it('is answered even if the notice period catches up between the two copies, and a confirmation that did not move it is not', async () => {
      const notice = (hours: number) => prisma.reservationSettings.update({ where: { venueId }, data: { minHoursBeforeCancel: hours } })
      await notice(2)
      const [moved, late] = [await appointmentWithPhone(futureWindow(3)), await appointmentWithPhone(futureWindow(4))]
      const [target, other] = [futureWindow(27), futureWindow(28)]
      const body = { startsAt: target.startsAt.toISOString(), holdId: (await mint(moved.id, target.startsAt)).id }
      const lateBody = { startsAt: other.startsAt.toISOString(), holdId: (await mint(late.id, other.startsAt)).id }

      const settings = reservationSettingsService.getReservationSettings
      let copyHasRead!: () => void
      let letItGo!: () => void
      const read = new Promise<void>(resolve => (copyHasRead = resolve))
      const go = new Promise<void>(resolve => (letItGo = resolve))
      const spy = jest.spyOn(reservationSettingsService, 'getReservationSettings').mockImplementationOnce(async (...args) => {
        copyHasRead()
        await go
        return settings(...args)
      })
      const copy = confirmThroughLink(moved.cancelSecret, body)
      await read
      expect(await confirmThroughLink(moved.cancelSecret, body)).toMatchObject({ answer: { startsAt: target.startsAt }, error: undefined })
      await notice(24 * 7)
      letItGo()

      expect(await copy).toMatchObject({ answer: { status: 'CONFIRMED', startsAt: target.startsAt }, error: undefined })
      spy.mockRestore()
      expect(sideEffects(moved.id)).toEqual({ notices: 1, logRows: 1 })

      expect(await confirmThroughLink(late.cancelSecret, lateBody)).toMatchObject({
        answer: undefined,
        error: { statusCode: 400, message: 'No puedes cambiar el horario con menos de 168 horas de anticipación.' },
      })
      expect((await inspector.reservation.findUniqueOrThrow({ where: { id: late.id } })).startsAt).toEqual(late.startsAt)
    })

    // Si entre las dos copias RECEPCIÓN la canceló o la marcó, «listo» ya no es cierto: contesta lo de siempre.
    it.each(['CANCELLED', 'NO_SHOW', 'CHECKED_IN', 'COMPLETED'] as const)('is refused once the reservation is %s', async status => {
      const { cancelSecret, id } = await appointmentWithPhone()
      const target = futureWindow(27)
      const hold = await mint(id, target.startsAt)
      const body = { startsAt: target.startsAt.toISOString(), holdId: hold.id }
      expect(await confirmThroughLink(cancelSecret, body)).toMatchObject({ answer: { startsAt: target.startsAt }, error: undefined })
      await prisma.reservation.update({ where: { id }, data: { status } })

      expect(await confirmThroughLink(cancelSecret, body)).toMatchObject({
        answer: undefined,
        error: { statusCode: 400, message: 'Esta reservación ya no se puede cambiar.' },
      })
      expect(sideEffects(id)).toEqual({ notices: 1, logRows: 1 })
    })
  })

  it('consumes after an operator overfills pacing because the valid hold owns that promise', async () => {
    const reservation = await createAppointmentReservation()
    const target = futureWindow(28)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    await createAppointmentReservation({ window: target })

    await expect(consume(reservation.id, hold.id, target.startsAt)).resolves.toMatchObject({
      startsAt: target.startsAt,
      endsAt: target.endsAt,
    })
    expect(await inspector.reservation.count({ where: { venueId, startsAt: target.startsAt } })).toBe(2)
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(0)
  })

  it('checks expiry after waiting on the venue lock and preserves the expired token', async () => {
    const reservation = await createAppointmentReservation()
    const target = futureWindow(29)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })

    let signalReady!: () => void
    const ready = new Promise<void>(resolve => {
      signalReady = resolve
    })
    let release!: () => void
    const permit = new Promise<void>(resolve => {
      release = resolve
    })
    const holder = lockHolder.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'apt-hold:' + venueId}))`
        signalReady()
        await permit
      },
      { timeout: 5_000 },
    )

    let consuming:
      | Promise<{ status: 'fulfilled'; value: Awaited<ReturnType<typeof consume>> } | { status: 'rejected'; reason: unknown }>
      | undefined
    try {
      await ready
      await prisma.slotHold.update({
        where: { id: hold.id },
        data: { expiresAt: new Date(Date.now() + 400) },
      })
      const liveBeforeConsume = await inspector.slotHold.findUniqueOrThrow({ where: { id: hold.id } })
      expect(liveBeforeConsume.expiresAt.getTime()).toBeGreaterThan(Date.now())
      consuming = consume(reservation.id, hold.id, target.startsAt).then(
        value => ({ status: 'fulfilled' as const, value }),
        reason => ({ status: 'rejected' as const, reason }),
      )
      await new Promise(resolve => setTimeout(resolve, 650))
    } finally {
      release()
      await holder
    }

    const result = await consuming!
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(result.reason).toMatchObject({ statusCode: 409 })
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
    })
  })

  it('Release B rejects the exact single-service legacy null-tag shape with zero writes', async () => {
    const reservation = await createAppointmentReservation({ productIds: [] })
    const target = futureWindow(30)
    const hold = await createLegacyRescheduleHold({ reservation, window: target, productIds: [productA] })

    await expect(consume(reservation.id, hold.id, target.startsAt)).rejects.toMatchObject({ statusCode: 409 })

    const metricCalls = (logger.warn as jest.Mock).mock.calls.filter(
      ([message]) => message === '[slot-hold] Release A legacy reschedule hold consumed',
    )
    expect(metricCalls).toEqual([])
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
    })
  })

  it('Release B rejects both lead-only and canonical multi-service null-tag shapes', async () => {
    const leadOnlyReservation = await createAppointmentReservation({
      duration: 90,
      productIds: [productA, productB],
    })
    const leadOnlyTarget = futureWindow(31, 90)
    const leadOnlyHold = await createLegacyRescheduleHold({
      reservation: leadOnlyReservation,
      window: leadOnlyTarget,
      productIds: [productA],
    })
    await expect(consume(leadOnlyReservation.id, leadOnlyHold.id, leadOnlyTarget.startsAt)).rejects.toMatchObject({ statusCode: 409 })
    expect(await inspector.slotHold.count({ where: { id: leadOnlyHold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: leadOnlyReservation.id } })).toMatchObject({
      startsAt: leadOnlyReservation.startsAt,
      endsAt: leadOnlyReservation.endsAt,
    })

    const rejectedReservation = await createAppointmentReservation({
      window: futureWindow(12, 90),
      duration: 90,
      productIds: [productA, productB],
    })
    const rejectedTarget = futureWindow(32, 90)
    const rejectedHold = await createLegacyRescheduleHold({
      reservation: rejectedReservation,
      window: rejectedTarget,
      productIds: [productA, productB],
    })

    await expect(consume(rejectedReservation.id, rejectedHold.id, rejectedTarget.startsAt)).rejects.toMatchObject({ statusCode: 409 })
    expect(await inspector.slotHold.count({ where: { id: rejectedHold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: rejectedReservation.id } })).toMatchObject({
      startsAt: rejectedReservation.startsAt,
      endsAt: rejectedReservation.endsAt,
    })
  })

  it('does not let a tagged R1 token move R2 and preserves the candidate', async () => {
    const first = await createAppointmentReservation()
    const second = await createAppointmentReservation({ window: futureWindow(13) })
    const target = futureWindow(33)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: first.id,
      requestedStartsAt: target.startsAt,
    })

    await expect(consume(second.id, hold.id, target.startsAt)).rejects.toMatchObject({ statusCode: 409 })
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
      startsAt: second.startsAt,
      endsAt: second.endsAt,
    })
  })

  it('does not let a normal create consume a tagged reschedule token', async () => {
    const reservation = await createAppointmentReservation()
    const target = futureWindow(33)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    await prisma.reservationSettings.update({
      where: { venueId },
      data: { pacingMaxPerSlot: 2 },
    })

    await expect(
      createReservation(
        venueId,
        {
          startsAt: target.startsAt,
          endsAt: target.endsAt,
          duration: 60,
          productId: productA,
        },
        { writeOrigin: 'PUBLIC', appointmentHoldId: hold.id },
      ),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(await inspector.reservation.count({ where: { venueId, startsAt: target.startsAt } })).toBe(0)
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
  })

  it('preserves R/H during Feature downgrade and consumes the same token after reactivation', async () => {
    const reservation = await createAppointmentReservation()
    const target = futureWindow(34)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: false } })

    await expect(consume(reservation.id, hold.id, target.startsAt)).rejects.toMatchObject({
      statusCode: 403,
      code: 'PLAN_REQUIRED',
    })
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
      startsAt: reservation.startsAt,
    })

    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    await expect(consume(reservation.id, hold.id, target.startsAt)).resolves.toMatchObject({ startsAt: target.startsAt })
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(0)
  })

  it('preserves tagged holds for metadata, then deletes them atomically on a successful identity update', async () => {
    const reservation = await createAppointmentReservation()
    const heldTarget = futureWindow(35)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: heldTarget.startsAt,
    })

    await updateReservation(venueId, reservation.id, { guestName: 'Metadata' }, { writeOrigin: 'DASHBOARD' }, 'integration-actor')
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)

    const administrativeTarget = futureWindow(36)
    await updateReservation(
      venueId,
      reservation.id,
      { ...administrativeTarget, duration: 60 },
      { writeOrigin: 'DASHBOARD' },
      'integration-actor',
    )
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(0)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
      startsAt: administrativeTarget.startsAt,
      endsAt: administrativeTarget.endsAt,
    })
  })

  it('rolls back tagged-hold invalidation when the later identity update fails', async () => {
    const reservation = await createAppointmentReservation()
    const heldTarget = futureWindow(37)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: heldTarget.startsAt,
    })
    const administrativeTarget = futureWindow(38)

    await expect(
      updateReservation(
        venueId,
        reservation.id,
        {
          ...administrativeTarget,
          duration: 60,
          // PostgreSQL rejects NUL in text only when the Reservation UPDATE
          // executes, after the tagged hold was deleted inside the tx.
          guestEmail: 'rollback\u0000@example.test',
        },
        { writeOrigin: 'DASHBOARD' },
        'integration-actor',
      ),
    ).rejects.toBeDefined()

    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).toMatchObject({
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      guestEmail: null,
    })
  })

  it('treats a cancelled parent hold as non-live and refuses to consume it', async () => {
    const reservation = await createAppointmentReservation()
    const otherReservation = await createAppointmentReservation({ window: futureWindow(14) })
    const target = futureWindow(39)
    const hold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: reservation.id,
      requestedStartsAt: target.startsAt,
    })
    await prisma.reservation.update({
      where: { id: reservation.id },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'SYSTEM' },
    })

    await expect(
      countAppointmentOccupancy(prisma, {
        venueId,
        startsAt: target.startsAt,
        endsAt: target.endsAt,
        checkedAt: new Date(),
      }),
    ).resolves.toEqual({ reservations: 0, holds: 0 })
    const otherHold = await mintRescheduleAppointmentHold({
      venueId,
      reservationId: otherReservation.id,
      requestedStartsAt: target.startsAt,
    })
    await expect(consume(reservation.id, hold.id, target.startsAt)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Esta reservación ya no se puede cambiar.',
    })
    expect(await inspector.slotHold.count({ where: { id: hold.id } })).toBe(1)
    expect(await inspector.slotHold.count({ where: { id: otherHold.id } })).toBe(1)
  })
})

// La CLIENTA aparta una hora en «Cambiar horario», se le cae la red al confirmar y vuelve a entrar: el apartado es suyo y sigue vivo 10 min.
describe('hz:dfe25992:D30: el apartado de la misma cita no cuenta contra ella', () => {
  const destino = futureWindow(20)
  const hora = destino.startsAt.toISOString()
  const horas = async (excludeReservationId?: string) =>
    (
      await getAvailableSlots(
        venueId,
        hora.slice(0, 10),
        { productId: productA, productIds: [productA], excludeReservationId, fixedDurationMin: 60 },
        await reservationSettingsService.getReservationSettings(venueId),
        'UTC',
      )
    ).map(slot => slot.startsAt.toISOString())
  const aparta = (cita: Reservation) =>
    mintRescheduleAppointmentHold({ venueId, reservationId: cita.id, requestedStartsAt: destino.startsAt })

  it('«Cambiar horario» le ofrece las mismas horas que antes de apartar; a cualquier otra persona le sigue faltando ésa', async () => {
    const cita = await createAppointmentReservation({ window: futureWindow(10) })
    const deOtra = await createAppointmentReservation({ window: futureWindow(11) })
    const antes = await horas(cita.id)
    expect(antes).toContain(hora)

    await aparta(cita)

    expect(await horas(cita.id)).toEqual(antes)
    expect(await horas(deOtra.id)).not.toContain(hora)
    expect(await horas()).not.toContain(hora)
  })

  it('moverla a esa hora sin mandar el apartado (el negocio, el chat) no choca con él; con el de otra, sí', async () => {
    const cita = await createAppointmentReservation({ window: futureWindow(10) })
    const deOtra = await createAppointmentReservation({ window: futureWindow(11) })
    const mueve = (reserva: Reservation) =>
      rescheduleAppointmentReservation({
        venueId,
        reservationId: reserva.id,
        newStartsAt: destino.startsAt,
        rescheduledBy: 'integration-actor',
        writeOrigin: 'DASHBOARD',
      })
    await aparta(cita)

    await expect(mueve(deOtra)).rejects.toMatchObject({ statusCode: 409 })
    await expect(mueve(cita)).resolves.toMatchObject({ startsAt: destino.startsAt })
    expect(await inspector.slotHold.count({ where: { venueId } })).toBe(0)
  })
})
