import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import {
  assertReschedulePolicy,
  fastFailLiveHold,
  lockAndValidateNormalAppointmentHold,
  lockAndValidateRescheduleAppointmentHold,
  mintNormalAppointmentHold,
  mintRescheduleAppointmentHold,
  SLOT_HOLD_TTL_MS,
} from '@/services/reservation/appointmentSlotHold.service'
import * as settingsService from '@/services/dashboard/reservationSettings.service'
import * as assignmentService from '@/services/dashboard/appointmentStaffAssignment.service'
import * as availabilityService from '@/services/dashboard/reservationAvailability.service'
import * as windowService from '@/services/reservation/resolveAppointmentWindow'
import * as modifierService from '@/services/reservation/resolveModifierSelections'
import type { AjustesConHistorial } from '@/services/dashboard/reservationSettings.service'

const venueId = 'venue-1'
const productId = 'product-1'
const startsAt = new Date('2026-09-01T15:00:00.000Z')
const rawEndsAt = new Date('2026-09-01T16:00:00.000Z')
const finalEndsAt = new Date('2026-09-01T16:15:00.000Z')

function settings(overrides: { staffAware?: boolean; picker?: boolean; pacing?: number | null } = {}): AjustesConHistorial {
  const staffAware = overrides.staffAware ?? true
  return {
    politicasAnteriores: null,
    scheduling: {
      slotIntervalMin: 15,
      defaultDurationMin: 60,
      autoConfirm: true,
      maxAdvanceDays: 365,
      minNoticeMin: 0,
      noShowGraceMin: 15,
      tableDurationMin: null,
      nightlyOutreachEnabled: false, // Prisma: @default(false) — el aviso nocturno nace apagado
      pacingMaxPerSlot: overrides.pacing ?? 2,
      onlineCapacityPercent: 100,
      capacityMode: staffAware ? 'per_staff' : 'pacing',
    },
    deposits: {
      enabled: false,
      mode: 'none',
      percentageOfTotal: null,
      fixedAmount: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    },
    payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    cancellation: {
      allowCustomerCancel: true,
      minHoursBeforeStart: null,
      forfeitDeposit: false,
      noShowFeePercent: null,
      creditRefundMode: 'TIME_BASED',
      creditFreeRefundHoursBefore: 24,
      creditLateRefundPercent: 0,
      creditNoShowRefund: false,
      allowCustomerReschedule: true,
    },
    waitlist: { enabled: false, maxSize: 20, priorityMode: 'fifo', notifyWindowMin: 15 },
    reminders: { enabled: false, channels: [], minutesBefore: [] },
    publicBooking: {
      enabled: true,
      requirePhone: false,
      requireEmail: false,
      requireAccount: false,
      showStaffPicker: overrides.picker ?? staffAware,
      requireCustomerApproval: false,
      customerApprovalNotificationRoles: [],
    },
    googleCalendar: {
      pushEnabled: false,
      dualWrite: false,
      eventDetailLevel: 'FULL',
      removeCancelled: false,
      classRosterInDescription: false,
    },
    operatingHours: settingsService.getDefaultOperatingHours(),
  }
}

function baseResolvedWindow() {
  return {
    startsAt,
    baseEndsAt: rawEndsAt,
    finalEndsAt,
    canonicalBaseDurationMin: 60,
    bufferAfterMin: 0,
    modifierDurationDelta: 15,
    finalDurationMin: 75,
    productIds: [productId],
    modifierRows: [],
    modifierPriceDelta: new Prisma.Decimal(0),
    blockedEndsAt: finalEndsAt,
  }
}

