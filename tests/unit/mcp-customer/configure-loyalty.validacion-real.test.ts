/**
 * Tarjeta de sellos fase 1: la vista previa de `configure_loyalty` pasa por la validación REAL del servicio (`validarProgramaDeSellos`),
 * sin simularla: lo que el guardado rechazaría, la vista previa lo dice antes de ofrecer confirmar, y nunca crea el programa.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: v }),
    requirePermission: jest.fn(),
  }),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const preview = async (args: Record<string, unknown>) =>
  JSON.parse((await handlers.get('configure_loyalty')!({ venueId: 'v1', ...args }, {})).content[0].text)

const PROGRAMA = {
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
  stampRewardProductId: null,
  stampRewardCategoryId: null,
  stampRewardLabel: 'Un café gratis',
  stampEarnProductIds: [],
  stampEarnCategoryIds: [],
}

beforeAll(() => {
  registerLoyaltyTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})

beforeEach(() => {
  prismaMock.loyaltyConfig.findFirst.mockResolvedValue(PROGRAMA as never)
  prismaMock.product.findFirst.mockResolvedValue({ id: 'p1' } as never)
  prismaMock.product.findMany.mockResolvedValue([] as never)
  prismaMock.menuCategory.findMany.mockResolvedValue([] as never)
  prismaMock.product.count.mockImplementation((async ({ where }: any) => where.id.in.length) as never)
  prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) => (where.deletedAt ? 0 : where.id.in.length)) as never)
})

describe('configure_loyalty · la vista previa usa la validación REAL del servicio', () => {
  it('un premio con producto Y categoría a la vez se rechaza en la vista previa, con el texto del guardado', async () => {
    const out = await preview({ stampRewardProductId: 'p1', stampRewardCategoryId: 'c1' })

    // R10b (Codex r3): el texto dice dónde cambiarlo (la conexión certificada no puede limpiar la categoría).
    expect(out).toEqual({ ok: false, error: 'Elige un producto o una categoría, no los dos: cámbialo en Lealtad › Tarjeta de sellos' })
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('con la regla cumplida (sólo la categoría) ofrece confirmar, y la vista previa nunca crea ni escribe el programa', async () => {
    const out = await preview({ stampRewardCategoryId: 'c1', stampRewardProductId: null })

    expect(out.requiresConfirmation).toBe(true)
    expect(prismaMock.loyaltyConfig.create).not.toHaveBeenCalled()
    expect(prismaMock.loyaltyConfig.upsert).not.toHaveBeenCalled()
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })
})

/**
 * Ronda 3 · R10 de Codex código r2 (hz:ca384958:D2), dictamen: se MANTIENE el rechazo al limpiar el producto con «Un producto gratis»
 * encendido y sin categoría (no vuelve a «lo más caro»). Sólo cambia el texto que ve el MCP: dice CÓMO (un producto con
 * `stampRewardProductId`, o una categoría desde el panel), porque la conexión certificada no tiene el campo de la categoría.
 */
describe('configure_loyalty · R10 · «Elige qué se regala» dice cómo', () => {
  it('🔴 limpiar el producto con el premio de producto encendido y sin categoría ⇒ el rechazo dice cómo elegirlo', async () => {
    const out = await preview({ stampRewardProductId: null })

    expect(out).toEqual({
      ok: false,
      error:
        'Elige qué se regala: pasa un producto en stampRewardProductId, o elige una categoría desde el panel (Lealtad › Tarjeta de sellos).',
    })
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })
})
