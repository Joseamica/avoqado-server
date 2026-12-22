import { StaffRole, PlanTier, VenueType } from '@prisma/client'
import prisma from '../../../../src/utils/prismaClient'
import { resolveAudience, countAudience, staffMatchesAudience } from '../../../../src/services/announcements/audience.service'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { staffVenue: { findMany: jest.fn(), groupBy: jest.fn(), findFirst: jest.fn() } },
}))

const mockFindMany = prisma.staffVenue.findMany as unknown as jest.Mock
const mockGroupBy = prisma.staffVenue.groupBy as unknown as jest.Mock
const mockFindFirst = prisma.staffVenue.findFirst as unknown as jest.Mock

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
    expect(where.venue.planTier).toEqual({ in: [PlanTier.PRO] })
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

  // 🔴 Decision del founder (27-ago), y salio de un caso real: publico un anuncio
  // filtrando por GRATIS y no le llego a 11 de sus 14 negocios activos, porque tienen
  // `planTier` NULL. El dashboard les pinta la etiqueta "Free", asi que la diferencia
  // entre "sin plan" y "Gratis" es invisible desde afuera.
  it('un venue SIN plan cuenta como GRATIS', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.GRATIS] })
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venue.OR).toEqual([{ planTier: { in: [PlanTier.GRATIS] } }, { planTier: null }])
    expect(where.venue.planTier).toBeUndefined()
  })

  it('filtrar por PRO NO arrastra a los que no tienen plan', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.PRO] })
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venue.planTier).toEqual({ in: [PlanTier.PRO] })
    expect(where.venue.OR).toBeUndefined()
  })

  it('GRATIS junto a otro plan tambien incluye a los sin plan', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.GRATIS, PlanTier.PRO] })
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venue.OR).toEqual([{ planTier: { in: [PlanTier.GRATIS, PlanTier.PRO] } }, { planTier: null }])
  })

  // Planes libres B4: quien paga Básico tiene `planTier` GRATIS. La marca y su foto deciden; Pro y Premium siguen por `planTier`.
  it('GRATIS pide además que no tenga un plan nuevo: sin contratos nuevos, o con foto vigente que diga que no usa, ni pagó, ni se le cobra', async () => {
    mockFindMany.mockResolvedValue([])
    const antes = Date.now()
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.GRATIS] })
    const { AND } = mockFindMany.mock.calls[0][0].where.venue
    expect(AND).toEqual([
      {
        OR: [
          { conContratosNuevos: false },
          {
            fotoDelPlan: {
              is: { legible: true, leidaEn: { gt: expect.any(Date) }, nivel: null, yaPago: false, cobroTipo: null },
            },
          },
        ],
      },
    ])
    const desde = AND[0].OR[1].fotoDelPlan.is.leidaEn.gt.getTime()
    expect(desde).toBeGreaterThanOrEqual(antes - 15 * 60_000)
    expect(desde).toBeLessThanOrEqual(Date.now() - 15 * 60_000)
  })

  it('GRATIS junto a PRO: a los de Pro no se les pide nada nuevo; sin GRATIS, el filtro es el de siempre', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.GRATIS, PlanTier.PRO] })
    const [{ OR }] = mockFindMany.mock.calls[0][0].where.venue.AND
    expect(OR).toHaveLength(2)
    expect(OR[0]).toEqual({ planTier: { in: [PlanTier.PRO] } })
    expect(OR[1].OR[0]).toEqual({ conContratosNuevos: false })

    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.PRO, PlanTier.PREMIUM] })
    expect(mockFindMany.mock.calls[1][0].where.venue).toEqual({ planTier: { in: [PlanTier.PRO, PlanTier.PREMIUM] } })
  })

  // ===== REGRESION / RIESGO DE NEGOCIO =====
  it('el filtro por plan sigue acotando: PREMIUM no alcanza a nadie mas', async () => {
    mockFindMany.mockResolvedValue([])
    await resolveAudience({ ...sinFiltros, targetPlanTiers: [PlanTier.PREMIUM] })
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venue.planTier).toEqual({ in: [PlanTier.PREMIUM] })
  })
})

describe('staffMatchesAudience — la autoridad de lectura', () => {
  beforeEach(() => jest.clearAllMocks())

  it('usa EXACTAMENTE el mismo filtro que el reparto, mas el staffId', async () => {
    mockFindFirst.mockResolvedValue({ id: 'sv1' })
    await staffMatchesAudience('s1', { ...sinFiltros, targetPlanTiers: [PlanTier.PRO] })
    const where = mockFindFirst.mock.calls[0][0].where
    expect(where.staffId).toBe('s1')
    expect(where.active).toBe(true)
    expect(where.staff.active).toBe(true)
    expect(where.venue.planTier).toEqual({ in: [PlanTier.PRO] })
  })

  it('sin vinculo que cumpla, NO pertenece', async () => {
    mockFindFirst.mockResolvedValue(null)
    await expect(staffMatchesAudience('atacante', sinFiltros)).resolves.toBe(false)
  })
})
