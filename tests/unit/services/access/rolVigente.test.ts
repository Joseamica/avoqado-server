/**
 * hz:0817eb11:D6 — el puesto de la fila de una sucursal sólo cuenta si la PERSONA sigue activa: si se dio de baja entre la
 * primera lectura y la de la fila, esa fila no puede devolver SUPERADMIN (ni ningún puesto).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { rolVigente } from '@/services/access/rolVigente'

jest.mock('@/services/staffOrganization.service', () => ({ esDuenoDeLaOrganizacion: jest.fn().mockResolvedValue(false) }))

describe('rolVigente — la fila de la sucursal exige persona activa', () => {
  it('la consulta de la fila pide staff.active = true', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ active: true } as never)
    prismaMock.staffVenue.findFirst.mockResolvedValue(null) // esSuperadminReal: no (y la fila tampoco, aquí no importa)
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as never)

    await rolVigente({ userId: 'staff-1', venueId: 'venue-1', orgId: 'org-1', role: 'SUPERADMIN' })

    const dondeDeLaFila = (prismaMock.staffVenue.findFirst.mock.calls[1][0] as { where: Record<string, unknown> }).where
    expect(dondeDeLaFila).toMatchObject({ staffId: 'staff-1', venueId: 'venue-1', active: true, staff: { active: true } })
  })

  it('persona activa con fila activa de MESERO: devuelve WAITER', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ active: true } as never)
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ role: 'WAITER' } as never)
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as never)

    await expect(rolVigente({ userId: 'staff-1', venueId: 'venue-1', role: 'SUPERADMIN' })).resolves.toBe('WAITER')
  })
})
