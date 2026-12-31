/**
 * updateReservationSettings — online-charging guard (2026-07-07, fixed 2026-07-07).
 *
 * A venue can't TRANSITION any cobro field from off → on (depositMode
 * 'none'→other, an upfront default 'at_venue'→other) unless it has a chargeable
 * e-commerce rail (canVenueChargeOnline → an active Stripe Connect merchant).
 * Turning cobro OFF, or changing non-cobro fields, is always allowed and does
 * not even run the merchant check.
 *
 * The guard compares against the CURRENT DB row, not just the incoming payload
 * — /full-testing caught a bug where a venue with cobro already configured
 * before this gate existed (legacy data) got blocked from saving ANY unrelated
 * setting, because the dashboard form always resends the full deposits/payments
 * object. Resaving an already-charging value (even switching between two
 * charging modes) is allowed; only a genuine off→on transition is blocked.
 */
import { prismaMock } from '../../../__helpers__/setup'
import {
  getReservationSettings,
  isStaffAware,
  normalizeReservationSettingsUpdate,
  updateReservationSettings,
} from '../../../../src/services/dashboard/reservationSettings.service'
import { BadRequestError, ConflictError } from '../../../../src/errors/AppError'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

const VENUE = 'v-guard-1'
const chargeableMerchant = { id: 'ecm-1', provider: { code: 'STRIPE_CONNECT' } }
const legacyChargingRow = {
  depositMode: 'deposit',
  appointmentUpfrontDefault: 'optional',
  classUpfrontDefault: 'required',
}

