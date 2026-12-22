/**
 * 🔴 Suspender, cerrar o reactivar una sucursal desde el panel queda en la bitácora (hz:54570a1c:D5).
 *
 * Antes cambiaban `Venue.status` sin escribir `ActivityLog`: la pantalla de auditoría del dueño no veía quién la suspendió ni quién
 * la reactivó, tampoco cuando lo hacía un dueño desde la liga de OTRA organización (hz:82a72277:D2). Una fila sólo cuando el CAS
 * de verdad guardó: la repetición que sale bien porque otra persona ya lo dejó igual (P2025) no deja una segunda.
 */

import { Prisma, VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { closeVenue, reactivateVenue, suspendVenue } from '@/services/dashboard/venue.dashboard.service'

const leida = (status: VenueStatus, suspensionReason: string | null = null) =>
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', organizationId: 'org-b', status, suspensionReason } as never)

beforeEach(() => {
  ;(logAction as jest.Mock).mockClear()
  prismaMock.venue.update.mockReset().mockImplementation(((args: any) => Promise.resolve({ id: 'venue-b', ...args.data })) as never)
  prismaMock.venue.findUnique.mockReset()
})

describe('bitácora al cambiar el estado de la sucursal', () => {
  it.each([
    [
      'suspender',
      VenueStatus.ACTIVE,
      () => suspendVenue('org-b', 'venue-b', 'duena', 'vacaciones'),
      'VENUE_SUSPENDED',
      VenueStatus.SUSPENDED,
      'vacaciones',
    ],
    [
      'cerrar',
      VenueStatus.SUSPENDED,
      () => closeVenue('org-b', 'venue-b', 'duena', 'ya no abrimos'),
      'VENUE_CLOSED',
      VenueStatus.CLOSED,
      'ya no abrimos',
    ],
    ['reactivar', VenueStatus.SUSPENDED, () => reactivateVenue('org-b', 'venue-b', 'duena'), 'VENUE_REACTIVATED', VenueStatus.ACTIVE, null],
  ])('🔴 %s deja UNA fila con quién, antes → después y el motivo', async (_, antes, accion, action, despues, reason) => {
    leida(antes, antes === VenueStatus.SUSPENDED ? 'vacaciones' : null)
    await accion()
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith({
      staffId: 'duena',
      venueId: 'venue-b',
      action,
      entity: 'Venue',
      entityId: 'venue-b',
      data: { previousStatus: antes, newStatus: despues, reason },
    })
  })

  it('🔴 desde la liga de OTRA organización también queda, en la sucursal que cambió', async () => {
    leida(VenueStatus.ACTIVE)
    await suspendVenue('org-a', 'venue-b', 'duena-de-a', 'inventario', { skipOrgCheck: true })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'duena-de-a', venueId: 'venue-b', action: 'VENUE_SUSPENDED' }),
    )
  })

  it('🔴 la repetición que sale bien porque otra persona ya lo dejó igual NO deja otra fila', async () => {
    leida(VenueStatus.SUSPENDED, 'vacaciones')
    prismaMock.venue.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' }),
    )
    prismaMock.venue.findUnique.mockResolvedValueOnce({ id: 'venue-b', status: VenueStatus.ACTIVE, suspensionReason: null } as never)
    await expect(reactivateVenue('org-b', 'venue-b', 'otra-admin')).resolves.toMatchObject({ status: VenueStatus.ACTIVE })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('regresión: si no se guardó (cambió mientras tanto, u otro error) no hay fila', async () => {
    leida(VenueStatus.ACTIVE)
    prismaMock.venue.update.mockRejectedValueOnce(new Error('se cayó la conexión'))
    await expect(suspendVenue('org-b', 'venue-b', 'duena', 'x')).rejects.toThrow('se cayó la conexión')
    expect(logAction).not.toHaveBeenCalled()
  })

  it('regresión: una transición prohibida no escribe ni deja fila', async () => {
    leida(VenueStatus.CLOSED)
    await expect(reactivateVenue('org-b', 'venue-b', 'duena')).rejects.toThrow()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })
})
