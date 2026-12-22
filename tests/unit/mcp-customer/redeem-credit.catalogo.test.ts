/**
 * `redeem_credit` atravesando el catálogo REAL (hz:b32ef103:D1, Codex r2 #1): se confirma sobre el paquete que se VIO. Si mientras tanto otra
 * persona usó sus créditos, no se canjea nada; antes, la confirmación volvía a elegir y descontaba de otro paquete de la clienta.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { issueConfirmation } from '@/mcp/confirmation'
import type { McpScope } from '@/mcp/scope'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'

const mockRedeem = jest.fn()
jest.mock('@/services/dashboard/creditPack.dashboard.service', () => ({
  redeemItemManually: (...a: unknown[]) => mockRedeem(...a),
  adjustItemBalance: jest.fn(),
  getCreditPacks: jest.fn(),
  getCreditPackPurchases: jest.fn(),
  getPurchases: jest.fn(),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

type Saldo = { id: string; quedan: number; vence: string; servicio?: string }
/** Los paquetes de la clienta; la búsqueda de abajo respeta el `where` que le manda la herramienta (saldo, id y vencimiento). */
let saldos: Saldo[] = []
const mockBuscar = jest.fn(async ({ where }: any) => {
  const desde: Date | undefined = where.creditPackPurchase.OR?.find((o: any) => o.expiresAt?.gte)?.expiresAt.gte
  return saldos
    .filter(s => s.quedan > 0 && (!where.id || where.id === s.id) && (!desde || new Date(s.vence) >= desde))
    .map(s => ({
      id: s.id,
      remainingQuantity: s.quedan,
      unlimited: false,
      product: { name: s.servicio ?? 'Yoga' },
      creditPackPurchase: { expiresAt: new Date(s.vence), daysFromFirstClass: null, creditPack: { name: `Paquete ${s.id}` } },
    }))
})
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    customer: { findMany: jest.fn().mockResolvedValue([{ id: 'c1', firstName: 'Ana', lastName: 'P' }]) },
    creditItemBalance: { findMany: (a: unknown) => mockBuscar(a) },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv1' }) },
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) },
  },
}))

const venueId = 'cm12345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: ['creditPacks:read', 'creditPacks:redeem'] } as never]]),
}

let server: McpServer
let client: Client
const call = async (a: Record<string, unknown>) => {
  const r = await client.callTool({ name: 'redeem_credit', arguments: { venueId, search: 'ana', ...a } })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}
const confirma = (previa: any) => call({ ...previa.confirmationArguments, confirm: true, confirmationToken: previa.confirmationToken })

beforeEach(async () => {
  jest.clearAllMocks()
  mockRedeem.mockResolvedValue({ id: 'txn1' })
  saldos = [
    { id: 'A', quedan: 3, vence: '2099-01-10T00:00:00Z' },
    { id: 'B', quedan: 5, vence: '2099-06-10T00:00:00Z' },
  ]
  server = new McpServer({ name: 'paquetes', version: '1' })
  configureToolCatalog(server, scope)
  registerCreditPackTools(server, scope)
  client = new Client({ name: 'canje-dos-pasos', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

describe('redeem_credit con el catálogo real: se confirma el paquete que se VIO', () => {
  it('camino normal: la vista previa dice cuál, y la confirmación descuenta de ése', async () => {
    const previa = await call({ quantity: 3 })
    expect(previa).toMatchObject({ requiresConfirmation: true, preview: { pack: 'Paquete A', remaining: 3, after: 0 } })
    expect(previa.confirmationArguments).toMatchObject({ quantity: 3, resolvedBalanceId: 'A', expectedRemaining: 3 })
    expect(await confirma(previa)).toMatchObject({ ok: true, redeemed: { pack: 'Paquete A', quantity: 3 } })
    expect(mockRedeem.mock.calls).toEqual([[venueId, 'A', 'sv1', undefined, undefined, 3, 3]])
  })

  it('🔴 Codex r2 #1: otra persona usó 1 del A antes de confirmar ⇒ no toca el B: dice que no alcanza', async () => {
    const previa = await call({ quantity: 3 })
    saldos[0].quedan = 2
    const r = await confirma(previa)
    expect(r).toMatchObject({ ok: false })
    expect(r.error).toBe('Al paquete "Paquete A" de Ana P sólo le quedan 2 de "Yoga": no alcanza para canjear 3.')
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 Codex r1 #4: el A se agotó antes de confirmar ⇒ tampoco toca el B', async () => {
    const previa = await call({ quantity: 3 })
    saldos[0].quedan = 0
    const r = await confirma(previa)
    expect(r).toEqual({ ok: false, error: 'El paquete que se vio ya no tiene créditos disponibles. Pide otra vista previa.' })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 hz:16b4e757:D3: repetir la MISMA confirmación (se perdió la respuesta) no descuenta otra vez', async () => {
    // Lo que hace el SERVIDOR de verdad con lo que se vio: tests/integration/credit-packs/llaveDeCanjeYAjuste.http.integration.test.ts.
    mockRedeem.mockImplementation(async (_venue, id, _staff, _razon, _llave, cantidad, visto) => {
      const saldo = saldos.find(s => s.id === id)!
      if (visto !== undefined && visto !== saldo.quedan)
        throw new Error(`Este saldo cambió mientras lo veías: ahora quedan ${saldo.quedan}.`)
      saldo.quedan -= cantidad
      return { id: 'txn1' }
    })
    const previa = await call({ quantity: 1 })
    expect(await confirma(previa)).toMatchObject({ ok: true })
    expect(await confirma(previa)).toEqual({ ok: false, error: 'Este saldo cambió mientras lo veías: ahora quedan 2.' })
    expect(saldos[0].quedan).toBe(2)
  })

  it('cambiar el paquete al confirmar no pasa: pide otra vista previa', async () => {
    const previa = await call({ quantity: 3 })
    const r = await call({
      ...previa.confirmationArguments,
      resolvedBalanceId: 'B',
      confirm: true,
      confirmationToken: previa.confirmationToken,
    })
    expect(r.needsInput).toBe(true)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 Codex r3 #1: una vista previa de antes de publicar esto (firmada sin el paquete) pide otra: no elige por su cuenta', async () => {
    const vieja = { venueId, search: 'ana', quantity: 1 }
    const r = await call({ ...vieja, confirm: true, confirmationToken: issueConfirmation(scope, 'redeem_credit', vieja) })
    expect(r).toEqual({
      ok: false,
      needsInput: true,
      error: 'Esta confirmación es de una vista previa anterior: pide la vista previa otra vez.',
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('Codex r2 #5: un paquete ya vencido no estorba: ofrece el vigente', async () => {
    saldos[0].vence = '2020-01-10T00:00:00Z'
    expect(await call({ quantity: 3 })).toMatchObject({ preview: { pack: 'Paquete B', remaining: 5, after: 2 } })
  })
})
