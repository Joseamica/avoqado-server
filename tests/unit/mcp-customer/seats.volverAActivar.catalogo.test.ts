/**
 * «Volver a activarlas» por el MCP atravesando el catálogo REAL (hz:4f44541a:D13, Codex c3 #2): la confirmación queda atada a
 * las personas que la vista previa NOMBRÓ. Si después se libera más lugar, confirmar con la lista original no prende a nadie más.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerSeatTools } from '@/mcp/tools/seats'

const mockPreview = jest.fn()
const mockReactivate = jest.fn()
const mockStatus = jest.fn()
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  getVenueSeatStatus: (...a: unknown[]) => mockStatus(...a),
  previewSeatCapReactivation: (...a: unknown[]) => mockPreview(...a),
  reactivateSeatCapSuspended: (...a: unknown[]) => mockReactivate(...a),
  getDowngradePreview: jest.fn(),
  scheduleDowngradeToFree: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

const venueId = 'cm12345678901234567890123'
const ana = 'cm52345678901234567890123'
const beto = 'cm62345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['teams:read', 'teams:update'] } as never]]),
}

let server: McpServer
let client: Client
const call = async (a: Record<string, unknown>) => {
  const r = await client.callTool({ name: 'reactivate_seat_cap_suspended_users', arguments: a })
  return JSON.parse((r.content as Array<{ text: string }>)[0].text)
}

beforeEach(async () => {
  jest.clearAllMocks()
  mockStatus.mockResolvedValue({ suspendedByCap: { total: 2, people: [] } })
  // Hay lugar para una: vuelve Ana, la más reciente.
  mockPreview.mockResolvedValue({
    cap: 2,
    room: 1,
    wouldRestore: [ana],
    people: [{ id: ana, firstName: 'Ana', lastName: 'Ruiz', role: 'WAITER', since: null }],
    wouldNotRestore: [],
  })
  mockReactivate.mockResolvedValue({ restored: [ana], notRestored: [], cap: 2, remaining: 1 })
  server = new McpServer({ name: 'equipo', version: '1' })
  configureToolCatalog(server, scope)
  registerSeatTools(server, scope)
  client = new Client({ name: 'volver-a-activar', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

describe('reactivate_seat_cap_suspended_users con el catálogo real', () => {
  it('🔴 la vista previa nombra a Ana y la confirmación firmada prende SÓLO a Ana', async () => {
    const preview = await call({ venueId, staffVenueIds: [ana, beto] })
    expect(preview.requiresConfirmation).toBe(true)
    expect(preview.wouldRestore).toEqual([{ staffVenueId: ana, name: 'Ana Ruiz' }])
    expect(preview.confirmationArguments).toEqual({ venueId, staffVenueIds: [ana] })

    const out = await call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })

    expect(out.ok).toBe(true)
    expect(mockReactivate).toHaveBeenCalledWith(venueId, expect.objectContaining({ staffVenueIds: [ana], callerRole: 'OWNER' }))
  })

  it('si al confirmar ya no cabe nadie, no dice que volvió (hz:39ee10e9:D4, Codex r4 #7)', async () => {
    mockReactivate.mockResolvedValue({ restored: [], notRestored: [{ id: ana, reason: 'NO_ROOM' }], cap: 2, remaining: 2 })
    const preview = await call({ venueId, staffVenueIds: [ana] })
    const out = await call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })
    expect(out).toMatchObject({ ok: false, restored: 0, notRestored: [{ staffVenueId: ana, why: 'ya no cabe en el plan' }] })
    expect(out.error).toContain('No se volvió a activar a nadie')
  })

  it('🔴 confirmar con la lista original (Ana y Beto) y el token de la vista previa se rechaza', async () => {
    const preview = await call({ venueId, staffVenueIds: [ana, beto] })

    const out = await call({ venueId, staffVenueIds: [ana, beto], confirm: true, confirmationToken: preview.confirmationToken })

    expect(out.ok).toBe(false)
    expect(out.needsInput).toBe(true)
    expect(mockReactivate).not.toHaveBeenCalled()
  })

  it('🔴 una vista previa VACÍA no deja confirmar: si después se libera lugar, Ana no vuelve sin haberse nombrado (Codex c4 #1)', async () => {
    mockPreview.mockResolvedValue({ cap: 2, room: 0, wouldRestore: [], people: [], wouldNotRestore: [] })
    const preview = await call({ venueId, staffVenueIds: [ana] })
    expect(preview.requiresConfirmation).not.toBe(true)
    expect(preview.confirmationToken).toBeUndefined()
    expect(preview.wouldRestore).toEqual([])

    // Otra persona cancela una invitación: ahora sí cabe Ana. Confirmar sin una vista previa que la nombre no escribe.
    mockPreview.mockResolvedValue({
      cap: 2,
      room: 1,
      wouldRestore: [ana],
      people: [{ id: ana, firstName: 'Ana', lastName: 'Ruiz', role: 'WAITER', since: null }],
      wouldNotRestore: [],
    })
    const out = await call({ venueId, staffVenueIds: [ana], confirm: true, confirmationToken: preview.confirmationToken })

    expect(out.ok).toBe(false)
    expect(mockReactivate).not.toHaveBeenCalled()
  })

  it('🔴 nadie vuelve por el PUESTO (plan sin tope): no le pide mejorar el plan, le dice a quién pedirlo (Codex c5 #6)', async () => {
    mockPreview.mockResolvedValue({ cap: null, room: null, wouldRestore: [], people: [], wouldNotRestore: [] })
    const preview = await call({ venueId })
    expect(preview.message).toMatch(/puesto mayor/)
    expect(preview.message).not.toMatch(/mejora el plan/)
  })

  it('rumbo B: al confirmar dice quién no volvió y por qué, con lo que vio el SERVIDOR al escribir', async () => {
    mockReactivate.mockResolvedValue({ restored: [], notRestored: [{ id: ana, reason: 'NO_ROOM' }], cap: 2, remaining: 1 })
    const preview = await call({ venueId, staffVenueIds: [ana] })

    const out = await call({ ...preview.confirmationArguments, confirm: true, confirmationToken: preview.confirmationToken })

    expect(out.restored).toBe(0)
    expect(out.notRestored).toEqual([{ staffVenueId: ana, reason: 'NO_ROOM', why: expect.stringMatching(/ya no cabe/) }])
  })

  it('🔴 con lista, nadie volvería porque ya la activaron: no culpa al puesto (Codex c7 #5)', async () => {
    mockPreview.mockResolvedValue({
      cap: 2,
      room: 1,
      wouldRestore: [],
      people: [],
      wouldNotRestore: [{ id: ana, reason: 'NOT_SUSPENDED', name: 'Ana Ruiz' }],
    })
    const preview = await call({ venueId, staffVenueIds: [ana] })
    expect(preview.requiresConfirmation).toBe(false)
    expect(preview.message).toMatch(/ya no estaba apagada/)
    expect(preview.message).not.toMatch(/puesto mayor|mejora el plan/)
  })

  it('🔴 con lista, cada motivo va con su nombre, aunque ya no quede nadie apagado (Codex c8 #6)', async () => {
    mockStatus.mockResolvedValue({ suspendedByCap: { total: 0, people: [] } })
    mockPreview.mockResolvedValue({
      cap: null,
      room: null,
      wouldRestore: [],
      people: [],
      wouldNotRestore: [
        { id: ana, reason: 'NOT_SUSPENDED', name: 'Ana Ruiz' },
        { id: beto, reason: 'OUT_OF_REACH', name: 'Beto Paz' },
      ],
    })
    const preview = await call({ venueId, staffVenueIds: [ana, beto] })
    expect(preview.message).toMatch(/Ana Ruiz ya no estaba apagada/)
    expect(preview.message).toMatch(/Beto Paz tiene un puesto mayor/)
    expect(preview.message).not.toMatch(/No hay nadie apagado/)
    expect(preview.wouldNotRestore).toEqual([
      { staffVenueId: ana, name: 'Ana Ruiz', why: expect.stringMatching(/ya no estaba apagada/) },
      { staffVenueId: beto, name: 'Beto Paz', why: expect.stringMatching(/puesto mayor/) },
    ])
  })

  it('nadie vuelve porque el plan está lleno: ahí sí dice que mejore el plan', async () => {
    mockPreview.mockResolvedValue({ cap: 2, room: 0, wouldRestore: [], people: [], wouldNotRestore: [] })
    const preview = await call({ venueId })
    expect(preview.message).toMatch(/mejora el plan/)
    expect(preview.message).not.toMatch(/puesto mayor/)
  })
})

// B4 P5: el tope de un plan nuevo va con su nombre y con el plan que da más lugares, tal cual lo manda el servicio.
describe('get_venue_seat_status con el catálogo real', () => {
  const leer = async () => {
    const r = await client.callTool({ name: 'get_venue_seat_status', arguments: { venueId } })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  const cupo = { cap: 2, active: 2, pending: 0, current: 2, allowed: false, exempt: false, suspendedByCap: { total: 0, people: [] } }

  it('pasa `limite` tal cual si viene; si no, la respuesta es la de antes', async () => {
    mockStatus.mockResolvedValue({ ...cupo, readAt: 'x' })
    expect(await leer()).toEqual({ venueId, ...cupo })
    for (const sube of [{ plan: 'Pro', usuarios: null }, null]) {
      mockStatus.mockResolvedValue({ ...cupo, readAt: 'x', limite: { plan: 'Esencial', sube } })
      expect(await leer()).toEqual({ venueId, ...cupo, limite: { plan: 'Esencial', sube } })
    }
  })

  it('su descripción habla también de los planes con su propio tope, no sólo del gratis', async () => {
    const { tools } = await client.listTools()
    expect(tools.find(t => t.name === 'get_venue_seat_status')!.description).toMatch(/plans? with (its|their) own user (cap|limit)/i)
  })
})
