/**
 * hz:ea4f509b:D7 — La cita con anticipo en línea nace pagada. `createReservation` gana las opciones que usan el ensayo y la creación
 * de la cita pagada: `identidad`, `nacePagada`, `bloqueAceptado` y `apartadoDePago`, y el choque final de profesionista (alta y
 * edición) cuenta los apartados de pago vivos. Lo de hoy (sin las opciones) no cambia.
 */
// hz:79185340:D6: la vigencia desde la primera clase se prueba contra la base real; aquí sólo importa quién la recalcula.
jest.mock('@/services/credits/vigenciaDesdePrimeraClase', () => ({
  ...jest.requireActual('@/services/credits/vigenciaDesdePrimeraClase'),
  recalcularVigenciaDeReservas: jest.fn(async () => undefined),
}))
import {
  createReservation,
  updateReservation,
  type BloqueAceptado,
  type CreateReservationInput,
  type ReservationWriteContext,
} from '@/services/dashboard/reservation.dashboard.service'
import * as reservationSettingsService from '@/services/dashboard/reservationSettings.service'
import * as reservationAvailabilityService from '@/services/dashboard/reservationAvailability.service'
import * as appointmentStaffAssignmentService from '@/services/dashboard/appointmentStaffAssignment.service'
import * as appointmentWindowService from '@/services/reservation/resolveAppointmentWindow'
import * as appointmentSlotHoldService from '@/services/reservation/appointmentSlotHold.service'
import * as modifierService from '@/services/reservation/resolveModifierSelections'
import * as calendarOutboxService from '@/services/google-calendar/outbox.service'
import * as customerBookingAccessService from '@/services/public/customerBookingAccess.service'
import { getDefaultOperatingHours, type ReservationConfig } from '@/services/dashboard/reservationSettings.service'
import { BadRequestError } from '@/errors/AppError'
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'

const NEGOCIO = 'negocio-d7'
const SERVICIO = 'servicio-d7'
const APARTADO = 'apartado-d7'
const CITA_POR_PAGAR = 'cita-por-pagar-d7'

function ajustes(o: { minNoticeMin?: number; capacityMode?: 'pacing' | 'per_staff'; showStaffPicker?: boolean; deposits?: object } = {}) {
  return {
    scheduling: {
      slotIntervalMin: 15,
      defaultDurationMin: 60,
      autoConfirm: true,
      maxAdvanceDays: 365,
      minNoticeMin: o.minNoticeMin ?? 0,
      noShowGraceMin: 15,
      nightlyOutreachEnabled: false,
      pacingMaxPerSlot: null,
      onlineCapacityPercent: 100,
      capacityMode: o.capacityMode ?? 'pacing',
    },
    deposits: {
      enabled: false,
      mode: 'none',
      percentageOfTotal: null,
      fixedAmount: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 60,
      ...o.deposits,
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
      showStaffPicker: o.showStaffPicker ?? false,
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
    operatingHours: getDefaultOperatingHours(),
  } as unknown as ReservationConfig
}

// Una cita a dos días: 60 min de servicio, 15 de un extra y 30 de preparación. La página manda los 75 (hz:390a177e:D1).
const inicio = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 2 * 86_400_000)
const finAceptado = new Date(inicio.getTime() + 75 * 60_000)
const finDelBloque = new Date(inicio.getTime() + 105 * 60_000)

const solicitud = (o: Partial<CreateReservationInput> = {}): CreateReservationInput => ({
  startsAt: inicio,
  endsAt: finAceptado,
  duration: 75,
  channel: 'WEB',
  productId: SERVICIO,
  productIds: [SERVICIO],
  guestName: 'Clienta en línea',
  guestPhone: '5512345678',
  modifierSelections: [{ productId: SERVICIO, modifierId: 'extra-1', quantity: 2 }],
  ...o,
})

const bloque = (o: Partial<BloqueAceptado> = {}): BloqueAceptado => ({
  finalEndsAt: finAceptado.toISOString(),
  blockedEndsAt: finDelBloque.toISOString(),
  duration: 75,
  assignedStaffId: null,
  extras: [{ productId: SERVICIO, modifierId: 'extra-1', name: 'Mascarilla', quantity: 2, price: '150.00' }],
  ...o,
})

