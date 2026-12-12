/**
 * 🔴 Una suspensión puesta por Avoqado (ADMIN_SUSPENDED) sólo la levanta el superadmin (hz:82a72277:D2, Codex r1 #1).
 *
 * `reactivateVenue` decidía «es superadmin» con `skipOrgCheck`. Desde D2 ese interruptor también se prende para el dueño en la
 * sesión del panel (sucursal de otra organización por liga), así que el dueño podía levantar la suspensión. Ahora lo decide
 * `esSuperadmin`, aparte.
 */

import { Prisma, VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { closeVenue, reactivateVenue, sucursalOperativa, suspendVenue } from '@/services/dashboard/venue.dashboard.service'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'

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

// Codex r4 de D2: el selector de sucursal no deja entrar a una sucursal suspendida, así que antes de D2 nadie de otra organización
// podía cerrarla. Cerrarla borraba el motivo de Avoqado y dejaba la sucursal sin vuelta, ni para el superadmin. Ningún cliente
// llama esta ruta: la regla es la misma que reactivar.
describe('cerrar para siempre una sucursal suspendida', () => {
  it('🔴 una suspensión de Avoqado no se convierte en cierre sin el superadmin', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await expect(
      closeVenue('org-a', 'venue-b', 'admin-de-b', 'ya no abrimos', { skipOrgCheck: true, esSuperadmin: false }),
    ).rejects.toThrow(/superadmin/)
    await expect(closeVenue('org-b', 'venue-b', 'admin-de-b', 'ya no abrimos', { skipOrgCheck: false })).rejects.toThrow(/superadmin/)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('regresión: el superadmin sí la cierra', async () => {
    suspendida(VenueStatus.ADMIN_SUSPENDED)
    await closeVenue('org-a', 'venue-b', 'avoqado', 'cierre', { skipOrgCheck: true, esSuperadmin: true })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })

  it.each([VenueStatus.ACTIVE, VenueStatus.SUSPENDED])('regresión: el negocio sigue cerrando una sucursal %s', async status => {
    suspendida(status)
    await closeVenue('org-a', 'venue-b', 'duena', 'cierre', { skipOrgCheck: true, esSuperadmin: false })
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
  })
})

// Codex r5 de D2: el estado se leía y luego se escribía sólo por id. Si Avoqado suspendía la sucursal entre las dos, el cierre (o la
// suspensión del negocio) se guardaba encima y borraba la de Avoqado. Ahora se escribe sólo si el estado sigue siendo el leído, como
// el SUPERADMIN (venueAdministration.updateVenueStatus).
describe('cambiar el estado sólo si nadie lo cambió mientras tanto', () => {
  const cambioDeEnMedio = () =>
    prismaMock.venue.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' }),
    )

  it.each([
    ['cerrar', () => closeVenue('org-a', 'venue-b', 'admin-de-b', 'cierre', { skipOrgCheck: true })],
    ['suspender', () => suspendVenue('org-a', 'venue-b', 'admin-de-b', 'vacaciones', { skipOrgCheck: true })],
  ])('🔴 %s una sucursal ACTIVE escribe con el estado leído y, si cambió, contesta «cambió» sin pisarlo', async (_, accion) => {
    suspendida(VenueStatus.ACTIVE)
    cambioDeEnMedio()
    await expect(accion()).rejects.toThrow(/cambió/)
    expect(prismaMock.venue.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'venue-b', status: VenueStatus.ACTIVE } }))
  })

  it('🔴 reactivar también escribe con el estado leído', async () => {
    suspendida(VenueStatus.SUSPENDED)
    cambioDeEnMedio()
    await expect(reactivateVenue('org-a', 'venue-b', 'duena', { skipOrgCheck: true })).rejects.toThrow(/cambió/)
    expect(prismaMock.venue.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'venue-b', status: VenueStatus.SUSPENDED } }),
    )
  })

  it('regresión: otro error de la base no se disfraza de «cambió»', async () => {
    suspendida(VenueStatus.ACTIVE)
    prismaMock.venue.update.mockRejectedValueOnce(new Error('se cayó la conexión'))
    await expect(closeVenue('org-a', 'venue-b', 'admin-de-b', 'cierre', { skipOrgCheck: true })).rejects.toThrow('se cayó la conexión')
  })
})

// Rumbo A de D2 (founder, tras la parada de Codex r5): la liga abre una sucursal de OTRA organización sólo si está operativa, con la
// misma lista que el selector de sucursal (`switchVenueForStaff`).
describe('¿la sucursal de la liga está operativa?', () => {
  it.each(OPERATIONAL_VENUE_STATUSES)('%s sí', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status } as never)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(true)
    expect(prismaMock.venue.findUnique).toHaveBeenLastCalledWith({ where: { id: 'venue-b' }, select: { status: true } })
  })

  it.each([VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])('🔴 %s no', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status } as never)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(false)
  })

  it('una que no existe, no', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)
    await expect(sucursalOperativa('venue-b')).resolves.toBe(false)
  })
})
