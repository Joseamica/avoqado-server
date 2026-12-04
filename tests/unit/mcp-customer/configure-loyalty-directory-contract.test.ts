/**
 * Codex código r1 · H9 (hz:ca384958:D2): `configure_loyalty` ya estaba en el catálogo CERTIFICADO (/mcp/directory). Lo que revisaron Claude
 * y OpenAI no cambia: su esquema de entrada es, campo por campo, el de `origin/develop`. La configuración ampliada (tope 0 = sin límite,
 * qué da sello, la categoría del premio) vive sólo en el MCP libre.
 *
 * Se compara por el catálogo REAL (`configureToolCatalog`), con el JSON que ve un cliente (`tools/list`): el certificado con la tool de
 * hoy contra el esquema de develop copiado tal cual abajo (la foto revisada).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerLoyaltyTools } from '@/mcp/tools/loyalty'

jest.mock('@/mcp/directory/catalog', () => ({
  ...jest.requireActual('@/mcp/directory/catalog'),
  DIRECTORY_TOOLS: new Set(['configure_loyalty']),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))

const SCOPE = {
  staffId: 's1',
  activeOrg: 'o1',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map([['v1', { role: 'OWNER', corePermissions: ['loyalty:update'] }]]),
} as unknown as McpScope

/** La entrada de `configure_loyalty` en `origin/develop` (la que revisó el certificado), copiada tal cual. */
const ENTRADA_DE_DEVELOP = {
  venueId: z.string().describe('Venue whose program to configure (must be in your scope)'),
  active: z.boolean().optional().describe('Turn the program on/off'),
  pointsPerDollar: z.number().min(0).optional().describe('Points earned per $1 spent'),
  pointsPerVisit: z.number().int().min(0).optional().describe('Points earned per visit'),
  redemptionRate: z.number().min(0).optional().describe('Money value of 1 point (e.g. 0.05)'),
  minPointsToRedeem: z.number().int().min(0).optional().describe('Minimum points required to redeem'),
  pointsExpireDays: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe('Days a customer can go without any points activity before ALL of their points expire; null = never'),
  stampsEnabled: z.boolean().optional().describe('Turn the STAMP card on/off (buy N, get a reward)'),
  stampsRequired: z.number().int().min(2).max(50).optional().describe('Stamps needed to fill one card'),
  maxStampsPerDay: z.number().int().min(1).optional().describe('Max stamps one customer earns per day'),
  stampRewardType: z
    .enum(['FREE_PRODUCT', 'FIXED_AMOUNT', 'PERCENTAGE'])
    .optional()
    .describe('What a full card wins: FREE_PRODUCT (priciest item on the check), FIXED_AMOUNT or PERCENTAGE'),
  stampRewardValue: z.number().min(0).nullable().optional().describe('Amount ($) or percentage (0-100) of the reward'),
  stampRewardProductId: z.string().nullable().optional().describe('Product the reward refers to; must belong to the venue'),
  stampRewardLabel: z.string().min(1).max(60).optional().describe('How the reward reads on the wallet card'),
  confirm: z.boolean().optional().describe('Must be true to actually apply; without it you get a preview (current → new)'),
}

async function entradaDe(perfil: 'manual' | 'directory', registrar: (server: McpServer) => void) {
  const server = new McpServer({ name: 'contrato', version: '1' })
  configureToolCatalog(server, SCOPE, perfil)
  registrar(server)
  const client = new Client({ name: 'prueba', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const { tools } = await client.listTools()
    return tools.find(t => t.name === 'configure_loyalty')!.inputSchema as { properties: Record<string, unknown>; required?: string[] }
  } finally {
    await client.close()
    await server.close()
  }
}

describe('H9 · configure_loyalty en el catálogo certificado', () => {
  it('🔴 su esquema de entrada es, campo por campo, el de develop (llaves y restricciones)', async () => {
    const certificado = await entradaDe('directory', server => registerLoyaltyTools(server, SCOPE))
    const develop = await entradaDe('manual', server =>
      (server as unknown as { tool: (...a: unknown[]) => void }).tool('configure_loyalty', 'develop', ENTRADA_DE_DEVELOP, async () => ({
        content: [{ type: 'text', text: '{}' }],
      })),
    )

    expect(Object.keys(certificado.properties).sort()).toEqual(Object.keys(develop.properties).sort())
    for (const campo of Object.keys(develop.properties))
      expect([campo, certificado.properties[campo]]).toEqual([campo, develop.properties[campo]])
    expect(certificado.required ?? []).toEqual(develop.required ?? [])
  })

  it('el MCP libre conserva lo ampliado: tope 0 (sin límite) y qué da sello', async () => {
    const libre = await entradaDe('manual', server => registerLoyaltyTools(server, SCOPE))
    expect(libre.properties.maxStampsPerDay).toMatchObject({ minimum: 0 })
    expect(Object.keys(libre.properties)).toEqual(
      expect.arrayContaining(['stampEarnProductIds', 'stampEarnCategoryIds', 'stampRewardCategoryId']),
    )
  })
})