describe('updateReservationSettings — online-charging guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.reservationSettings.upsert.mockResolvedValue({ id: 'rs1' } as never)
  })

  it('rejects enabling a deposit mode when the venue cannot charge online', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null) // no chargeable rail
    await expect(updateReservationSettings(VENUE, { depositMode: 'deposit' })).rejects.toThrow(BadRequestError)
    await expect(updateReservationSettings(VENUE, { depositMode: 'deposit' })).rejects.toThrow(/e-?commerce|Stripe|Mercado Pago/i)
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('rejects an upfront default other than at_venue without a chargeable rail', async () => {
    // Fila guardada con todo en «Pagar en el local»: prender cualquiera de los dos es una transición real.
    prismaMock.reservationSettings.findUnique.mockResolvedValue({
      depositMode: 'none',
      appointmentUpfrontDefault: 'at_venue',
      classUpfrontDefault: 'at_venue',
    } as never)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
    await expect(updateReservationSettings(VENUE, { classUpfrontDefault: 'required' })).rejects.toThrow(BadRequestError)
    await expect(updateReservationSettings(VENUE, { appointmentUpfrontDefault: 'optional' })).rejects.toThrow(BadRequestError)
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('allows enabling cobro when the venue CAN charge', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(chargeableMerchant as never)
    await updateReservationSettings(VENUE, { depositMode: 'deposit', depositPercentage: 30 })
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('allows turning cobro OFF (none / at_venue) without a rail — guard not even triggered', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
    await updateReservationSettings(VENUE, { depositMode: 'none', classUpfrontDefault: 'at_venue' })
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
    expect(prismaMock.ecommerceMerchant.findFirst).not.toHaveBeenCalled()
  })

  it('allows non-cobro changes without checking charging capability', async () => {
    await updateReservationSettings(VENUE, { slotIntervalMin: 15 })
    expect(prismaMock.ecommerceMerchant.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
  })

  // ── Regression: bug found live by /full-testing against avoqado-wellness ──
  describe('resaving an already-charging legacy venue (no merchant)', () => {
    it('allows resending the SAME already-saved charging value untouched (the exact bug reproduced)', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(legacyChargingRow as never)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null) // still no rail
      // Mirrors the dashboard form: resends the full deposits/payments object
      // unchanged, while the operator only touched scheduling.
      await updateReservationSettings(VENUE, {
        slotIntervalMin: 35,
        depositMode: 'deposit',
        appointmentUpfrontDefault: 'optional',
        classUpfrontDefault: 'required',
      })
      expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
    })

    it('allows switching between two charging modes when already charging without a rail', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(legacyChargingRow as never)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      // deposit -> prepaid, still charging. (This used to switch to card_hold, but
      // card_hold is now rejected at write time — see the card_hold write-guard below.)
      await updateReservationSettings(VENUE, { depositMode: 'prepaid' })
      expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
    })

    it('still blocks turning a NON-charging field on for a venue only PARTIALLY charging', async () => {
      // Legacy row has deposits charging but appointments still at_venue —
      // activating appointments specifically is a genuine transition and must
      // still be blocked even though the venue already has some other cobro on.
      prismaMock.reservationSettings.findUnique.mockResolvedValue({ ...legacyChargingRow, appointmentUpfrontDefault: 'at_venue' } as never)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await expect(updateReservationSettings(VENUE, { appointmentUpfrontDefault: 'required' })).rejects.toThrow(BadRequestError)
      expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
    })
  })

  // ── The protection this guard exists for must still hold for a clean/new venue ──
  describe('activating cobro for the first time (no existing row)', () => {
    it('still blocks depositMode on a brand-new venue (no row yet) without a rail', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await expect(updateReservationSettings(VENUE, { depositMode: 'deposit' })).rejects.toThrow(BadRequestError)
      expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
    })

    // D18 (5-nov-2026, grabando tutoriales): un negocio SIN fila de ajustes ya reserva clases con
    // 'required' (default de getDefaultConfig y de la base). El panel le muestra ese valor y lo reenvía
    // al guardar CUALQUIER cosa; compararlo contra 'at_venue' daba 400 a todo el formulario (no podía ni
    // prender sus reservas en línea). Reenviar lo que ya rige no prende ningún cobro nuevo.
    it('D18: allows a brand-new venue (no row, no rail) to save while resending the class default it already runs on', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await updateReservationSettings(VENUE, {
        publicBooking: { enabled: true },
        deposits: { enabled: false, mode: 'none' },
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as never)
      expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
    })

    it('still blocks turning class prepay ON when the saved row says at_venue (genuine transition)', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue({
        depositMode: 'none',
        appointmentUpfrontDefault: 'at_venue',
        classUpfrontDefault: 'at_venue',
      } as never)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await expect(updateReservationSettings(VENUE, { classUpfrontDefault: 'required' })).rejects.toThrow(BadRequestError)
      expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
    })

    it('still blocks appointment prepay on a brand-new venue (its default is at_venue)', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await expect(updateReservationSettings(VENUE, { appointmentUpfrontDefault: 'required' })).rejects.toThrow(BadRequestError)
      expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
    })

    it('the rejection says in Spanish what is missing and the way out', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
      await expect(updateReservationSettings(VENUE, { depositMode: 'deposit' })).rejects.toThrow(/Stripe.*Pagar en el local/s)
    })

    it('allows activating cobro on a brand-new venue when it DOES have a chargeable rail', async () => {
      prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
      prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(chargeableMerchant as never)
      await updateReservationSettings(VENUE, { classUpfrontDefault: 'required' })
      expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
    })
  })
})

