import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'

const mockFind = jest.fn()
const mockProductos = jest.fn()
const mockCategorias = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    loyaltyConfig: { findFirst: (...a: unknown[]) => mockFind(...(a as [])) },
    product: { findMany: (...a: unknown[]) => mockProductos(...(a as [])) },
    menuCategory: { findMany: (...a: unknown[]) => mockCategorias(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('loyalty_status')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerLoyaltyTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockProductos.mockResolvedValue([])
  mockCategorias.mockResolvedValue([])
})

describe('loyalty_status', () => {
  it('rejects a venue outside the caller scope', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('returns the program settings when configured', async () => {
    mockFind.mockResolvedValueOnce({
      active: true,
      pointsPerDollar: 2,
      pointsPerVisit: 10,
      redemptionRate: 0.05,
      minPointsRedeem: 100,
      pointsExpireDays: 365,
    })
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.configured).toBe(true)
    expect(out.program).toEqual({
      active: true,
      pointsPerDollar: 2,
      pointsPerVisit: 10,
      redemptionRate: 0.05,
      minPointsToRedeem: 100,
      pointsExpireDays: 365,
      // D27: la regla dicha en palabras, para que el asistente no la explique como «a los N días de ganarse».
      pointsExpireRule: 'Si un cliente pasa 365 días sin movimientos en sus puntos (ganar, canjear o un ajuste), vencen todos sus puntos.',
    })
  })

  it('D27: with the program off, it does not announce an expiration rule (nothing expires)', async () => {
    mockFind.mockResolvedValueOnce({
      active: false,
      pointsPerDollar: 1,
      pointsPerVisit: 0,
      redemptionRate: 0.01,
      minPointsRedeem: 100,
      pointsExpireDays: 365,
    })
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.program.pointsExpireRule).toBeUndefined()
  })

  it('returns configured:false / program:null when no program exists (read never creates one)', async () => {
    mockFind.mockResolvedValueOnce(null)
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.configured).toBe(false)
    expect(out.program).toBeNull()
  })

  describe('la tarjeta de sellos', () => {
    const CON_SELLOS = {
      active: true,
      pointsPerDollar: 1,
      pointsPerVisit: 0,
      redemptionRate: 0.01,
      minPointsRedeem: 100,
      pointsExpireDays: null,
      stampsEnabled: true,
      stampsRequired: 7,
      maxStampsPerDay: 1,
      stampRewardType: 'FREE_PRODUCT',
      stampRewardValue: null,
      stampRewardLabel: 'Un café gratis',
      stampRewardProductId: null,
      stampRewardCategoryId: 'c-cafes',
      stampEarnProductIds: ['p-pan'],
      stampEarnCategoryIds: ['c-postres', 'c-cafes'],
    }

    it('loyalty_status devuelve la tarjeta: la regla, el premio y qué da sello, con NOMBRES (no ids sueltos)', async () => {
      mockFind.mockResolvedValueOnce(CON_SELLOS)
      mockProductos.mockResolvedValueOnce([{ id: 'p-pan', name: 'Pan dulce' }])
      mockCategorias.mockResolvedValueOnce([
        { id: 'c-cafes', name: 'Cafés' },
        { id: 'c-postres', name: 'Postres' },
      ])

      const out = parse(await call({ venueId: 'v1' }))

      expect(out.stamps).toEqual({
        enabled: true,
        required: 7,
        maxPerDay: 1,
        rewardType: 'FREE_PRODUCT',
        rewardLabel: 'Un café gratis',
        rewardCategory: 'Cafés',
        earnProducts: ['Pan dulce'],
        earnCategories: ['Postres', 'Cafés'],
      })
      // Los nombres se buscan sólo en ESTE negocio.
      expect(mockProductos.mock.calls[0][0].where).toMatchObject({ venueId: 'v1' })
      expect(mockCategorias.mock.calls[0][0].where).toMatchObject({ venueId: 'v1' })
      // Y lo de los puntos se queda como estaba.
      expect(out.program.minPointsToRedeem).toBe(100)
    })

    it('un premio de producto dice el producto; uno de monto o porcentaje, su valor; sin lista, «todas las ventas»', async () => {
      mockFind.mockResolvedValueOnce({
        ...CON_SELLOS,
        stampRewardType: 'PERCENTAGE',
        stampRewardValue: 15,
        stampRewardProductId: 'p-cafe',
        stampRewardCategoryId: null,
        stampEarnProductIds: [],
        stampEarnCategoryIds: [],
      })
      mockProductos.mockResolvedValueOnce([{ id: 'p-cafe', name: 'Café' }])

      const out = parse(await call({ venueId: 'v1' }))

      expect(out.stamps).toEqual({
        enabled: true,
        required: 7,
        maxPerDay: 1,
        rewardType: 'PERCENTAGE',
        rewardLabel: 'Un café gratis',
        rewardValue: 15,
        rewardProduct: 'Café',
        earnProducts: [],
        earnCategories: [],
      })
      expect(mockCategorias).not.toHaveBeenCalled() // sin categorías no hay nada que buscar
    })

    it('un producto o categoría que ya no existe se dice, no se omite en silencio', async () => {
      mockFind.mockResolvedValueOnce({ ...CON_SELLOS, stampEarnProductIds: ['p-borrado'], stampRewardCategoryId: null })

      const out = parse(await call({ venueId: 'v1' }))

      expect(out.stamps.earnProducts).toEqual(['(ya no existe)'])
    })

    // Codex código r1 · menor: el dueño no puede ver un producto archivado como un premio válido.
    it('un producto o una categoría archivados salen con su nombre y «(archivado)»', async () => {
      mockFind.mockResolvedValueOnce({ ...CON_SELLOS, stampRewardProductId: 'p-viejo', stampEarnCategoryIds: ['c-vieja'] })
      mockProductos.mockResolvedValueOnce([{ id: 'p-viejo', name: 'Café de olla', deletedAt: new Date('2026-11-01') }])
      mockCategorias.mockResolvedValueOnce([{ id: 'c-vieja', name: 'Postres', deletedAt: new Date('2026-11-01') }])

      const out = parse(await call({ venueId: 'v1' }))

      expect(out.stamps.rewardProduct).toBe('Café de olla (archivado)')
      expect(out.stamps.earnCategories).toEqual(['Postres (archivada)'])
      expect(mockProductos.mock.calls[0][0].select).toMatchObject({ deletedAt: true })
    })

    it('sin programa, tampoco hay tarjeta: stamps null, y no se busca nada', async () => {
      mockFind.mockResolvedValueOnce(null)

      const out = parse(await call({ venueId: 'v1' }))

      expect(out.stamps).toBeNull()
      expect(mockProductos).not.toHaveBeenCalled()
      expect(mockCategorias).not.toHaveBeenCalled()
    })
  })
})
