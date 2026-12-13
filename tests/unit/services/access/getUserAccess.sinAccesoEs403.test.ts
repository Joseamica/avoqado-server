/**
 * «No tienes acceso a esta sucursal» es un 403, no una falla del servidor (hz:e2ddd08c:D2, 12-dic-2026).
 *
 * En el panel, al salir una persona y entrar otra en el mismo navegador, `GET /me/access?venueId=<sucursal de la anterior>` contestaba
 * 500 con «User … has no access to venue …» en nivel error (falsas alarmas). Las rutas vecinas ya daban 403. La respuesta es la misma
 * para todos los que llaman a `getUserAccess`: el mensaje NO cambia (varios lo reconocen por texto), sólo el código HTTP.
 */
import { StaffRole } from '@prisma/client'

import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/feature-metadata.service', () => ({
  getFeatureMetadataForVenue: jest.fn(async () => ({})),
}))

import { getUserAccess } from '@/services/access/access.service'
import { ForbiddenError, NotFoundError } from '@/errors/AppError'
import { esSinAccesoASucursal, esSucursalInexistente } from '@/services/access/sinAccesoASucursal'

const USUARIO = 'staff-1'
const VENUE = 'venue-ajena'

beforeEach(() => {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no es superadmin
  prismaMock.staffVenue.findUnique.mockResolvedValue(null) // no tiene ficha en esa sucursal
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-otra' } as any)
  prismaMock.venueModule.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findMany.mockResolvedValue([])
  prismaMock.staffOrganization.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
})

describe('getUserAccess sin acceso', () => {
  it('sucursal ajena → 403 en español y con su código', async () => {
    const error = await getUserAccess(USUARIO, VENUE).catch(e => e)
    expect(error).toBeInstanceOf(ForbiddenError)
    expect(error.statusCode).toBe(403)
    expect(error).toMatchObject({ code: 'VENUE_ACCESS_DENIED', message: 'No tienes acceso a esta sucursal.' })
    expect(esSinAccesoASucursal(error)).toBe(true)
  })

  it('ficha apagada en la sucursal → 403', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue({
      role: StaffRole.MANAGER,
      active: false,
      venue: { organizationId: 'org-otra' },
    } as any)
    const error = await getUserAccess(USUARIO, VENUE).catch(e => e)
    expect(error).toBeInstanceOf(ForbiddenError)
  })

  it('cuenta dada de baja → 403', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ active: false } as any)
    const error = await getUserAccess(USUARIO, VENUE).catch(e => e)
    expect(error).toBeInstanceOf(ForbiddenError)
    expect(error).toMatchObject({ code: 'VENUE_ACCESS_DENIED', message: 'No tienes acceso a esta sucursal.' })
    expect(esSinAccesoASucursal(error)).toBe(true)
  })

  it('sucursal que no existe → 404 en español y con su código', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)
    const error = await getUserAccess(USUARIO, VENUE).catch(e => e)
    expect(error).toBeInstanceOf(NotFoundError)
    expect(error).toMatchObject({ code: 'VENUE_NOT_FOUND', message: 'Esta sucursal no existe.' })
    expect(esSucursalInexistente(error)).toBe(true)
  })

  it('regresión: con su ficha activa sigue entrando', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue({
      role: StaffRole.MANAGER,
      active: true,
      permissionSetId: null,
      permissionSet: null,
      venue: { organizationId: 'org-otra' },
    } as any)
    const access = await getUserAccess(USUARIO, VENUE)
    expect(access.role).toBe(StaffRole.MANAGER)
  })
})