const pagada = {
  monto: new Prisma.Decimal('250.00'),
  paymentIntentId: 'pi_d7',
  checkoutSessionId: 'cs_d7',
  ecommerceMerchantId: 'comercio-d7',
  pagadaEn: new Date('2026-12-07T18:00:00.000Z'),
  aceptadaEn: new Date('2026-12-07T17:50:00.000Z'),
}

const identidad = { id: 'cita-d7', confirmationCode: 'RES-PAGAD7', cancelSecret: 'secreto-d7' }

const filaDelApartado = (o: Record<string, unknown> = {}) => ({
  id: APARTADO,
  venueId: NEGOCIO,
  startsAt: inicio,
  endsAt: finDelBloque,
  productIds: [SERVICIO],
  classSessionId: null,
  staffId: null,
  heldForReservationId: null,
  windowSemantics: null,
  expiresAt: new Date(Date.now() + 3_600_000),
  citaPorPagarId: CITA_POR_PAGAR,
  ...o,
})

/** Lo que quedó escrito en la fila de la cita. */
const guardado = () => (prismaMock.reservation.create.mock.calls[0][0] as any).data

const ESPERA_APARTADO_INVALIDO = { statusCode: 409, message: 'Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.' }

describe('D7 · createReservation: la cita nace pagada', () => {
  let ventana: jest.SpyInstance
  let extras: jest.SpyInstance
  let asignar: jest.SpyInstance
  let elegible: jest.SpyInstance

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes())
    // El horario del negocio tiene sus pruebas en horario-con-la-pagina-abierta (hz:7adb287b:D1).
    jest.spyOn(appointmentSlotHoldService, 'exigirHorarioDelNegocio').mockResolvedValue()
    jest.spyOn(customerBookingAccessService, 'assertCustomerCanCreateReservation').mockResolvedValue(undefined as any)
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligible').mockResolvedValue()
    jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
    jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })
    asignar = jest.spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment').mockResolvedValue('prof-reasignada')
    elegible = jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
    ventana = jest.spyOn(appointmentWindowService, 'resolveAppointmentWindow')
    jest.spyOn(appointmentWindowService, 'assertLegacyAppointmentDurationFloor').mockResolvedValue()
    // El catálogo de HOY dice otro precio del extra (lo aceptado fue $150).
    extras = jest.spyOn(modifierService, 'resolveModifierSelections').mockResolvedValue({
      persistRows: [{ productId: SERVICIO, modifierId: 'extra-1', name: 'Mascarilla', quantity: 2, price: new Prisma.Decimal('200.00') }],
      totalDelta: new Prisma.Decimal('400.00'),
      totalDurationDelta: 15,
    })
    prismaMock.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(prismaMock) : fn))
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: SERVICIO,
        price: new Prisma.Decimal('500.00'),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
        bufferAfterMin: 30,
      },
    ] as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue({ venue: { organizationId: 'org-d7' } } as any)
    prismaMock.reservation.findUnique.mockResolvedValue(null)
    prismaMock.slotHold.findFirst.mockResolvedValue(null)
    prismaMock.reservation.create.mockImplementation(async ({ data }: any) => ({ id: 'cita-generada', ...data }))
  })

  const alta = (contexto: Partial<ReservationWriteContext>, entrada: Partial<CreateReservationInput> = {}) =>
    createReservation(NEGOCIO, solicitud(entrada), { writeOrigin: 'PUBLIC', ...contexto } as ReservationWriteContext)

  // ── nacePagada ──────────────────────────────────────────────────────────────
  it('nacePagada inserta CONFIRMED/PAID con statusLog CONFIRMED y sin depositExpiresAt', async () => {
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(ajustes({ deposits: { enabled: true, mode: 'deposit', fixedAmount: 999 } }))

    await alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque() })

    const fila = guardado()
    expect(fila).toMatchObject({
      status: 'CONFIRMED',
      depositAmount: new Prisma.Decimal('250.00'),
      depositStatus: 'PAID',
      depositPaidAt: pagada.pagadaEn,
      politicaDesde: pagada.aceptadaEn, // hz:2790c379:D2
      depositProcessorRef: 'pi_d7',
      checkoutSessionId: 'cs_d7',
      ecommerceMerchantId: 'comercio-d7',
      depositExpiresAt: null,
    })
    expect(fila.confirmedAt).toBeInstanceOf(Date)
    expect(fila.idempotencyKey).toBeUndefined()
    expect(fila.statusLog).toEqual([expect.objectContaining({ status: 'CONFIRMED' })])
  })

  it('nacePagada no revisa la ventana: una cita aceptada a 61 min con aviso de 90 se crea', async () => {
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes({ minNoticeMin: 90 }))
    const pronto = new Date(Date.now() + 61 * 60_000)
    const b = bloque({
      finalEndsAt: new Date(pronto.getTime() + 75 * 60_000).toISOString(),
      blockedEndsAt: new Date(pronto.getTime() + 105 * 60_000).toISOString(),
    })

    await expect(
      alta({ identidad, nacePagada: pagada, bloqueAceptado: b }, { startsAt: pronto, endsAt: new Date(pronto.getTime() + 3_600_000) }),
    ).resolves.toBeDefined()
    expect(guardado().status).toBe('CONFIRMED')
  })

  it('regresión: sin nacePagada la ventana se sigue revisando (61 min con aviso de 90 se rechaza)', async () => {
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes({ minNoticeMin: 90 }))
    const pronto = new Date(Date.now() + 61 * 60_000)

    await expect(alta({}, { startsAt: pronto, endsAt: new Date(pronto.getTime() + 3_600_000) })).rejects.toThrow(
      '90 minutos de anticipación',
    )
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  // ── identidad ───────────────────────────────────────────────────────────────
  it('identidad: la cita usa el id, el código y el cancelSecret dados', async () => {
    await alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque() })

    expect(guardado()).toMatchObject({ id: 'cita-d7', confirmationCode: 'RES-PAGAD7', cancelSecret: 'secreto-d7' })
  })

  it('identidad: si otra cita ya tiene el código, se genera otro y se conservan el id y el cancelSecret', async () => {
    prismaMock.reservation.findUnique.mockResolvedValue({ id: 'otra-cita' } as any)

    await alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque() })

    const fila = guardado()
    expect(fila.confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(fila.confirmationCode).not.toBe('RES-PAGAD7')
    expect(fila).toMatchObject({ id: 'cita-d7', cancelSecret: 'secreto-d7' })
  })

  // ── bloqueAceptado ──────────────────────────────────────────────────────────
  it('bloqueAceptado guarda los extras con el precio aceptado aunque el catálogo diga otro', async () => {
    await alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque() })

    expect(extras).not.toHaveBeenCalled()
    expect(prismaMock.reservationModifier.createMany).toHaveBeenCalledWith({
      data: [
        {
          reservationId: 'cita-d7',
          productId: SERVICIO,
          modifierId: 'extra-1',
          name: 'Mascarilla',
          quantity: 2,
          price: new Prisma.Decimal('150.00'),
        },
      ],
    })
    expect(guardado()).toMatchObject({ startsAt: inicio, endsAt: finAceptado, blockedEndsAt: finDelBloque, duration: 75 })
  })

  it('bloqueAceptado no vuelve a resolver un extra desactivado', async () => {
    extras.mockRejectedValue(new BadRequestError('Uno o más extras ya no están disponibles'))

    await expect(alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque() })).resolves.toBeDefined()

    expect(extras).not.toHaveBeenCalled()
    expect(ventana).not.toHaveBeenCalled()
    expect(appointmentWindowService.assertLegacyAppointmentDurationFloor).not.toHaveBeenCalled()
    expect(prismaMock.reservationModifier.createMany).toHaveBeenCalled()
  })

  // ── apartadoDePago ──────────────────────────────────────────────────────────
  it('apartadoDePago acepta un apartado cuyo endsAt es el blockedEndsAt; sin la bandera, invalidHold', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado()] as any).mockResolvedValue([])
    await alta({
      identidad,
      nacePagada: pagada,
      bloqueAceptado: bloque(),
      appointmentHoldId: APARTADO,
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
    })
    expect(prismaMock.reservation.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: APARTADO, venueId: NEGOCIO } })

    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado()] as any).mockResolvedValue([])
    await expect(alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque(), appointmentHoldId: APARTADO })).rejects.toMatchObject(
      ESPERA_APARTADO_INVALIDO,
    )
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('sin la bandera, un apartado normal cuyo endsAt es el blockedEndsAt sigue siendo inválido', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ citaPorPagarId: null })] as any).mockResolvedValue([])

    await expect(alta({ appointmentHoldId: APARTADO })).rejects.toMatchObject(ESPERA_APARTADO_INVALIDO)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('una segunda alta (créditos o pago en el local) con el apartado de una cita por pagar → invalidHold y el apartado sigue', async () => {
    // El apartado con la ventana exacta de esta alta: lo único que lo invalida es que es de la cita por pagar.
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ endsAt: finAceptado })] as any).mockResolvedValue([])

    await expect(alta({ appointmentHoldId: APARTADO })).rejects.toMatchObject(ESPERA_APARTADO_INVALIDO)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it.each([
    ['es de otra cita por pagar', { citaPorPagarId: 'otra-cita-por-pagar' }],
    ['no es de ninguna cita por pagar', { citaPorPagarId: null }],
  ])('apartadoDePago rechaza el apartado que %s', async (_caso, fila) => {
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado(fila)] as any).mockResolvedValue([])

    await expect(
      alta({
        identidad,
        nacePagada: pagada,
        bloqueAceptado: bloque(),
        appointmentHoldId: APARTADO,
        apartadoDePago: { checkoutId: CITA_POR_PAGAR },
      }),
    ).rejects.toMatchObject(ESPERA_APARTADO_INVALIDO)
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  // ── A5: la profesionista y la ventana del bloque ────────────────────────────
  it('A5 base: con windowSemantics congelado en base, la cita usa el bloque sin volver a resolver la ventana', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ windowSemantics: 'base' })] as any).mockResolvedValue([])

    await alta({
      identidad,
      nacePagada: pagada,
      bloqueAceptado: bloque(),
      windowSemantics: 'base',
      appointmentHoldId: APARTADO,
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
    })

    expect(ventana).not.toHaveBeenCalled()
    expect(guardado()).toMatchObject({ endsAt: finAceptado, blockedEndsAt: finDelBloque, duration: 75 })
  })

  it('A5 asignada por el sistema: se valida la profesionista del bloque sin reasignar', async () => {
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes({ capacityMode: 'per_staff' }))
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ staffId: 'prof-sistema' })] as any).mockResolvedValue([])

    await alta({
      identidad,
      nacePagada: pagada,
      bloqueAceptado: bloque({ assignedStaffId: 'prof-sistema' }),
      appointmentHoldId: APARTADO,
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
    })

    expect(asignar).not.toHaveBeenCalled()
    expect(elegible).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ staffId: 'prof-sistema', productIds: [SERVICIO], excludeHoldId: APARTADO }),
    )
    expect(guardado().assignedStaffId).toBe('prof-sistema')
  })

  it('A5 apartado vencido con el selector apagado: la profesionista del bloque se valida y la cita se crea', async () => {
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(ajustes({ capacityMode: 'per_staff', showStaffPicker: false }))

    await alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque({ assignedStaffId: 'prof-sistema' }) })

    expect(asignar).not.toHaveBeenCalled()
    expect(elegible).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ staffId: 'prof-sistema', excludeHoldId: undefined }))
    expect(guardado().assignedStaffId).toBe('prof-sistema')
  })

  it('A5: si la profesionista del bloque ya no puede, la cita no se crea', async () => {
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes({ capacityMode: 'per_staff' }))
    elegible.mockRejectedValue(Object.assign(new Error('ocupada'), { statusCode: 409 }))

    await expect(alta({ identidad, nacePagada: pagada, bloqueAceptado: bloque({ assignedStaffId: 'prof-sistema' }) })).rejects.toThrow(
      'ocupada',
    )
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  // ── S1: el ensayo lee lo que se guardó ─────────────────────────────────────
  it('enLaMismaTransaccion recibe la cita recién insertada y los extras que se guardaron', async () => {
    const enLaMisma = jest.fn().mockResolvedValue(undefined)

    await alta({ identidad, bloqueAceptado: bloque(), nacePagada: pagada, enLaMismaTransaccion: enLaMisma })

    expect(enLaMisma).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ id: 'cita-d7', blockedEndsAt: finDelBloque }), [
      expect.objectContaining({ modifierId: 'extra-1', quantity: 2, price: new Prisma.Decimal('150.00') }),
    ])
  })

  // ── el choque final cuenta los apartados de pago ───────────────────────────
  it('el choque final del alta busca apartados de pago de la profesionista con el bloque completo y excluye el propio', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ staffId: 'prof-1' })] as any).mockResolvedValue([])

    await alta({
      identidad,
      nacePagada: pagada,
      bloqueAceptado: bloque({ assignedStaffId: 'prof-1' }),
      appointmentHoldId: APARTADO,
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
    })

    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: {
        // G2: la agenda de la profesionista es de toda la organización: apartados de pago de cualquiera de sus sucursales.
        venue: { organization: { venues: { some: { id: NEGOCIO } } } },
        staffId: 'prof-1',
        expiresAt: { gt: expect.any(Date) },
        startsAt: { lt: finDelBloque },
        endsAt: { gt: inicio },
        id: { not: APARTADO },
        reservationCheckout: { is: { status: 'ESPERANDO_PAGO', id: { not: CITA_POR_PAGAR } } },
      },
      select: { id: true },
    })
  })

  it('m1: la finalización sin su apartado (segundo intento) no choca con el apartado de su propia cita por pagar', async () => {
    await alta({
      identidad,
      nacePagada: pagada,
      bloqueAceptado: bloque({ assignedStaffId: 'prof-1' }),
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
    })

    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: {
        // G2: la agenda de la profesionista es de toda la organización: apartados de pago de cualquiera de sus sucursales.
        venue: { organization: { venues: { some: { id: NEGOCIO } } } },
        staffId: 'prof-1',
        expiresAt: { gt: expect.any(Date) },
        startsAt: { lt: finDelBloque },
        endsAt: { gt: inicio },
        reservationCheckout: { is: { status: 'ESPERANDO_PAGO', id: { not: CITA_POR_PAGAR } } },
      },
      select: { id: true },
    })
    expect(prismaMock.reservation.create).toHaveBeenCalledTimes(1)
  })

  it('m6: con apartadoDePago, un apartado cuyo endsAt no es ni el fin esperado ni el del bloque sigue siendo inválido', async () => {
    const otroFin = new Date(finDelBloque.getTime() + 15 * 60_000)
    prismaMock.$queryRaw.mockResolvedValueOnce([filaDelApartado({ endsAt: otroFin })] as any).mockResolvedValue([])

    await expect(
      alta({
        identidad,
        nacePagada: pagada,
        bloqueAceptado: bloque(),
        appointmentHoldId: APARTADO,
        apartadoDePago: { checkoutId: CITA_POR_PAGAR },
      }),
    ).rejects.toMatchObject(ESPERA_APARTADO_INVALIDO)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('RECEPCIÓN no puede crear una cita cuya preparación cruza el apartado de pago de la misma profesionista', async () => {
    prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'apartado-ajeno' } as any)

    await expect(
      createReservation(NEGOCIO, solicitud({ channel: 'DASHBOARD', assignedStaffId: 'prof-1' }), { writeOrigin: 'DASHBOARD' }, 'recepcion'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario ya está reservado para este miembro del equipo. Elige otro horario.',
      code: 'STAFF_TIME_CONFLICT',
    })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  // ── regresión: sin las opciones nuevas, el alta de hoy ─────────────────────
  it('sin las opciones nuevas, el alta pública calcula depósito y PENDING como hoy', async () => {
    const enLaMisma = jest.fn().mockResolvedValue(undefined)

    await alta({
      paymentPolicyOverride: {
        deposits: {
          enabled: true,
          mode: 'deposit',
          fixedAmount: 200,
          percentageOfTotal: null,
          requiredForPartySizeGte: null,
          paymentWindowHrs: 60,
        },
      },
      enLaMismaTransaccion: enLaMisma,
    })

    const fila = guardado()
    expect(fila).toMatchObject({ status: 'PENDING', depositAmount: new Prisma.Decimal(200), depositStatus: 'PENDING' })
    expect(fila.depositExpiresAt).toBeInstanceOf(Date)
    expect(fila.idempotencyKey).toMatch(/^reservation:.+:deposit:v1$/)
    expect(fila.confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(fila).not.toHaveProperty('id')
    expect(fila).not.toHaveProperty('cancelSecret')
    expect(fila).not.toHaveProperty('depositPaidAt')
    expect(extras).toHaveBeenCalledTimes(1)
    // Los extras salen del catálogo de hoy, como siempre.
    expect(prismaMock.reservationModifier.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ price: new Prisma.Decimal('200.00') })],
    })
    expect(enLaMisma).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ id: 'cita-generada' }), expect.any(Array))
  })
})

