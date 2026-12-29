/**
 * hz:0adff0ce:D6 · El depósito general del negocio es de las reservas EN LÍNEA. La cita que agenda el personal (panel, POS o MCP) no
 * tiene por dónde cobrárselo a la clienta: nacía «Pendiente» y el barrido la cancelaba sola al vencer el plazo.
 */
import { createReservation, type WriteOrigin } from '@/services/dashboard/reservation.dashboard.service'
import * as reservationSettingsService from '@/services/dashboard/reservationSettings.service'
import * as calendarOutboxService from '@/services/google-calendar/outbox.service'
import * as customerBookingAccessService from '@/services/public/customerBookingAccess.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'

const NEGOCIO = 'negocio-d6'
const inicio = new Date(Date.now() + 2 * 86_400_000)

const negocio = (autoConfirm: boolean) => ({
  scheduling: {
    autoConfirm,
    minNoticeMin: 0,
    maxAdvanceDays: 365,
    pacingMaxPerSlot: null,
    onlineCapacityPercent: 100,
    capacityMode: 'pacing',
  },
  deposits: {
    enabled: true,
    mode: 'deposit',
    fixedAmount: 100,
    percentageOfTotal: null,
    requiredForPartySizeGte: null,
    paymentWindowHrs: 60,
  },
  publicBooking: { showStaffPicker: false },
})

const agendar = async (writeOrigin: WriteOrigin, channel: 'DASHBOARD' | 'WALK_IN' | 'PHONE' | 'WEB' | 'APP' = 'DASHBOARD') => {
  await createReservation(
    NEGOCIO,
    { startsAt: inicio, endsAt: new Date(inicio.getTime() + 3_600_000), duration: 60, channel, partySize: 2, guestName: 'Clienta' },
    { writeOrigin },
    writeOrigin === 'DASHBOARD' || writeOrigin === 'MCP' ? 'recepcion' : undefined,
  )
  return (prismaMock.reservation.create.mock.calls[0][0] as any).data
}

describe('D6 · con el depósito prendido, ¿a quién se le pide?', () => {
  let ajustes: jest.SpyInstance

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    ajustes = jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(negocio(true) as any)
    jest.spyOn(customerBookingAccessService, 'assertCustomerCanCreateReservation').mockResolvedValue(undefined as any)
    jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
    prismaMock.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(prismaMock) : fn))
    prismaMock.$queryRaw.mockResolvedValue([])
    // Otro giro: estas pruebas no son de la mesa en línea (hz:dfe25992:D22), que tiene las suyas.
    prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ type: 'OTHER', timezone: 'UTC' } as any)
    prismaMock.reservation.findUnique.mockResolvedValue(null)
    prismaMock.reservation.create.mockImplementation(async ({ data }: any) => ({ id: 'cita', ...data }))
  })

  it.each([
    ['DASHBOARD', 'DASHBOARD'],
    ['DASHBOARD', 'WALK_IN'],
    ['DASHBOARD', 'PHONE'],
    ['DASHBOARD', 'WEB'],
    ['MCP', 'DASHBOARD'],
  ] as const)('la agenda el personal (%s, canal %s) → confirmada, sin depósito ni plazo que la cancele', async (origen, canal) => {
    const cita = await agendar(origen, canal)

    expect(cita).toMatchObject({ status: 'CONFIRMED', depositAmount: null, depositStatus: null, depositExpiresAt: null })
    expect(cita.idempotencyKey).toBeUndefined()
    expect(cita.confirmedAt).toBeInstanceOf(Date)
  })

  it('con la confirmación automática apagada, la del personal queda pendiente de confirmar, también sin depósito', async () => {
    ajustes.mockResolvedValue(negocio(false) as any)

    expect(await agendar('DASHBOARD')).toMatchObject({
      status: 'PENDING',
      depositAmount: null,
      depositStatus: null,
      depositExpiresAt: null,
    })
  })

  it.each([
    ['PUBLIC', 'WEB'],
    ['CONSUMER', 'APP'],
  ] as const)('la reserva la clienta en línea (%s) → sigue naciendo pendiente con su depósito y su plazo', async (origen, canal) => {
    const cita = await agendar(origen, canal)

    expect(cita).toMatchObject({ status: 'PENDING', depositAmount: new Prisma.Decimal(100), depositStatus: 'PENDING' })
    expect(cita.depositExpiresAt).toBeInstanceOf(Date)
    expect(cita.idempotencyKey).toMatch(/^reservation:.+:deposit:v1$/)
  })
})
