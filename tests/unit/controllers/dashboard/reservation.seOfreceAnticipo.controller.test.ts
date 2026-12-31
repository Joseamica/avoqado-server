/** hz:0e9fdf20:D23 · la caja pregunta aquí si ofrece «Pedir anticipo» al crear una cita: encendido, y sólo si el negocio cobra en línea. */
const mockCobraEnLinea = jest.fn()
jest.mock('@/services/reservation/seOfrecePedirAnticipo', () => ({ SE_OFRECE_PEDIR_ANTICIPO: true }))
jest.mock('@/services/payments/ecommerceCapability', () => ({ canVenueChargeOnline: (...a: unknown[]) => mockCobraEnLinea(...a) }))
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  ...jest.requireActual('@/services/dashboard/reservationSettings.service'),
  getReservationSettings: async () => ({ scheduling: { defaultDurationMin: 60 }, operatingHours: {} }),
}))
jest.mock('@/services/reservation/calendarioEnLaCaja', () => ({ calendarioEnLaCaja: async () => true }))

import { getSettings } from '@/controllers/dashboard/reservation.dashboard.controller'

it.each([true, false])('cobra en línea: %s', async cobra => {
  mockCobraEnLinea.mockResolvedValue(cobra)
  const json = jest.fn()
  const next = jest.fn()
  await getSettings({ params: { venueId: 'v1' }, authContext: { venueId: 'v1' } } as any, { json } as any, next)
  expect(next).not.toHaveBeenCalled()
  expect(json).toHaveBeenCalledWith({
    scheduling: { defaultDurationMin: 60 },
    operatingHours: {},
    specialDates: [],
    canChargeOnline: cobra,
    depositRequestsOffered: cobra,
    calendarInPos: true,
  })
})
