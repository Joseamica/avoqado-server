/**
 * Kiosco de llegadas: si el personal cambia el teléfono o el correo de una reserva o de una ficha, la marca
 * `contactEditedByStaffAt` se guarda en LA MISMA escritura (nunca en otra, que podría perderse a medias).
 */
import { updateCustomer } from '@/services/dashboard/customer.dashboard.service'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import * as slotHold from '@/services/reservation/appointmentSlotHold.service'
import * as staffAssign from '@/services/dashboard/appointmentStaffAssignment.service'
import * as calendarOutbox from '@/services/google-calendar/outbox.service'
import * as settings from '@/services/dashboard/reservationSettings.service'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/customer/consent.service', () => ({
  __esModule: true,
  grantMarketingConsent: jest.fn(),
  revokeMarketingConsent: jest.fn(),
}))

const ficha = (o: Record<string, unknown> = {}) => ({
  id: 'c1',
  venueId: 'v1',
  active: true,
  email: 'ana@ejemplo.mx',
  phone: '+525512345665',
  marketingConsent: false,
  ...o,
})

describe('updateCustomer · marca de contacto cambiado por el personal', () => {
  beforeEach(() => {
    prismaMock.customer.findFirst.mockResolvedValueOnce(ficha() as any).mockResolvedValue(null)
    prismaMock.customer.update.mockResolvedValue(ficha() as any)
    // Nadie más con ese teléfono en otro formato; la ficha, al guardar, sigue activa (hz:575c6f3a:D1).
    prismaMock.$queryRaw.mockImplementation(((sql: TemplateStringsArray) =>
      Promise.resolve(sql.join('').includes('FOR NO KEY UPDATE') ? [{ active: true }] : [])) as any)
  })
  const dataEscrita = () => (prismaMock.customer.update.mock.calls[0][0] as any).data

  it('con performedBy cambiando el teléfono ⇒ contactEditedByStaffAt en la misma llamada a customer.update', async () => {
    await updateCustomer('v1', 'c1', { phone: '+525599990000' }, 'staff1')
    expect(prismaMock.customer.update).toHaveBeenCalledTimes(1)
    expect(dataEscrita().contactEditedByStaffAt).toBeInstanceOf(Date)
    expect(dataEscrita().phone).toBe('+525599990000')
  })

  it('con performedBy cambiando el correo (mayúsculas aparte) ⇒ marca', async () => {
    await updateCustomer('v1', 'c1', { email: 'Nuevo@Ejemplo.mx' }, 'staff1')
    expect(dataEscrita().contactEditedByStaffAt).toBeInstanceOf(Date)
  })

  it('mismo teléfono en otro formato ("55 1234 5665" vs "+525512345665") ⇒ no marca', async () => {
    await updateCustomer('v1', 'c1', { phone: '55 1234 5665' }, 'staff1')
    expect(dataEscrita()).not.toHaveProperty('contactEditedByStaffAt')
  })

  it('mismo correo con otras mayúsculas ⇒ no marca', async () => {
    await updateCustomer('v1', 'c1', { email: 'ANA@ejemplo.mx' }, 'staff1')
    expect(dataEscrita()).not.toHaveProperty('contactEditedByStaffAt')
  })

  it('sólo cambia notas ⇒ no marca; sin performedBy ⇒ no marca', async () => {
    await updateCustomer('v1', 'c1', { notes: 'vegana' }, 'staff1')
    expect(dataEscrita()).not.toHaveProperty('contactEditedByStaffAt')

    prismaMock.customer.update.mockClear()
    prismaMock.customer.findFirst.mockResolvedValueOnce(ficha() as any).mockResolvedValue(null)
    await updateCustomer('v1', 'c1', { phone: '+525599990000' })
    expect(dataEscrita()).not.toHaveProperty('contactEditedByStaffAt')
  })
})

describe('updateReservation · marca de contacto cambiado por el personal', () => {
  const bloqueada = {
    id: 'r1',
    venueId: 'v1',
    startsAt: new Date('2026-12-01T15:00:00Z'),
    endsAt: new Date('2026-12-01T16:00:00Z'),
    blockedEndsAt: new Date('2026-12-01T16:00:00Z'),
    duration: 60,
    productId: null,
    productIds: [],
    tableId: null,
    assignedStaffId: null,
    partySize: 1,
    classSessionId: null,
    status: 'CONFIRMED',
  }
  beforeEach(() => {
    jest.spyOn(slotHold, 'lockReservationForReschedule').mockResolvedValue(bloqueada as any)
    jest.spyOn(staffAssign, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
    jest.spyOn(calendarOutbox, 'resolveReservationPushTargets').mockResolvedValue([])
    jest
      .spyOn(settings, 'getReservationSettings')
      .mockResolvedValue({ scheduling: { slotIntervalMin: 15, capacityMode: 'pacing' }, publicBooking: { showStaffPicker: false } } as any)
    prismaMock.reservation.findUnique.mockResolvedValue({
      guestName: 'Ana',
      guestPhone: '+525512345665',
      guestEmail: 'ana@ejemplo.mx',
    } as any)
    prismaMock.reservation.update.mockResolvedValue({ id: 'r1', classSessionId: null } as any)
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
  })
  afterEach(() => jest.restoreAllMocks())

  const escrita = () => (prismaMock.reservation.update.mock.calls[0][0] as any).data
  const correr = (data: Record<string, unknown>) => updateReservation('v1', 'r1', data as any, { writeOrigin: 'DASHBOARD' }, 'staff1')

  it('cambiando guestEmail ⇒ marca en la misma escritura', async () => {
    await correr({ guestEmail: 'otra@ejemplo.mx' })
    expect(prismaMock.reservation.update).toHaveBeenCalledTimes(1)
    expect(escrita().contactEditedByStaffAt).toBeInstanceOf(Date)
    expect(escrita().guestEmail).toBe('otra@ejemplo.mx')
  })

  it('cambiando guestPhone ⇒ marca; mismo teléfono en otro formato ⇒ no', async () => {
    await correr({ guestPhone: '+525599990000' })
    expect(escrita().contactEditedByStaffAt).toBeInstanceOf(Date)

    prismaMock.reservation.update.mockClear()
    await correr({ guestPhone: '55 1234 5665' })
    expect(escrita()).not.toHaveProperty('contactEditedByStaffAt')
  })

  it('cambiando internalNotes (o sólo el nombre) ⇒ no marca', async () => {
    await correr({ internalNotes: 'llega tarde' })
    expect(escrita()).not.toHaveProperty('contactEditedByStaffAt')

    prismaMock.reservation.update.mockClear()
    await correr({ guestName: 'Ana María' })
    expect(escrita()).not.toHaveProperty('contactEditedByStaffAt')
  })
})