describe('D7 · updateReservation: mover una cita no cruza un apartado de pago', () => {
  const original = {
    id: 'cita-de-recepcion',
    venueId: NEGOCIO,
    startsAt: new Date(inicio.getTime() - 3 * 3_600_000),
    endsAt: new Date(inicio.getTime() - 2 * 3_600_000),
    blockedEndsAt: new Date(inicio.getTime() - 2 * 3_600_000 + 30 * 60_000),
    duration: 60,
    productId: SERVICIO,
    productIds: [SERVICIO],
    tableId: null,
    assignedStaffId: 'prof-1',
    partySize: 1,
    classSessionId: null,
    status: 'CONFIRMED',
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(ajustes())
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(original as any)
    jest.spyOn(appointmentSlotHoldService, 'lockTaggedRescheduleSiblings').mockResolvedValue([])
    jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
    prismaMock.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(prismaMock) : fn))
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
    prismaMock.product.findFirst.mockResolvedValue({
      id: SERVICIO,
      price: new Prisma.Decimal(500),
      eventCapacity: null,
      type: 'APPOINTMENTS_SERVICE',
    } as any)
    prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 30 }] as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue({ venue: { organizationId: 'org-d7' } } as any)
    prismaMock.slotHold.findFirst.mockResolvedValue(null)
    prismaMock.reservation.update.mockImplementation(async ({ data }: any) => ({ ...original, ...data, confirmationCode: 'RES-RECEP1' }))
  })

  const finDelServicio = new Date(inicio.getTime() + 60 * 60_000)
  const mover = () =>
    updateReservation(NEGOCIO, original.id, { startsAt: inicio, endsAt: finDelServicio }, { writeOrigin: 'DASHBOARD' }, 'recepcion')

  it('RECEPCIÓN no puede MOVER una cita cuya preparación cruza el apartado de pago de la misma profesionista', async () => {
    prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'apartado-ajeno' } as any)

    await expect(mover()).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario está apartado para este miembro del equipo: un cliente lo está pagando en línea.',
    })
    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        venue: { organization: { venues: { some: { id: NEGOCIO } } } },
        staffId: 'prof-1',
        startsAt: { lt: new Date(finDelServicio.getTime() + 30 * 60_000) },
        endsAt: { gt: inicio },
        reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } },
      }),
      select: { id: true },
    })
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
  })

  it('regresión: sin apartado de pago la cita se mueve como hoy', async () => {
    await expect(mover()).resolves.toMatchObject({ startsAt: inicio })
    expect(prismaMock.reservation.update).toHaveBeenCalledTimes(1)
  })
})