describe('reservation staff-aware settings', () => {
  beforeEach(() => {
    prismaMock.reservationSettings.upsert.mockResolvedValue({ id: 'rs-staff-aware' } as never)
  })

  it('keeps legacy-safe defaults and accepts a transaction client', async () => {
    const client = {
      reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      reservationDateOverride: { findMany: jest.fn().mockResolvedValue([]) },
    }

    const result = await getReservationSettings(VENUE, client as never)

    expect(result.scheduling.capacityMode).toBe('pacing')
    expect(result.publicBooking.showStaffPicker).toBe(false)
    expect(isStaffAware(result)).toBe(false)
    expect(client.reservationSettings.findUnique).toHaveBeenCalledWith({ where: { venueId: VENUE } })
  })

  it('maps only the supported per_staff value and exposes either opt-in as staff-aware', async () => {
    const storedSettings = {
      slotIntervalMin: 15,
      defaultDurationMin: 60,
      autoConfirm: true,
      maxAdvanceDays: 60,
      minNoticeMin: 60,
      noShowGraceMin: 15,
      pacingMaxPerSlot: null,
      onlineCapacityPercent: 100,
      capacityMode: 'per_staff',
      depositMode: 'none',
      depositPercentage: null,
      depositFixedAmount: null,
      depositPartySizeGte: null,
      depositPaymentWindow: null,
      appointmentUpfrontDefault: 'at_venue',
      classUpfrontDefault: 'required',
      allowCustomerCancel: true,
      minHoursBeforeCancel: 2,
      forfeitDeposit: false,
      noShowFeePercent: null,
      creditRefundMode: 'TIME_BASED',
      creditFreeRefundHoursBefore: 12,
      creditLateRefundPercent: 0,
      creditNoShowRefund: false,
      allowCustomerReschedule: true,
      waitlistEnabled: true,
      waitlistMaxSize: 50,
      waitlistPriorityMode: 'fifo',
      waitlistNotifyWindow: 30,
      remindersEnabled: true,
      reminderChannels: ['EMAIL'],
      reminderMinBefore: [120],
      publicBookingEnabled: true,
      requirePhone: true,
      requireEmail: false,
      requireAccount: false,
      showStaffPicker: false,
      googleCalendarPushEnabled: true,
      googleCalendarDualWrite: false,
      googleCalendarEventDetailLevel: 'FULL',
      googleCalendarRemoveCancelled: false,
      googleCalendarClassRosterInDescription: true,
      operatingHours: null,
    }
    prismaMock.reservationSettings.findUnique.mockResolvedValue(storedSettings as never)

    const result = await getReservationSettings(VENUE)
    expect(result.scheduling.capacityMode).toBe('per_staff')
    expect(isStaffAware(result)).toBe(true)

    prismaMock.reservationSettings.findUnique.mockResolvedValue({
      ...storedSettings,
      capacityMode: 'future_mode',
      showStaffPicker: true,
    } as never)
    const unknownMode = await getReservationSettings(VENUE)
    expect(unknownMode.scheduling.capacityMode).toBe('pacing')
    expect(isStaffAware(unknownMode)).toBe(true)
  })

  it('el plazo del depósito: el `null` anidado (una pestaña vieja del panel) no lo borra; el plano, sí (hz:0adff0ce:D5)', () => {
    expect(normalizeReservationSettingsUpdate({ deposits: { paymentWindowHrs: null } })).not.toHaveProperty('depositPaymentWindow')
    expect(normalizeReservationSettingsUpdate({ deposits: { paymentWindowHrs: 720 } })).toMatchObject({ depositPaymentWindow: 720 })
    expect(normalizeReservationSettingsUpdate({ depositPaymentWindow: null })).toMatchObject({ depositPaymentWindow: null })
  })

  it('la duración de la mesa se guarda y se regresa a automática (`null`) por los dos caminos; sin fila es automática (hz:dfe25992:D22)', async () => {
    for (const tableDurationMin of [90, null]) {
      expect(normalizeReservationSettingsUpdate({ tableDurationMin })).toEqual({ tableDurationMin })
      expect(normalizeReservationSettingsUpdate({ scheduling: { tableDurationMin } })).toEqual({ tableDurationMin })
    }
    expect(normalizeReservationSettingsUpdate({ scheduling: { slotIntervalMin: 30 } })).not.toHaveProperty('tableDurationMin')
    prismaMock.reservationSettings.findUnique.mockResolvedValueOnce(null)
    expect((await getReservationSettings(VENUE)).scheduling.tableDurationMin).toBeNull()
  })

  it('persists flat opt-ins, including false, using explicit undefined checks', async () => {
    await updateReservationSettings(VENUE, {
      capacityMode: 'per_staff',
      showStaffPicker: false,
    })

    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ capacityMode: 'per_staff', showStaffPicker: false }),
      }),
    )
  })

  it('persists nested opt-ins, including false, using explicit undefined checks', async () => {
    await updateReservationSettings(VENUE, {
      scheduling: { capacityMode: 'pacing' },
      publicBooking: { showStaffPicker: false },
    })

    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ capacityMode: 'pacing', showStaffPicker: false }),
      }),
    )
  })
})

