import { StaffRole, PlanTier, VenueType } from '@prisma/client'
import prisma from '../../../../src/utils/prismaClient'
import { resolveAudience, countAudience } from '../../../../src/services/announcements/audience.service'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { staffVenue: { findMany: jest.fn(), groupBy: jest.fn() } },
}))

const mockFindMany = prisma.staffVenue.findMany as unknown as jest.Mock
const mockGroupBy = prisma.staffVenue.groupBy as unknown as jest.Mock

const sinFiltros = {
  audienceRoles: [StaffRole.OWNER],
  targetPlanTiers: [],
  targetCategories: [],
  targetVenueIds: [],
}

describe('audience.service', () => {
  beforeEach(() => jest.clearAllMocks())

  // ===== CASOS NUEVOS =====
  it('exige que la persona Y su vinculo esten activos', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience(sinFiltros)
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.active).toBe(true)
    expect(where.staff.active).toBe(true)
  })

  it('filtra por rol, plan, giro y venues elegidos a mano', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({
      audienceRoles: [StaffRole.OWNER, StaffRole.ADMIN],
      targetPlanTiers: [PlanTier.PRO],
      targetCategories: ['SERVICES'],
      targetVenueIds: ['v1'],
    })
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.role).toEqual({ in: [StaffRole.OWNER, StaffRole.ADMIN] })
    expect(where.venue.OR).toHaveLength(1)
    expect(where.venue.id).toEqual({ in: ['v1'] })
    expect(where.venue.type.in).toEqual(expect.arrayContaining([VenueType.SALON, VenueType.SPA]))
    expect(where.venue.type.in).not.toContain(VenueType.RESTAURANT)
  })

  it('una lista de filtro vacia NO agrega esa condicion', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience(sinFiltros)
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venue?.planTier).toBeUndefined()
    expect(where.venue?.type).toBeUndefined()
    expect(where.venue?.id).toBeUndefined()
  })

  it('cuenta negocios y personas por separado cuando alguien administra varios', async () => {
    // s1 administra v1 y v2; s2 solo v1  =>  2 negocios, 2 personas
    mockGroupBy.mockResolvedValueOnce([{ venueId: 'v1' }, { venueId: 'v2' }]).mockResolvedValueOnce([{ staffId: 's1' }, { staffId: 's2' }])
    await expect(countAudience(sinFiltros)).resolves.toEqual({ venues: 2, people: 2 })
  })

  // 🔴 groupBy y NO distinct: el distinct de Prisma se resuelve EN MEMORIA del cliente
  // salvo con nativeDistinct, que este schema no activa. Usarlo no ahorraba nada.
  it('el conteo agrupa en SQL, no deduplica en memoria', async () => {
    mockGroupBy.mockResolvedValue([])
    await countAudience(sinFiltros)
    expect(mockGroupBy.mock.calls[0][0].by).toEqual(['venueId'])
    expect(mockGroupBy.mock.calls[1][0].by).toEqual(['staffId'])
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  // Qué negocio entra a cada plan se prueba contra Postgres (`informes-y-listas.integration.test.ts`): aquí, sólo cómo se junta.
  it('cada plan pedido agrega su propia condición y ninguna otra', async () => {
    mockFindMany.mockResolvedValue([])
    const condiciones = async (targetPlanTiers: PlanTier[]) => {
      mockFindMany.mockClear()
      await resolveAudience({ ...sinFiltros, targetPlanTiers })
      return mockFindMany.mock.calls[0][0].where.venue.OR
    }
    expect(await condiciones([PlanTier.GRATIS])).toHaveLength(1)
    expect(await condiciones([PlanTier.GRATIS, PlanTier.PRO])).toHaveLength(2)
    // Enterprise no tiene fila ni contrato: sólo lo dice la columna.
    expect(await condiciones([PlanTier.ENTERPRISE])).toEqual([{ planTier: PlanTier.ENTERPRISE }])
  })
})
