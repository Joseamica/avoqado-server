/** hz:627e2d60:D8 — cada camino que suspende, cierra o reactiva una sucursal pone al día el cobro de su plan, y sólo si guardó el estado. */
import { VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

const mockConciliar = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/billing/cobroDeSucursalSuspendida', () => ({ conciliarSinFrenar: (...a: unknown[]) => mockConciliar(...a) }))

import { closeVenue, reactivateVenue, suspendVenue } from '@/services/dashboard/venue.dashboard.service'
import { changeVenueStatus, reactivateVenueByAdmin, suspendVenueByAdmin } from '@/services/dashboard/superadmin.service'

const con = (status: VenueStatus) => {
  const venue = { id: 'v', organizationId: 'o', name: 'Sucursal', status } as never
  prismaMock.venue.findFirst.mockResolvedValue(venue)
  prismaMock.venue.findUnique.mockResolvedValue(venue)
}

beforeEach(() => {
  mockConciliar.mockClear()
  prismaMock.venue.update.mockReset().mockResolvedValue({ id: 'v' } as never)
  prismaMock.venue.updateMany.mockReset().mockResolvedValue({ count: 1 } as never) // los caminos de Avoqado escriben con candado
})

const caminos: Array<[string, VenueStatus, () => Promise<unknown>]> = [
  ['el dueño suspende', VenueStatus.ACTIVE, () => suspendVenue('o', 'v', 'duena', 'Remodelación del local')],
  ['el dueño reactiva', VenueStatus.SUSPENDED, () => reactivateVenue('o', 'v', 'duena')],
  ['cerrar', VenueStatus.SUSPENDED, () => closeVenue('o', 'v', 'duena', 'Cierre definitivo')],
  ['Avoqado suspende', VenueStatus.ACTIVE, () => suspendVenueByAdmin('v', 'Falta de pago', 'avoqado')],
  ['Avoqado reactiva', VenueStatus.ADMIN_SUSPENDED, () => reactivateVenueByAdmin('v', 'avoqado')],
  ['Avoqado cambia el estado', VenueStatus.ACTIVE, () => changeVenueStatus('v', VenueStatus.SUSPENDED, 'x', 'avoqado')],
]

it.each(caminos)('%s', async (_n, desde, hacer) => {
  con(desde)
  await hacer()
  expect(mockConciliar).toHaveBeenCalledWith('v')
})

it.each(caminos)('%s: si el estado no se guardó, no toca el cobro', async (_n, desde, hacer) => {
  con(desde)
  prismaMock.venue.update.mockRejectedValue(new Error('base caída'))
  prismaMock.venue.updateMany.mockRejectedValue(new Error('base caída'))
  await expect(hacer()).rejects.toThrow()
  expect(mockConciliar).not.toHaveBeenCalled()
})

it('Avoqado, doble clic: la petición que ya encontró el estado como lo pedía no vuelve a tocar el cobro', async () => {
  prismaMock.venue.findUnique
    .mockResolvedValueOnce({ status: VenueStatus.ACTIVE, name: 'Sucursal', organizationId: 'o' } as never)
    .mockResolvedValueOnce({ status: VenueStatus.SUSPENDED, suspensionReason: 'x' } as never)
  prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)
  await changeVenueStatus('v', VenueStatus.SUSPENDED, 'x', 'avoqado')
  expect(mockConciliar).not.toHaveBeenCalled()
})
