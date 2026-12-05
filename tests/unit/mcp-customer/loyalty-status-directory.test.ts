/**
 * Tarjeta de sellos fase 1: `loyalty_status` ya estaba en la tanda revisada del certificado (/mcp/directory). Su salida nueva
 * (`stamps`, la tarjeta con nombres) nace sólo en el MCP libre: por el catálogo REAL, el perfil libre la trae y el certificado no.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { prismaMock } from '@tests/__helpers__/setup'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerLoyaltyTools } from '@/mcp/tools/loyalty'

// La tanda del certificado que trae `loyalty_status` depende del entorno; aquí se fija para probar el filtro de su salida.
jest.mock('@/mcp/directory/catalog', () => ({
  ...jest.requireActual('@/mcp/directory/catalog'),
  DIRECTORY_TOOLS: new Set(['loyalty_status']),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))

const SCOPE = {
  staffId: 's1',
  activeOrg: 'o1',
  scopes: ['mcp:read'],
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map([['v1', { role: 'OWNER', corePermissions: ['loyalty:read'] }]]),
} as unknown as McpScope

const CONFIG = {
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
  stampRewardCategoryId: 'c-cafes',
  stampRewardLabel: 'Un café gratis',
  stampEarnProductIds: [],
  stampEarnCategoryIds: [],
}

async function conectar(perfil: 'manual' | 'directory') {
  const server = new McpServer({ name: 'sellos', version: '1' })
  configureToolCatalog(server, SCOPE, perfil)
  registerLoyaltyTools(server, SCOPE)
  const client = new Client({ name: 'prueba', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  return {
    client,
    cerrar: async () => {
      await client.close()
      await server.close()
    },
  }
}

describe('loyalty_status por el catálogo real', () => {
  beforeEach(() => {
    prismaMock.loyaltyConfig.findFirst.mockResolvedValue(CONFIG as never)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ id: 'c-cafes', name: 'Cafés' }] as never)
  })

  it('el MCP libre devuelve la tarjeta (`stamps`) y el certificado no, pero lo demás sí', async () => {
    const libre = await conectar('manual')
    const certificado = await conectar('directory')
    try {
      const abierto = (await libre.client.callTool({ name: 'loyalty_status', arguments: { venueId: 'v1' } })).structuredContent as {
        data: Record<string, any>
      }
      const revisado = (await certificado.client.callTool({ name: 'loyalty_status', arguments: { venueId: 'v1' } })).structuredContent as {
        data: Record<string, any>
      }

      expect(abierto.data.stamps).toMatchObject({ enabled: true, required: 7, rewardCategory: 'Cafés' })
      expect('stamps' in revisado.data).toBe(false)
      // Lo que ya se había revisado sale igual en los dos.
      expect(revisado.data.program).toEqual(abierto.data.program)
      expect(revisado.data).toMatchObject({ venueId: 'v1', configured: true })
    } finally {
      await libre.cerrar()
      await certificado.cerrar()
    }
  })
})
