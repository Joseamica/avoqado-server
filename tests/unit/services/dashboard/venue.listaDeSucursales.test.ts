// hz:025bca09:D2 · GET /dashboard/venues: quien recibe «Ver configuración del venue» en UNA sucursal no ve las demás de la
// organización (nombre, dirección, teléfono, ajustes). El dueño de la organización y el superadmin, todas. Y la lista tiene tope.
import { listVenuesForOrganization } from '../../../../src/services/dashboard/venue.dashboard.service'
import prisma from '../../../../src/utils/prismaClient'
import { esDuenoDeLaOrganizacion } from '../../../../src/services/staffOrganization.service'

jest.mock('../../../../src/services/stripe.service', () => ({ __esModule: true }))
jest.mock('../../../../src/services/staffOrganization.service', () => ({ esDuenoDeLaOrganizacion: jest.fn() }))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } },
}))

const findMany = prisma.venue.findMany as jest.Mock
const count = prisma.venue.count as jest.Mock
const esDueno = esDuenoDeLaOrganizacion as jest.Mock
const quien = (role: string) => ({ staffId: 'staff-1', role })

beforeEach(() => jest.clearAllMocks())

describe('listVenuesForOrganization (hz:025bca09:D2)', () => {
  it('un gerente con la casilla sólo ve las sucursales donde está activo', async () => {
    esDueno.mockResolvedValue(false)
    await listVenuesForOrganization('org-1', quien('MANAGER'), {} as never)
    const where = findMany.mock.calls[0][0].where
    expect(where).toEqual({ organizationId: 'org-1', staff: { some: { staffId: 'staff-1', active: true } } })
    expect(count).toHaveBeenCalledWith({ where })
  })

  it('el dueño de la organización ve todas', async () => {
    esDueno.mockResolvedValue(true)
    await listVenuesForOrganization('org-1', quien('OWNER'), {} as never)
    expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1' })
    expect(esDueno).toHaveBeenCalledWith('staff-1', 'org-1')
  })

  it('el superadmin (token ya confirmado al autenticar) ve todas sin consultar la membresía', async () => {
    await listVenuesForOrganization('org-1', quien('SUPERADMIN'), {} as never)
    expect(findMany.mock.calls[0][0].where).toEqual({ organizationId: 'org-1' })
    expect(esDueno).not.toHaveBeenCalled()
  })

  it('el servidor impone el tope aunque pidan más, con orden estable y página', async () => {
    esDueno.mockResolvedValue(true)
    await listVenuesForOrganization('org-1', quien('OWNER'), { page: 3, limit: 5000 } as never)
    const args = findMany.mock.calls[0][0]
    expect(args.take).toBe(100)
    expect(args.skip).toBe(200)
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
  })

  it('la búsqueda corre en la base y el total cuenta lo mismo que la lista', async () => {
    esDueno.mockResolvedValue(true)
    count.mockResolvedValue(7)
    const r = await listVenuesForOrganization('org-1', quien('OWNER'), { search: 'centro' } as never)
    const where = findMany.mock.calls[0][0].where
    expect(where).toEqual({ organizationId: 'org-1', name: { contains: 'centro', mode: 'insensitive' } })
    expect(count).toHaveBeenCalledWith({ where })
    expect(r.total).toBe(7)
  })

  it('sigue filtrando por la organización del token (regresión)', async () => {
    esDueno.mockResolvedValue(false)
    await listVenuesForOrganization('org-9', quien('ADMIN'), {} as never)
    expect(findMany.mock.calls[0][0].where.organizationId).toBe('org-9')
  })
})
