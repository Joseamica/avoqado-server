/**
 * `update_supplier` (hz:e0204fcf:D4): el conector veía la «Orden Mínima» de un proveedor pero no podía ponerla ni editarlo.
 * Escritura en dos pasos, sólo en el modo libre. El recorrido contra Postgres vive en customer-safety.integration.test.ts.
 */
import { prismaMock } from '../../__helpers__/setup'
import { registerProcurementTools } from '../../../src/mcp/tools/procurement'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TOOLS } from '../../../src/mcp/directory/catalog'
import type { McpScope } from '../../../src/mcp/scope'

const mockUpdate = jest.fn()
const mockPlanGate = jest.fn()
const mockPermission = jest.fn()
jest.mock('@/services/dashboard/supplier.service', () => ({ updateSupplier: (...a: unknown[]) => mockUpdate(...a) }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...a) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockPermission(...a),
  }),
}))

const handlers = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
registerProcurementTools(
  { tool: (...a: any[]) => handlers.set(a[0], a.at(-1)) } as never,
  { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope,
)
const call = async (args: Record<string, unknown>) =>
  JSON.parse((await handlers.get('update_supplier')!({ venueId: 'v1', supplierId: 'sup1', ...args })).content[0].text)

const updatedAt = new Date('2026-12-10T18:00:00.000Z')
const supplier = { id: 'sup1', venueId: 'v1', name: 'Lácteos del Valle', email: 'a@b.mx', minimumOrder: null, leadTimeDays: 3, updatedAt }
const findFirst = prismaMock.supplier.findFirst as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  findFirst.mockReset().mockResolvedValueOnce(supplier).mockResolvedValue(null)
  mockUpdate.mockResolvedValue({ ...supplier, minimumOrder: 1500 })
})

describe('update_supplier', () => {
  it('es escritura del modo libre y no entra al conector certificado', () => {
    expect(TOOL_EFFECTS.update_supplier).toBe('write')
    expect(DIRECTORY_TOOLS.has('update_supplier')).toBe(false)
  })

  it('sin confirm enseña antes → después y no escribe', async () => {
    const out = await call({ minimumOrder: 1500 })
    expect(mockPermission).toHaveBeenCalledWith('inventory:update', 'v1')
    expect(out).toMatchObject({
      requiresConfirmation: true,
      expectedUpdatedAt: updatedAt.toISOString(),
      change: { from: { minimumOrder: null }, to: { minimumOrder: 1500 } },
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('confirmado guarda sólo lo pedido, con autor, la versión que se vio y la app en la bitácora', async () => {
    const out = await call({ minimumOrder: 0, confirm: true, expectedUpdatedAt: updatedAt.toISOString() })
    expect(out.ok).toBe(true)
    expect(mockUpdate).toHaveBeenCalledWith(
      'v1',
      'sup1',
      { minimumOrder: 0 },
      {
        staffId: 's1',
        expectedUpdatedAt: updatedAt,
        log: { campos: ['minimumOrder'], source: 'customer-mcp' },
      },
    )
  })

  it('si alguien guarda entre la revisión y la escritura, pide otra vista previa (no un error interno)', async () => {
    mockUpdate.mockRejectedValueOnce(Object.assign(new Error('Record to update not found'), { code: 'P2025' }))
    const out = await call({ minimumOrder: 1, confirm: true, expectedUpdatedAt: updatedAt.toISOString() })
    expect(out).toMatchObject({ ok: false, needsInput: true })
  })

  it('si lo borran justo antes de escribir, pide otra vista previa en español', async () => {
    mockUpdate.mockRejectedValueOnce(Object.assign(new Error('Supplier with ID sup1 not found'), { statusCode: 404 }))
    const out = await call({ minimumOrder: 1, confirm: true, expectedUpdatedAt: updatedAt.toISOString() })
    expect(out).toMatchObject({ ok: false, needsInput: true, error: expect.stringContaining('vista previa') })
  })

  it('no devuelve ni anota datos que no se pidió cambiar', async () => {
    const out = await call({ minimumOrder: 1, confirm: true, expectedUpdatedAt: updatedAt.toISOString() })
    expect(JSON.stringify([out, mockUpdate.mock.calls])).not.toContain('a@b.mx')
  })

  it('si el proveedor cambió después de la vista previa no escribe', async () => {
    const out = await call({ minimumOrder: 1500, confirm: true, expectedUpdatedAt: '2026-12-10T17:00:00.000Z' })
    expect(out.needsInput).toBe(true)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('no renombra con el nombre de otro proveedor', async () => {
    findFirst.mockReset().mockResolvedValueOnce(supplier).mockResolvedValueOnce({ id: 'sup2' })
    const out = await call({ name: 'LACTEOS DEL VALLE 2' })
    expect(out).toMatchObject({ ok: false, needsInput: true, existingSupplierId: 'sup2' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('proveedor de otra sucursal o borrado: no lo encuentra', async () => {
    findFirst.mockReset().mockResolvedValue(null)
    const out = await call({ minimumOrder: 1 })
    expect(out.needsInput).toBe(true)
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 'sup1', venueId: 'v1', deletedAt: null } })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('sin nada que cambiar, otra sucursal o sin plan: no escribe', async () => {
    expect((await call({})).needsInput).toBe(true)
    await expect(call({ venueId: 'foreign', minimumOrder: 1 })).rejects.toThrow('out of scope')
    mockPlanGate.mockResolvedValueOnce('requiere PREMIUM')
    expect((await call({ minimumOrder: 1 })).planRequired).toBe(true)
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
