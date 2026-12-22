// hz:025bca09:D2 · GET /dashboard/venues: sólo la sucursal de la petición, la que `checkPermission('venues:read')` acaba de validar.
// Antes traía TODAS las de la organización a quien tuviera «Ver configuración del venue» en UNA.
import { listVenuesForOrganization } from '../../../../src/services/dashboard/venue.dashboard.service'
import { listVenues } from '../../../../src/controllers/dashboard/venue.dashboard.controller'
import prisma from '../../../../src/utils/prismaClient'

jest.mock('../../../../src/services/stripe.service', () => ({ __esModule: true }))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findFirst: jest.fn(), findMany: jest.fn() } },
}))

const findFirst = prisma.venue.findFirst as jest.Mock

beforeEach(() => jest.clearAllMocks())

describe('listVenuesForOrganization (hz:025bca09:D2)', () => {
  it('sólo la sucursal validada, de la organización del token; nunca lee la organización entera', async () => {
    findFirst.mockResolvedValue({ id: 'centro', name: 'Centro' })
    const r = await listVenuesForOrganization('org-1', 'centro')
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'centro', organizationId: 'org-1' } })
    expect(prisma.venue.findMany).not.toHaveBeenCalled()
    expect(r).toEqual([{ id: 'centro', name: 'Centro' }])
  })

  it('una sucursal de otra organización (x-venue-id ajeno) da la lista vacía', async () => {
    findFirst.mockResolvedValue(null)
    await expect(listVenuesForOrganization('org-1', 'de-otra-org')).resolves.toEqual([])
  })

  it('la búsqueda se aplica en la base', async () => {
    findFirst.mockResolvedValue(null)
    await listVenuesForOrganization('org-1', 'centro', { search: 'norte' })
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'centro', organizationId: 'org-1', name: { contains: 'norte', mode: 'insensitive' } },
    })
  })
})

describe('listVenues: la sucursal es la misma que valida checkPermission (URL → x-venue-id → token)', () => {
  const pedir = async (req: Record<string, unknown>) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    await listVenues({ params: {}, headers: {}, query: {}, ...req } as never, res as never, next)
    return { res, next }
  }

  it('🔴 con x-venue-id usa esa sucursal, no la del token (la que checkPermission evaluó)', async () => {
    findFirst.mockResolvedValue({ id: 'norte' })
    await pedir({ authContext: { orgId: 'org-1', venueId: 'centro' }, headers: { 'x-venue-id': 'norte' } })
    expect(findFirst.mock.calls[0][0].where.id).toBe('norte')
  })

  it('sin header, la del token', async () => {
    findFirst.mockResolvedValue({ id: 'centro' })
    const { res } = await pedir({ authContext: { orgId: 'org-1', venueId: 'centro' } })
    expect(findFirst.mock.calls[0][0].where.id).toBe('centro')
    expect(res.status).toHaveBeenCalledWith(200)
  })

  it('🔴 sesión de una TPV o del POS que pide otra sucursal (x-venue-id): lista vacía, sin consultar (Codex r3 #1)', async () => {
    for (const aparato of [{ terminalSerialNumber: 'AVQD-1' }, { origen: 'POS' }]) {
      const { res } = await pedir({ authContext: { orgId: 'org-1', venueId: 'centro', ...aparato }, headers: { 'x-venue-id': 'norte' } })
      expect(res.json).toHaveBeenCalledWith([])
    }
    expect(findFirst).not.toHaveBeenCalled()
  })

  it('la sesión de una TPV sí lista su propia sucursal', async () => {
    findFirst.mockResolvedValue({ id: 'centro' })
    await pedir({ authContext: { orgId: 'org-1', venueId: 'centro', terminalSerialNumber: 'AVQD-1' } })
    expect(findFirst.mock.calls[0][0].where.id).toBe('centro')
  })

  it('sin sesión no consulta nada', async () => {
    const { next } = await pedir({})
    expect(next).toHaveBeenCalledWith(expect.any(Error))
    expect(findFirst).not.toHaveBeenCalled()
  })
})