describe('mintNormalAppointmentHold', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(settings())
    jest.spyOn(windowService, 'resolveAppointmentWindow').mockResolvedValue(baseResolvedWindow())
    jest.spyOn(windowService, 'resolveCanonicalAppointmentDuration').mockResolvedValue({
      productIds: [productId],
      canonicalBaseDurationMin: 60,
      bufferAfterMin: 0,
    })
    jest.spyOn(windowService, 'assertLegacyAppointmentDurationFloor').mockResolvedValue()
    jest.spyOn(modifierService, 'resolveModifierSelections').mockResolvedValue({
      persistRows: [],
      totalDelta: new Prisma.Decimal(0),
      totalDurationDelta: 15,
    })
    jest.spyOn(assignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(assignmentService, 'resolveStaffAssignment').mockResolvedValue('staff-1')
    jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.slotHold.create.mockImplementation(async ({ data }: any) => ({
      id: 'hold-1',
      expiresAt: data.expiresAt,
      staffId: data.staffId,
    }))
  })

  it('persists the base final interval, marker, effective staff, and post-lock ten-minute TTL', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-01T10:00:00.000Z'))
    try {
      const lock = jest.spyOn(assignmentService, 'lockAppointmentVenue').mockImplementation(async () => {
        jest.setSystemTime(new Date('2026-08-01T10:00:03.000Z'))
      })
      const capacity = jest.spyOn(availabilityService, 'countAppointmentOccupancy')

      const hold = await mintNormalAppointmentHold({
        venueId,
        startsAt,
        endsAt: rawEndsAt,
        productIds: [productId],
        staffId: 'staff-1',
        windowSemantics: 'base',
        modifierSelections: [{ productId, modifierId: 'modifier-1' }],
      })

      expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          startsAt,
          endsAt: finalEndsAt,
          productIds: [productId],
          classSessionId: null,
          staffId: 'staff-1',
          heldForReservationId: null,
          windowSemantics: 'base',
          expiresAt: new Date('2026-08-01T10:10:03.000Z'),
        }),
        select: { id: true, expiresAt: true, staffId: true },
      })
      expect(hold.expiresAt.getTime() - new Date('2026-08-01T10:00:03.000Z').getTime()).toBe(SLOT_HOLD_TTL_MS)
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(capacity.mock.invocationCallOrder[0])
      expect(capacity.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.slotHold.create.mock.invocationCallOrder[0])
    } finally {
      jest.useRealTimers()
    }
  })

  // hz:7adb287b:D1: la clienta cargó las horas y el dueño adelantó el cierre (o apagó el día) antes de que ella tocara la suya.
  describe('el horario del negocio, que pudo cambiar con la página abierta', () => {
    const martes = (ranges: { open: string; close: string }[], enabled = true) => {
      const base = settings({ staffAware: false })
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
        ...base,
        operatingHours: { ...base.operatingHours, tuesday: { enabled, ranges } },
      })
    }
    const apartar = (windowSemantics?: 'base') =>
      mintNormalAppointmentHold({ venueId, startsAt, endsAt: rawEndsAt, productIds: [productId], windowSemantics })

    it.each([undefined, 'base' as const])('🔴 cerró antes (ventana %s): 409 y no aparta', async ventana => {
      martes([{ open: '08:00', close: '09:30' }]) // la cita es de 9:00 a 10:00
      await expect(apartar(ventana)).rejects.toMatchObject({
        statusCode: 409,
        message: 'Este horario ya no está disponible. Por favor elige otro horario.',
      })
      expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
    })

    it('🔴 apagó el día: 409', async () => {
      martes([{ open: '08:00', close: '22:00' }], false)
      await expect(apartar('base')).rejects.toMatchObject({ statusCode: 409 })
    })

    it('la última que cabe entra con su extra, aunque la limpieza termine después de cerrar; 🔴 si el extra ya no cabe, 409', async () => {
      martes([{ open: '08:00', close: '10:15' }]) // con el extra termina 10:15
      await expect(apartar('base')).resolves.toMatchObject({ id: 'hold-1' })
      martes([{ open: '08:00', close: '10:00' }])
      await expect(apartar('base')).rejects.toMatchObject({ statusCode: 409 })
    })

    it('el mismo pedido otra vez recibe el apartado que ya tenía, aunque el horario cambiara', async () => {
      martes([{ open: '08:00', close: '09:30' }])
      const previo = {
        id: 'hold-0',
        venueId,
        startsAt,
        endsAt: finalEndsAt,
        productIds: [productId],
        staffId: null,
        expiresAt: new Date('2999-01-01T00:00:00.000Z'),
        heldForReservationId: null,
        reservationCheckout: null,
      }
      prismaMock.slotHold.findUnique.mockResolvedValue(previo as any)
      await expect(
        mintNormalAppointmentHold({
          id: 'hold-0',
          venueId,
          startsAt,
          endsAt: rawEndsAt,
          productIds: [productId],
          windowSemantics: 'base',
        }),
      ).resolves.toMatchObject({ id: 'hold-0' })
    })
  })

  it('sin `base`, el fin que manda la página ya trae los extras: se aparta y se cuenta el rato de hoy (hz:390a177e:D1)', async () => {
    const window = jest.spyOn(windowService, 'resolveAppointmentWindow')
    const capacity = jest.spyOn(availabilityService, 'countAppointmentOccupancy')

    await mintNormalAppointmentHold({
      venueId,
      startsAt,
      endsAt: finalEndsAt,
      productIds: [productId],
      modifierSelections: [{ productId, modifierId: 'modifier-1' }],
    })

    expect(window).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ venueId, productIds: [productId], baseEndsAt: finalEndsAt, traeExtras: true }),
    )
    expect(capacity).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ startsAt, endsAt: finalEndsAt }))
    expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ endsAt: finalEndsAt, windowSemantics: null }),
      select: { id: true, expiresAt: true, staffId: true },
    })
  })

  it('si la duración cambió, ni candado ni apartado', async () => {
    jest
      .spyOn(windowService, 'resolveAppointmentWindow')
      .mockRejectedValue(Object.assign(new Error('changed'), { statusCode: 409, code: 'APPOINTMENT_WINDOW_CHANGED' }))
    const lock = jest.spyOn(assignmentService, 'lockAppointmentVenue')

    await expect(mintNormalAppointmentHold({ venueId, startsAt, endsAt: rawEndsAt, productIds: [productId] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'APPOINTMENT_WINDOW_CHANGED',
    })
    expect(lock).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it('repeats settings, resolution, lock, capacity, and write on a serialization retry', async () => {
    prismaMock.slotHold.create
      .mockRejectedValueOnce(Object.assign(new Error('retry'), { code: 'P2034' }))
      .mockImplementationOnce(async ({ data }: any) => ({ id: 'hold-1', expiresAt: data.expiresAt, staffId: data.staffId }))

    await mintNormalAppointmentHold({
      venueId,
      startsAt,
      endsAt: rawEndsAt,
      productIds: [productId],
      windowSemantics: 'base',
    })

    expect(settingsService.getReservationSettings).toHaveBeenCalledTimes(2)
    expect(windowService.resolveAppointmentWindow).toHaveBeenCalledTimes(2)
    expect(assignmentService.lockAppointmentVenue).toHaveBeenCalledTimes(2)
    expect(assignmentService.resolveStaffAssignment).toHaveBeenCalledTimes(2)
    expect(prismaMock.externalBusyBlock.findFirst).toHaveBeenCalledTimes(2)
    expect(availabilityService.countAppointmentOccupancy).toHaveBeenCalledTimes(2)
    expect(prismaMock.slotHold.create).toHaveBeenCalledTimes(2)
  })
})

describe('mintRescheduleAppointmentHold', () => {
  const requestedStartsAt = new Date('2026-09-02T15:00:00.000Z')
  const mintCheckedAt = new Date('2026-08-01T10:00:00.000Z')
  const sibling = {
    id: 'hold-old',
    venueId,
    startsAt,
    endsAt: rawEndsAt,
    productIds: [productId],
    classSessionId: null,
    staffId: 'staff-1',
    heldForReservationId: 'reservation-1',
    windowSemantics: null,
    partySize: 2,
    expiresAt: new Date('2026-08-01T10:09:00.000Z'),
  }

  function reservation(overrides: Record<string, unknown> = {}) {
    return {
      id: 'reservation-1',
      venueId,
      startsAt,
      endsAt: rawEndsAt,
      duration: 60,
      productId,
      productIds: [productId, 'product-2'],
      tableId: null,
      assignedStaffId: 'staff-1',
      partySize: 2,
      classSessionId: null,
      status: 'CONFIRMED',
      ...overrides,
    }
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(settings({ staffAware: true, pacing: 1 }))
    jest.spyOn(assignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(assignmentService, 'assertLegacyStaffEligible').mockResolvedValue()
    jest.spyOn(assignmentService, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
    jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })
    jest
      .spyOn(windowService, 'resolveCanonicalAppointmentDuration')
      .mockRejectedValue(new Error('reschedule must not read current Product duration'))
    jest.spyOn(windowService, 'resolveAppointmentWindow').mockRejectedValue(new Error('reschedule must not resolve a canonical window'))
    jest.spyOn(modifierService, 'resolveModifierSelections').mockRejectedValue(new Error('reschedule must not re-sum modifiers'))
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'UTC' } as any)
    prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 15 }] as any)
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.slotHold.deleteMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.slotHold.create.mockImplementation(async ({ data }: any) => ({
      id: 'hold-new',
      expiresAt: data.expiresAt,
      staffId: data.staffId,
    }))
  })

  it('keeps an assigned legacy reschedule on membership and conflict rules without requiring ProductStaff or schedules', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(settings({ staffAware: false, picker: false, pacing: 1 }))

    await mintRescheduleAppointmentHold({
      venueId,
      reservationId: 'reservation-1',
      requestedStartsAt,
      clock: () => new Date('2026-08-01T10:00:00.000Z'),
    })

    expect(assignmentService.assertLegacyStaffEligible).toHaveBeenCalledWith(prismaMock, {
      venueId,
      staffId: 'staff-1',
      startsAt: requestedStartsAt,
      endsAt: new Date(requestedStartsAt.getTime() + 60 * 60_000),
      blockedEndsAt: new Date('2026-09-02T16:15:00.000Z'), // sus 15 min de preparación también apartan su agenda
      checkedAt: new Date('2026-08-01T10:00:00.000Z'),
      excludeReservationId: 'reservation-1',
    })
    expect(assignmentService.assertStaffEligibleForPersistedProducts).not.toHaveBeenCalled()
  })

  it.each([
    ['Product changed 60→90', 60, 90],
    ['Product changed 90→60', 90, 60],
  ])(
    'keeps fixed historical R.duration when %s and never resolves current catalog/modifiers',
    async (_label, duration, currentDuration) => {
      prismaMock.$queryRaw.mockResolvedValueOnce([reservation({ duration })] as any).mockResolvedValueOnce([sibling] as any)
      const requestedEndsAt = new Date(requestedStartsAt.getTime() + duration * 60_000)
      jest.spyOn(windowService, 'resolveCanonicalAppointmentDuration').mockImplementation(async () => ({
        productIds: [productId, 'product-2'],
        canonicalBaseDurationMin: currentDuration,
        bufferAfterMin: 0,
      }))

      await mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
        requestedEndsAt,
        clock: () => new Date('2026-08-01T10:00:00.000Z'),
      })

      expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          startsAt: requestedStartsAt,
          endsAt: requestedEndsAt,
          productIds: [productId, 'product-2'],
          staffId: 'staff-1',
          heldForReservationId: 'reservation-1',
          windowSemantics: null,
          classSessionId: null,
          partySize: 2,
          fingerprint: null,
        }),
        select: { id: true, expiresAt: true, staffId: true },
      })
      expect(windowService.resolveCanonicalAppointmentDuration).not.toHaveBeenCalled()
      expect(windowService.resolveAppointmentWindow).not.toHaveBeenCalled()
      expect(modifierService.resolveModifierSelections).not.toHaveBeenCalled()
    },
  )

  it('locks settings → venue → R → stable siblings, captures TTL after locks, then replaces before pacing', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-01T10:00:00.000Z'))
    const order: string[] = []
    try {
      jest.spyOn(settingsService, 'getReservationSettings').mockImplementation(async () => {
        order.push('settings')
        return settings({ staffAware: true, pacing: 1 })
      })
      jest.spyOn(assignmentService, 'lockAppointmentVenue').mockImplementation(async () => {
        order.push('venue-lock')
      })
      prismaMock.$queryRaw
        .mockImplementationOnce(async () => {
          order.push('reservation-lock')
          return [reservation()]
        })
        .mockImplementationOnce(async () => {
          order.push('siblings-lock')
          jest.setSystemTime(new Date('2026-08-01T10:00:04.000Z'))
          return [sibling]
        })
      prismaMock.slotHold.deleteMany.mockImplementation(async () => {
        order.push('siblings-delete')
        return { count: 1 }
      })
      jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockImplementation(async () => {
        order.push('capacity')
        return { reservations: 0, holds: 0 }
      })
      prismaMock.slotHold.create.mockImplementation(async ({ data }: any) => {
        order.push('insert')
        return { id: 'hold-new', expiresAt: data.expiresAt, staffId: data.staffId }
      })

      const hold = await mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
      })

      expect(order).toEqual(['settings', 'venue-lock', 'reservation-lock', 'siblings-lock', 'siblings-delete', 'capacity', 'insert'])
      expect((prismaMock.$queryRaw.mock.calls[1][0] as TemplateStringsArray).join('?')).toMatch(
        /heldForReservationId[\s\S]*ORDER BY id[\s\S]*FOR UPDATE/i,
      )
      expect((prismaMock.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?')).toMatch(
        /FROM "Reservation"[\s\S]*WHERE id = \? AND "venueId" = \?[\s\S]*FOR UPDATE/i,
      )
      expect(prismaMock.$queryRaw.mock.calls[0].slice(1)).toEqual(['reservation-1', venueId])
      expect(availabilityService.countAppointmentOccupancy).toHaveBeenCalledWith(prismaMock, {
        venueId,
        startsAt: requestedStartsAt,
        endsAt: new Date(requestedStartsAt.getTime() + 60 * 60_000),
        blockedEndsAt: new Date(requestedStartsAt.getTime() + 75 * 60_000),
        checkedAt: new Date('2026-08-01T10:00:04.000Z'),
        excludeReservationId: 'reservation-1',
      })
      expect(hold.expiresAt).toEqual(new Date('2026-08-01T10:10:04.000Z'))
      expect(prismaMock.slotHold.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ expiresAt: new Date('2026-08-01T10:10:04.000Z') }) }),
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it('deletes H1 before checking an overlapping H2 and relies on rollback to preserve H1 when the target is full', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)
    const capacity = jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 1, holds: 0 })

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
        clock: () => mintCheckedAt,
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(capacity.mock.invocationCallOrder[0])
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it.each([-60_000, 60_000])('accepts a legacy requested endsAt at the inclusive ±1 minute boundary (%i ms)', async delta => {
    prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)
    const derivedEndsAt = new Date(requestedStartsAt.getTime() + 60 * 60_000)

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
        requestedEndsAt: new Date(derivedEndsAt.getTime() + delta),
        clock: () => mintCheckedAt,
      }),
    ).resolves.toMatchObject({ id: 'hold-new' })
    expect(prismaMock.slotHold.create.mock.calls[0][0].data.endsAt).toEqual(derivedEndsAt)
  })

  it('rejects a legacy requested endsAt outside ±1 minute before deleting H1', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)
    const derivedEndsAt = new Date(requestedStartsAt.getTime() + 60 * 60_000)

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
        requestedEndsAt: new Date(derivedEndsAt.getTime() + 60_001),
      }),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it('rejects a past target against the post-lock clock even when minNoticeMin is zero, before deleting H1', async () => {
    const order: string[] = []
    prismaMock.$queryRaw
      .mockImplementationOnce(async () => {
        order.push('reservation-lock')
        return [reservation()]
      })
      .mockImplementationOnce(async () => {
        order.push('siblings-lock')
        return [sibling]
      })

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt,
        clock: () => {
          order.push('clock')
          return new Date('2026-09-02T15:00:01.000Z')
        },
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Ese horario ya pasó, elige otro.' })

    expect(order).toEqual(['reservation-lock', 'siblings-lock', 'clock'])
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it.each([
    ['off-grid', new Date('2026-09-02T15:07:00.000Z')],
    ['outside venue operating hours', new Date('2026-09-02T08:00:00.000Z')],
  ])('rejects a %s target from the authoritative venue grid before deleting H1', async (_label, targetStartsAt) => {
    prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)

    await expect(
      mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt: targetStartsAt,
        clock: () => new Date('2026-08-01T10:00:00.000Z'),
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Ese horario ya no está disponible, elige otro.' })

    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  describe('hz:dfe25992:D33 · un bar que cierra a las 2 de la mañana', () => {
    // 2026-09-02 es miércoles; el jueves está cerrado.
    const mover = async (hora: string) => {
      const config = settings({ staffAware: true, pacing: 1 })
      config.operatingHours = {
        ...config.operatingHours,
        wednesday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] },
        thursday: { enabled: false, ranges: [] },
      }
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(config)
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([reservation()] as any).mockResolvedValueOnce([sibling] as any)
      prismaMock.slotHold.create.mockImplementation(async ({ data }: any) => ({ id: 'hold-new', expiresAt: data.expiresAt, staffId: null }))
      return mintRescheduleAppointmentHold({
        venueId,
        reservationId: 'reservation-1',
        requestedStartsAt: new Date(hora),
        clock: () => mintCheckedAt,
      })
    }

    it.each([
      ['las 23:00 del miércoles', '2026-09-03T05:00:00.000Z'],
      ['las 23:30, que termina a las 0:30', '2026-09-03T05:30:00.000Z'],
      ['la 1:00 a. m. del jueves, que termina justo al cerrar', '2026-09-03T07:00:00.000Z'],
    ])('se aparta %s', async (_nombre, hora) => {
      await expect(mover(hora)).resolves.toMatchObject({ id: 'hold-new' })
    })

    it.each([
      ['la 1:30, que terminaría después de cerrar', '2026-09-03T07:30:00.000Z'],
      ['la 1:07, que no es de las horas que se ofrecen', '2026-09-03T07:07:00.000Z'],
      ['las 10:00 del jueves cerrado', '2026-09-03T16:00:00.000Z'],
    ])('no se aparta %s', async (_nombre, hora) => {
      await expect(mover(hora)).rejects.toMatchObject({ statusCode: 409, message: 'Ese horario ya no está disponible, elige otro.' })
    })
  })

  it('rereads settings/R/siblings and repeats every lock and staff gate after a serialization retry', async () => {
    const first = reservation({ duration: 60 })
    const second = reservation({ duration: 90 })
    let rawCall = 0
    prismaMock.$queryRaw.mockImplementation(async () => {
      const call = rawCall++
      if (call === 0) return [first]
      if (call === 1) return [sibling]
      if (call === 2) return [second]
      return [sibling]
    })
    prismaMock.slotHold.create
      .mockRejectedValueOnce(Object.assign(new Error('retry'), { code: 'P2034' }))
      .mockImplementationOnce(async ({ data }: any) => ({ id: 'hold-new', expiresAt: data.expiresAt, staffId: data.staffId }))

    await mintRescheduleAppointmentHold({
      venueId,
      reservationId: 'reservation-1',
      requestedStartsAt,
      clock: () => mintCheckedAt,
    })

    expect(settingsService.getReservationSettings).toHaveBeenCalledTimes(2)
    expect(assignmentService.lockAppointmentVenue).toHaveBeenCalledTimes(2)
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(4)
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledTimes(2)
    expect(assignmentService.assertStaffEligibleForPersistedProducts).toHaveBeenCalledTimes(2)
    expect(availabilityService.countAppointmentOccupancy).toHaveBeenCalledTimes(2)
    expect(prismaMock.slotHold.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.slotHold.create.mock.calls[1][0].data.endsAt).toEqual(new Date(requestedStartsAt.getTime() + 90 * 60_000))
  })
})

