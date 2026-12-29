// hz:6dab954e:D4 — la razón que teclea el personal al cancelar (ficha del panel y «Motivo» del POS) se guarda; antes se tiraba.
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({ cancelReservation: jest.fn() }))

import { deleteReservation } from '@/controllers/dashboard/reservation.dashboard.controller'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'

const cancel = reservationService.cancelReservation as jest.Mock

async function razonGuardada(body: unknown) {
  cancel.mockClear()
  cancel.mockResolvedValue({ id: 'res-1' })
  const req = { params: { venueId: 'venue-1', id: 'res-1' }, authContext: { userId: 'staff-1' }, body } as any
  const next = jest.fn()
  await deleteReservation(req, { json: jest.fn() } as any, next)
  expect(next).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledWith('venue-1', 'res-1', 'staff-1', expect.any(String), { deposit: undefined })
  return cancel.mock.calls[0][3]
}

it('guarda la razón que mandó el personal, sin espacios de sobra', async () => {
  expect(await razonGuardada({ reason: '  Avisó que está enferma  ' })).toBe('Avisó que está enferma')
})

// Las apps ya publicadas mandan `{}` o nada: nunca se les contesta un error por esto.
it.each([undefined, {}, { reason: null }, { reason: '   ' }, { reason: 42 }])('sin razón usable (%p) queda la de siempre', async body => {
  expect(await razonGuardada(body)).toBe('Cancelada por el personal')
})

it('una razón larguísima se recorta: no deja de cancelar por eso', async () => {
  expect(await razonGuardada({ reason: 'a'.repeat(5000) })).toHaveLength(1000)
})