describe('updateReservationSettings — transactional staff-aware activation gate', () => {
  const legacySettingsRow = {
    capacityMode: 'pacing',
    showStaffPicker: false,
    depositMode: 'none',
    appointmentUpfrontDefault: 'at_venue',
    classUpfrontDefault: 'at_venue',
  }

  beforeEach(() => {
    jest.useRealTimers()
    prismaMock.$executeRaw = jest.fn().mockResolvedValue(0)
    prismaMock.reservationSettings.findUnique.mockResolvedValue(legacySettingsRow as never)
    prismaMock.product.findMany.mockResolvedValue([])
    prismaMock.reservation.findMany.mockResolvedValue([])
    prismaMock.slotHold.findMany.mockResolvedValue([])
    prismaMock.reservationSettings.upsert.mockResolvedValue({ id: 'rs-activation' } as never)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it.each([
    ['capacity mode', { capacityMode: 'per_staff' }],
    ['staff picker', { showStaffPicker: true }],
  ])('rejects %s activation before locking when active appointment services are unmapped', async (_label, update) => {
    const servicios = ['Corte', 'Facial', 'Manicure', 'Masaje', 'Pedicure', 'Tinte', 'Uñas'].map((name, i) => ({
      id: `service-${i}`,
      name,
    }))
    prismaMock.product.findMany.mockResolvedValue(servicios as never)

    // hz:15ec4b14:D14: nombres que el dueño encuentra en su lista, nunca claves; y a dónde ir.
    await expect(updateReservationSettings(VENUE, update as never)).rejects.toMatchObject({
      statusCode: 400,
      code: 'SERVICES_WITHOUT_STAFF',
      message:
        'Falta decir quién atiende: Corte, Facial, Manicure, Masaje, Pedicure y 2 más. Elígelo en «Profesionistas por servicio» y vuelve a guardar.',
      details: { services: servicios },
    })

    expect(prismaMock.product.findMany).toHaveBeenCalledWith({
      where: {
        venueId: VENUE,
        type: 'APPOINTMENTS_SERVICE',
        active: true,
        deletedAt: null,
        productStaff: { none: { venueId: VENUE, staffVenue: { active: true, staff: { active: true } } } },
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    })
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled()
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('dice cuáles citas próximas no tienen a nadie: hasta 50 con lo que hace falta para asignarlas, y cuántas son en total (hz:15ec4b14:D14)', async () => {
    const cita = { status: 'CONFIRMED', startsAt: new Date('2032-01-03T16:00:00.000Z'), productId: 'corte' }
    const product = { name: 'Corte' }
    prismaMock.reservation.count.mockResolvedValue(61)
    prismaMock.reservation.findMany.mockResolvedValue([
      { ...cita, product, id: 'r-z', confirmationCode: 'RES-Z', guestName: 'Laura Pérez', customer: null },
      { ...cita, product, id: 'r-a', confirmationCode: 'RES-A', guestName: 'Sofi', customer: { firstName: 'Sofía', lastName: null } },
    ] as never)

    let failure: unknown
    try {
      await updateReservationSettings(VENUE, { capacityMode: 'per_staff' })
    } catch (error) {
      failure = error
    }

    expect(failure).toBeInstanceOf(ConflictError)
    expect(failure).toMatchObject({
      statusCode: 409,
      code: 'APPOINTMENTS_WITHOUT_STAFF',
      message: 'Hay 61 citas próximas sin nadie asignado. Pon quién atiende cada una y vuelve a guardar.',
      details: {
        confirmationCodes: ['RES-A', 'RES-Z'],
        total: 61,
        reservations: [
          { ...cita, id: 'r-z', confirmationCode: 'RES-Z', serviceName: 'Corte', customerName: 'Laura Pérez' },
          { ...cita, id: 'r-a', confirmationCode: 'RES-A', serviceName: 'Corte', customerName: 'Sofía' },
        ],
      },
    })
    expect(prismaMock.reservation.findMany.mock.calls[0][0]).toMatchObject({ take: 50, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] })
    expect(prismaMock.slotHold.findMany).not.toHaveBeenCalled()
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('rejects a live null-staff appointment hold but ignores expired and cancelled-parent holds', async () => {
    const checkedAt = new Date('2032-01-02T12:00:00.000Z')
    jest.useFakeTimers().setSystemTime(checkedAt)
    prismaMock.slotHold.findMany.mockResolvedValue([
      {
        expiresAt: new Date('2032-01-02T12:05:00.000Z'),
        heldForReservationId: 'cancelled-parent',
        heldForReservation: { status: 'CANCELLED' },
      },
      {
        expiresAt: new Date('2032-01-02T11:59:59.000Z'),
        heldForReservationId: null,
        heldForReservation: null,
      },
      {
        expiresAt: new Date('2032-01-02T12:05:00.000Z'),
        heldForReservationId: null,
        heldForReservation: null,
      },
    ] as never)

    await expect(updateReservationSettings(VENUE, { showStaffPicker: true })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/clientes reservando.*minutos/i),
    })
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('captures one UTC cutoff after the venue lock and uses it for both blocker queries', async () => {
    const beforeLock = new Date('2032-01-02T11:59:00.000Z')
    const afterLock = new Date('2032-01-02T12:00:00.000Z')
    jest.useFakeTimers().setSystemTime(beforeLock)
    let lockStatements = 0
    prismaMock.$executeRaw.mockImplementation(async () => {
      lockStatements += 1
      if (lockStatements === 2) jest.setSystemTime(afterLock)
      return 0
    })
    prismaMock.slotHold.findMany.mockResolvedValue([
      {
        expiresAt: new Date('2032-01-02T12:05:00.000Z'),
        heldForReservationId: 'cancelled-parent',
        heldForReservation: { status: 'CANCELLED' },
      },
    ] as never)

    await updateReservationSettings(VENUE, { capacityMode: 'per_staff' })

    const reservationCutoff = prismaMock.reservation.findMany.mock.calls[0][0].where.endsAt.gt
    const holdCutoff = prismaMock.slotHold.findMany.mock.calls[0][0].where.expiresAt.gt
    expect(reservationCutoff).toBe(holdCutoff)
    expect(reservationCutoff).toEqual(afterLock)
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(prismaMock.reservation.findMany.mock.invocationCallOrder[0])
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('skips the setup gate for resaves, mode switches while active, and transitions off', async () => {
    prismaMock.reservationSettings.findUnique.mockResolvedValue({
      ...legacySettingsRow,
      capacityMode: 'per_staff',
    } as never)
    prismaMock.product.findMany.mockResolvedValue([{ id: 'future-unmapped-service' }] as never)

    await updateReservationSettings(VENUE, {
      capacityMode: 'pacing',
      showStaffPicker: true,
    })
    await updateReservationSettings(VENUE, {
      capacityMode: 'pacing',
      showStaffPicker: false,
    })

    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled()
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(2)
  })

  it('normalizes once, gives nested settings precedence, and audits only after the transaction commits', async () => {
    let transactionCommitted = false
    prismaMock.$transaction.mockImplementationOnce(async (callback: (tx: typeof prismaMock) => Promise<unknown>) => {
      const result = await callback(prismaMock)
      expect(logAction).not.toHaveBeenCalled()
      transactionCommitted = true
      return result
    })

    await updateReservationSettings(VENUE, {
      capacityMode: 'per_staff',
      showStaffPicker: true,
      scheduling: { capacityMode: 'pacing' },
      publicBooking: { showStaffPicker: false },
    })

    expect(transactionCommitted).toBe(true)
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledWith({
      where: { venueId: VENUE },
      create: expect.objectContaining({ venueId: VENUE, capacityMode: 'pacing', showStaffPicker: false }),
      update: expect.objectContaining({ capacityMode: 'pacing', showStaffPicker: false }),
      omit: { politicasAnteriores: true }, // hz:2790c379:D2: el historial no sale en la respuesta
    })
    expect(logAction).toHaveBeenCalledTimes(1)
  })
})

/**
 * card_hold write-guard (2026-07-29).
 *
 * `card_hold` exists in the enum/schema (DepositStatus.CARD_HOLD) but its charge
 * path was never built — the public controller and the consumer service both
 * throw on it. Before this guard, the dashboard/API/MCP happily SAVED it, and
 * from that moment every public/app booking for the venue returned 400 (a
 * config-trap found during the Square competitive sweep: Square cannot do card
 * holds at all, so this option stays visible-but-disabled as a teaser). The
 * write guard is the backstop: saving card_hold must fail loudly, BEFORE any
 * merchant checks or DB writes.
 */
describe('updateReservationSettings — card_hold write-guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.reservationSettings.upsert.mockResolvedValue({ id: 'rs1' } as never)
  })

  it('rejects card_hold via the FLAT payload, even when the venue CAN charge online', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(chargeableMerchant as never)
    await expect(updateReservationSettings(VENUE, { depositMode: 'card_hold' })).rejects.toThrow(BadRequestError)
    await expect(updateReservationSettings(VENUE, { depositMode: 'card_hold' })).rejects.toThrow(/retención de tarjeta/i)
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('rejects card_hold via the NESTED payload (dashboard form shape)', async () => {
    await expect(updateReservationSettings(VENUE, { deposits: { mode: 'card_hold' } })).rejects.toThrow(BadRequestError)
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it('rejects BEFORE the merchant-rail check — the guard is pure input validation', async () => {
    await expect(updateReservationSettings(VENUE, { depositMode: 'card_hold' })).rejects.toThrow(BadRequestError)
    expect(prismaMock.ecommerceMerchant.findFirst).not.toHaveBeenCalled()
  })

  // Regression: the two supported charging modes still save.
  it('still allows deposit and prepaid when the venue can charge', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(chargeableMerchant as never)
    await updateReservationSettings(VENUE, { depositMode: 'prepaid', depositPercentage: 100 })
    await updateReservationSettings(VENUE, { deposits: { mode: 'deposit', fixedAmount: 100 } })
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(2)
  })
})

// hz:0ce0cab8:D14: «Prepago total» o «Depósito parcial» sin monto ni porcentaje se guardaba y no cobraba nada, sin avisar.
describe('updateReservationSettings — un depósito necesita monto o porcentaje', () => {
  const guardado = (fila: object | null) => prismaMock.reservationSettings.findUnique.mockResolvedValue(fila as never)
  const sinMonto = { depositMode: 'prepaid', depositFixedAmount: null, depositPercentage: null }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.reservationSettings.upsert.mockResolvedValue({ id: 'rs1' } as never)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(chargeableMerchant as never)
  })

  it.each([
    ['sin fila guardada', null, { depositMode: 'prepaid' }],
    [
      'con todo vacío (como lo manda el panel)',
      { depositMode: 'none' },
      { deposits: { mode: 'prepaid', fixedAmount: null, percentageOfTotal: null } },
    ],
    ['en cero', { depositMode: 'none' }, { depositMode: 'deposit', depositFixedAmount: 0, depositPercentage: 0 }],
    ['al vaciar el monto de uno que sí cobraba', { ...sinMonto, depositFixedAmount: 100 }, { depositFixedAmount: null }],
  ])('no deja prenderlo %s', async (_caso, fila, cambio) => {
    guardado(fila)
    await expect(updateReservationSettings(VENUE, cambio as never)).rejects.toThrow(/monto fijo o un porcentaje/)
    expect(prismaMock.reservationSettings.upsert).not.toHaveBeenCalled()
  })

  it.each([
    ['con porcentaje', { depositMode: 'none' }, { depositMode: 'prepaid', depositPercentage: 100 }],
    ['con el monto que ya estaba guardado', { depositMode: 'none', depositFixedAmount: 100 }, { depositMode: 'deposit' }],
    ['al apagarlo', { ...sinMonto, depositFixedAmount: 100 }, { depositMode: 'none', depositFixedAmount: null }],
    ['quien ya lo tenía sin monto guarda otra cosa', sinMonto, { slotIntervalMin: 30, ...sinMonto }],
  ])('sí guarda %s', async (_caso, fila, cambio) => {
    guardado(fila)
    await updateReservationSettings(VENUE, cambio as never)
    expect(prismaMock.reservationSettings.upsert).toHaveBeenCalledTimes(1)
  })
})

// hz:0ce0cab8:D13: la MCP manda «email» y el envío sólo conoce «EMAIL».
it('guarda los canales de recordatorio en mayúsculas', () => {
  expect(normalizeReservationSettingsUpdate({ reminderChannels: ['email', 'WHATSAPP'] }).reminderChannels).toEqual(['EMAIL', 'WHATSAPP'])
  expect(normalizeReservationSettingsUpdate({ reminders: { channels: ['sms'] } }).reminderChannels).toEqual(['SMS'])
})