describe('reschedule policy and locked hold identity', () => {
  const requestedStartsAt = new Date('2026-09-02T15:00:00.000Z')
  const checkedAt = new Date('2026-08-01T10:00:00.000Z')
  const reservation = {
    id: 'reservation-1',
    venueId,
    startsAt,
    endsAt: rawEndsAt,
    // backfill documentado en el schema: sin buffer, el bloque termina con el servicio.
    blockedEndsAt: rawEndsAt,
    duration: 60,
    productId,
    productIds: [productId, 'product-2'],
    tableId: null,
    assignedStaffId: 'staff-1',
    partySize: 2,
    classSessionId: null,
    customerId: null,
    status: 'CONFIRMED',
    createdAt: startsAt,
    politicaDesde: null,
    updatedAt: startsAt,
  }
  const taggedHold = {
    id: 'hold-reschedule',
    venueId,
    startsAt: requestedStartsAt,
    endsAt: new Date(requestedStartsAt.getTime() + 60 * 60_000),
    productIds: [productId, 'product-2'],
    classSessionId: null,
    staffId: 'staff-1',
    heldForReservationId: 'reservation-1',
    windowSemantics: null,
    partySize: 2,
    expiresAt: new Date('2026-08-01T10:10:00.000Z'),
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
  })

  it('uses the supplied post-lock clock for status, toggle, and minimum-hours policy', () => {
    expect(() => assertReschedulePolicy(reservation, settings().cancellation, checkedAt)).not.toThrow()
    expect(() => assertReschedulePolicy(reservation, { ...settings().cancellation, allowCustomerReschedule: false }, checkedAt)).toThrow(
      /no permite/i,
    )
    expect(() =>
      assertReschedulePolicy(
        { ...reservation, startsAt: new Date(checkedAt.getTime() + 30 * 60_000) },
        { ...settings().cancellation, minHoursBeforeStart: 1 },
        checkedAt,
      ),
    ).toThrow(/menos de 1 horas/i)
  })

  it('captures checkedAt only after the tenant candidate row lock and accepts exact tagged identity', async () => {
    const order: string[] = []
    prismaMock.$queryRaw.mockImplementation(async () => {
      order.push('hold-lock')
      return [taggedHold]
    })

    const result = await lockAndValidateRescheduleAppointmentHold(prismaMock, {
      venueId,
      holdId: taggedHold.id,
      reservation,
      requestedStartsAt,
      settings: settings(),
      clock: () => {
        order.push('clock')
        return checkedAt
      },
    })

    expect(order).toEqual(['hold-lock', 'clock'])
    expect((prismaMock.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?')).toMatch(
      /FROM "SlotHold"[\s\S]*WHERE id = \? AND "venueId" = \?[\s\S]*FOR UPDATE/i,
    )
    expect(prismaMock.$queryRaw.mock.calls[0].slice(1)).toEqual([taggedHold.id, venueId])
    expect(result).toEqual({
      id: taggedHold.id,
      checkedAt,
      endsAt: taggedHold.endsAt,
      productIds: [productId, 'product-2'],
      staffId: 'staff-1',
    })
  })

  it.each([
    ['single legacy', { productIds: [], productId }, [productId]],
    ['multi reservation with old lead-only token', { productIds: [productId, 'product-2'], productId }, [productId]],
    ['canonical multi null token', { productIds: [productId, 'product-2'], productId }, [productId, 'product-2']],
  ])('Release B rejects %s null-token shape', async (_label, reservationProducts, holdProducts) => {
    prismaMock.$queryRaw.mockResolvedValue([{ ...taggedHold, heldForReservationId: null, staffId: null, productIds: holdProducts }] as any)
    const operation = lockAndValidateRescheduleAppointmentHold(prismaMock, {
      venueId,
      holdId: taggedHold.id,
      reservation: { ...reservation, ...reservationProducts },
      requestedStartsAt,
      settings: settings(),
      clock: () => checkedAt,
    })

    await expect(operation).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it.each([
    ['R1 token against R2', { heldForReservationId: 'reservation-other' }, {}],
    ['expired after lock wait', { expiresAt: checkedAt }, {}],
    ['class token', { classSessionId: 'class-1' }, {}],
    ['window marker', { windowSemantics: 'base' }, {}],
    ['duration/window change', { endsAt: new Date(taggedHold.endsAt.getTime() + 60_000) }, {}],
    ['party change', { partySize: 3 }, {}],
    ['product change', { productIds: [productId] }, {}],
    ['staff change', { staffId: 'staff-2' }, {}],
  ])('rejects %s as Spanish 409 and never deletes the candidate', async (_label, holdOverride, reservationOverride) => {
    prismaMock.$queryRaw.mockResolvedValue([{ ...taggedHold, ...holdOverride }] as any)

    await expect(
      lockAndValidateRescheduleAppointmentHold(prismaMock, {
        venueId,
        holdId: taggedHold.id,
        reservation: { ...reservation, ...reservationOverride },
        requestedStartsAt,
        settings: settings(),
        clock: () => checkedAt,
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.any(String) })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  // hz:dfe25992:D31: con apartado ya no hay otra revisión antes: si aquí se dijera «Tu reserva temporal ya no es válida», ella no sabría por qué.
  const conReglas = (cancellation: Partial<ReturnType<typeof settings>['cancellation']>) => ({
    ...settings(),
    cancellation: { ...settings().cancellation, ...cancellation },
  })
  const enMediaHora = new Date(checkedAt.getTime() + 30 * 60_000)
  it.each([
    ['cancelada', { status: 'CANCELLED' }, {}, 'Esta reservación ya no se puede cambiar.'],
    [
      'a menos del plazo',
      { startsAt: enMediaHora },
      { minHoursBeforeStart: 2 },
      'No puedes cambiar el horario con menos de 2 horas de anticipación.',
    ],
    [
      'el negocio ya no lo permite',
      {},
      { allowCustomerReschedule: false },
      'Este negocio no permite cambiar horarios en línea. Contacta al negocio directamente.',
    ],
  ] as const)('%s: 400 con su razón, y no toca el apartado', async (_caso, cambios, reglas, message) => {
    prismaMock.$queryRaw.mockResolvedValue([taggedHold] as any)

    await expect(
      lockAndValidateRescheduleAppointmentHold(prismaMock, {
        venueId,
        holdId: taggedHold.id,
        reservation: { ...reservation, ...cambios },
        requestedStartsAt,
        settings: conReglas(reglas),
        clock: () => checkedAt,
      }),
    ).rejects.toMatchObject({ statusCode: 400, message })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('su cita empezó, con el anticipo que pidió el personal sin usar: ya no la cambia ella (hz:0e9fdf20:D1)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([taggedHold] as any)
    prismaMock.reservation.count.mockResolvedValue(1)
    const confirma = (empieza: Date, reglas = settings()) =>
      lockAndValidateRescheduleAppointmentHold(prismaMock, {
        venueId,
        holdId: taggedHold.id,
        reservation: { ...reservation, startsAt: empieza, endsAt: new Date(empieza.getTime() + 60 * 60_000) },
        requestedStartsAt,
        settings: reglas,
        clock: () => checkedAt,
      })

    await expect(confirma(checkedAt)).rejects.toMatchObject({ statusCode: 400, message: 'Tu cita ya empezó. Llama al negocio' })
    await expect(confirma(new Date(checkedAt.getTime() - 1), conReglas({ minHoursBeforeStart: 0 }))).rejects.toMatchObject({
      message: 'Tu cita ya empezó. Llama al negocio', // y no «con menos de 0 horas»
    })
    await expect(confirma(new Date(checkedAt.getTime() + 60_000))).resolves.toMatchObject({ id: taggedHold.id })
  })
})

describe('normal appointment hold preflight and locked identity', () => {
  const liveRow = {
    id: 'hold-1',
    venueId,
    startsAt,
    endsAt: finalEndsAt,
    productIds: [productId, 'product-2'],
    classSessionId: null,
    staffId: 'staff-1',
    heldForReservationId: null,
    windowSemantics: 'base',
    expiresAt: new Date('2026-08-01T10:10:00.000Z'),
  }
  const validationArgs = {
    venueId,
    holdId: 'hold-1',
    startsAt,
    rawEndsAt,
    finalEndsAt,
    productIds: [productId, 'product-2'],
    requestedStaffWasProvided: false,
    windowSemantics: 'base' as const,
    clock: () => new Date('2026-08-01T10:00:00.000Z'),
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
  })

  it('fast-fails using only tenant existence and obvious JS expiry', async () => {
    prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'hold-1', expiresAt: liveRow.expiresAt } as any)

    await expect(fastFailLiveHold({ venueId, holdId: 'hold-1', checkedAt: new Date('2026-08-01T10:00:00.000Z') })).resolves.toEqual({
      id: 'hold-1',
    })
    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: { id: 'hold-1', venueId },
      select: { id: true, expiresAt: true },
    })
  })

  it('captures the validation clock only after the tenant-scoped row-lock query and inherits held staff', async () => {
    const order: string[] = []
    prismaMock.$queryRaw.mockImplementation(async () => {
      order.push('row-lock')
      return [liveRow]
    })

    const result = await lockAndValidateNormalAppointmentHold(prismaMock, {
      ...validationArgs,
      clock: () => {
        order.push('clock')
        return new Date('2026-08-01T10:00:00.000Z')
      },
    })

    expect(order).toEqual(['row-lock', 'clock'])
    expect(result).toEqual({ id: 'hold-1', staffId: 'staff-1', checkedAt: new Date('2026-08-01T10:00:00.000Z') })
  })

  it.each([
    ['missing', null],
    ['expired', { expiresAt: new Date('2026-08-01T10:00:00.000Z') }],
    ['class', { classSessionId: 'class-1' }],
    ['new reschedule', { heldForReservationId: 'reservation-1' }],
    ['marker upgrade', { windowSemantics: null }],
    ['product order', { productIds: ['product-2', productId] }],
    ['explicit staff mismatch', { staffId: 'staff-2' }],
  ])('rejects %s with Spanish 409 and never deletes the existing hold', async (label, override) => {
    prismaMock.$queryRaw.mockResolvedValue(override === null ? [] : ([{ ...liveRow, ...override }] as any))

    await expect(
      lockAndValidateNormalAppointmentHold(prismaMock, {
        ...validationArgs,
        ...(label === 'explicit staff mismatch' ? { requestedStaffWasProvided: true, requestedStaffId: 'staff-1' } : {}),
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.any(String) })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('rejects marker downgrade from a base hold to a legacy create and preserves the hold', async () => {
    prismaMock.$queryRaw.mockResolvedValue([liveRow] as any)

    await expect(
      lockAndValidateNormalAppointmentHold(prismaMock, {
        ...validationArgs,
        windowSemantics: undefined,
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: expect.any(String) })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('returns APPOINTMENT_WINDOW_CHANGED for a changed base final interval and preserves the hold', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ ...liveRow, endsAt: new Date(finalEndsAt.getTime() + 60_000) }] as any)

    await expect(lockAndValidateNormalAppointmentHold(prismaMock, validationArgs)).rejects.toMatchObject({
      statusCode: 409,
      code: 'APPOINTMENT_WINDOW_CHANGED',
    })
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })
})
