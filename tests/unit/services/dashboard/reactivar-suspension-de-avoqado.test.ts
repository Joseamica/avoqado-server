/**
 * 🔴 Una suspensión puesta por Avoqado (ADMIN_SUSPENDED) sólo la levanta el superadmin (hz:82a72277:D2, Codex r1 #1).
 *
 * `reactivateVenue` decidía «es superadmin» con `skipOrgCheck`. Desde D2 ese interruptor también se prende para el dueño en la
 * sesión del panel (sucursal de otra organización por liga), así que el dueño podía levantar la suspensión. Ahora lo decide
 * `esSuperadmin`, aparte.
 */

import { VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { reactivateVenue } from '@/services/dashboard/venue.dashboard.service'

const suspendida = (status: VenueStatus) =>
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', organizationId: 'org-b', status, name: 'Sucursal B' } as never)

beforeEach(() => {
  prismaMock.venue.update.mockReset().mockResolvedValue({ id: 'venue-b', status: VenueStatus.ACTIVE } as never)
})

describe('reactivar una sucursal suspendida', () => {
  it('🔴 sin filtro de organización pero sin ser superadmin: la suspensión de Avoqado NO se levanta', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await expect(reactivateVenue('org-a', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })).rejects.toThrow(/superadmin/)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('regresión: el superadmin sí la levanta', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await reactivateVenue('org-a', 'venue-b', 'avoqado', { skipOrgCheck: true, esSuperadmin: true })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })

  it('regresión: el dueño sigue reactivando la que él suspendió (SUSPENDED)', async () => {
    suspendida(VenueStatus.SUSPENDED)
    await reactivateVenue('org-a', 'venue-b', 'duena', { skipOrgCheck: true, esSuperadmin: false })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })
})
