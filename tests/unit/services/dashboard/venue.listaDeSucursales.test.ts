// hz:025bca09:D2 · GET /dashboard/venues contesta lo mismo que `checkPermission('venues:read')` en la ficha de CADA sucursal: quien
// recibe «Ver configuración del venue» en UNA sucursal no ve las demás (nombre, dirección, teléfono, ajustes). Todas: el superadmin de
// verdad y el dueño de la organización. Una sesión de aparato, sólo la suya. Y la lista tiene tope.
import { listVenuesForOrganization } from '../../../../src/services/dashboard/venue.dashboard.service'
import prisma from '../../../../src/utils/prismaClient'
import { esSuperadminReal } from '../../../../src/services/access/rolVigente'
import { esDuenoDeEstaOrganizacionOSuperadmin } from '../../../../src/services/access/duenoDeEstaOrganizacion'
import { rolesConPermisoEnSucursales } from '../../../../src/services/access/accionesSobreMiembro'

jest.mock('../../../../src/services/stripe.service', () => ({ __esModule: true }))
jest.mock('../../../../src/services/access/rolVigente', () => ({ esSuperadminReal: jest.fn() }))
jest.mock('../../../../src/services/access/duenoDeEstaOrganizacion', () => ({ esDuenoDeEstaOrganizacionOSuperadmin: jest.fn() }))
jest.mock('../../../../src/services/access/accionesSobreMiembro', () => ({ rolesConPermisoEnSucursales: jest.fn() }))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    staffVenue: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))

const findMany = prisma.venue.findMany as jest.Mock
const count = prisma.venue.count as jest.Mock
const fichas = prisma.staffVenue.findMany as jest.Mock
const superadmin = esSuperadminReal as jest.Mock
const dueno = esDuenoDeEstaOrganizacionOSuperadmin as jest.Mock
const roles = rolesConPermisoEnSucursales as jest.Mock
const YO = 'staff-1'
const panel = { userId: YO, venueId: 'centro' }

beforeEach(() => {
  jest.clearAllMocks()
  superadmin.mockResolvedValue(false)
  dueno.mockResolvedValue(false)
  roles.mockResolvedValue(new Map())
})

describe('listVenuesForOrganization (hz:025bca09:D2)', () => {
  it('🔴 gerente con la casilla en Centro y cajera sin ella en Norte: sólo Centro (Codex r1 #2)', async () => {
    fichas.mockResolvedValue([{ venueId: 'centro' }, { venueId: 'norte' }])
    roles.mockResolvedValue(
      new Map([
        ['centro', 'MANAGER'],
        ['norte', null],
      ]),
    )
    await listVenuesForOrganization('org-1', panel, {})
    expect(fichas.mock.calls[0][0].where).toEqual({ staffId: YO, active: true, venue: { organizationId: 'org-1' } })
    expect(roles).toHaveBeenCalledWith({ userId: YO }, 'org-1', ['centro', 'norte'], 'venues:read')
    const where = findMany.mock.calls[0][0].where
    expect(where).toEqual({ organizationId: 'org-1', id: { in: ['centro'] } })
    expect(count).toHaveBeenCalledWith({ where })
  })

  it('el dueño de la organización, desde el panel, ve todas', async () => {
    dueno.mockResolvedValue(true)
    await listVenuesForOrganization('org-1', panel, {})
    expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1' })
    expect(dueno).toHaveBeenCalledWith({ userId: YO }, 'org-1')
    expect(roles).not.toHaveBeenCalled()
  })

  it('🔴 superadmin de verdad que entró por una sucursal donde es ADMIN: todas (Codex r1 #4)', async () => {
    superadmin.mockResolvedValue(true)
    await listVenuesForOrganization('org-1', panel, {})
    expect(superadmin).toHaveBeenCalledWith(YO)
    expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1' })
  })

  it('🔴 sesión de aparato (POS o TPV), aunque sea del dueño: sólo la sucursal del aparato y si tiene el permiso ahí', async () => {
    dueno.mockResolvedValue(true)
    superadmin.mockResolvedValue(true)
    roles.mockResolvedValue(new Map([['centro', 'OWNER']]))
    for (const aparato of [
      { ...panel, origen: 'POS' },
      { ...panel, terminalSerialNumber: 'AVQD-1' },
    ]) {
      findMany.mockClear()
      await listVenuesForOrganization('org-1', aparato, {})
      expect(roles).toHaveBeenLastCalledWith({ userId: YO }, 'org-1', ['centro'], 'venues:read')
      expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1', id: { in: ['centro'] } })
    }
    expect(fichas).not.toHaveBeenCalled()
  })

  it('la sesión de la ayuda por WhatsApp no ve ninguna sucursal por esta lista', async () => {
    await listVenuesForOrganization('org-1', { userId: YO, venueId: 'support-personal' }, {})
    expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1', id: { in: [] } })
  })

  it('el servidor impone el tope aunque pidan más, con orden estable y página', async () => {
    dueno.mockResolvedValue(true)
    await listVenuesForOrganization('org-1', panel, { page: 3, limit: 5000 })
    const args = findMany.mock.calls[0][0]
    expect(args.take).toBe(100)
    expect(args.skip).toBe(200)
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
  })

  it('la búsqueda corre en la base y el total cuenta lo mismo que la lista', async () => {
    dueno.mockResolvedValue(true)
    count.mockResolvedValue(7)
    const r = await listVenuesForOrganization('org-1', panel, { search: 'centro' })
    const where = findMany.mock.calls[0][0].where
    expect(where).toEqual({ organizationId: 'org-1', name: { contains: 'centro', mode: 'insensitive' } })
    expect(count).toHaveBeenCalledWith({ where })
    expect(r.total).toBe(7)
  })

  it('sigue filtrando por la organización del token (regresión)', async () => {
    dueno.mockResolvedValue(true)
    await listVenuesForOrganization('org-9', panel, {})
    expect(findMany.mock.calls[0][0].where.organizationId).toBe('org-9')
  })
})
