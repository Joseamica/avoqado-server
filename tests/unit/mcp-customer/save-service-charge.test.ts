/** `save_service_charge` (MCP libre, hz:bbceb700:D9): vista previa antes de escribir, y al editar se guarda contra lo que se vio. */
import { registerServiceChargeTools } from '../../../src/mcp/tools/service-charges'
import type { McpScope } from '../../../src/mcp/scope'
import { ConflictError } from '@/errors/AppError'

const mockPermiso = jest.fn()
const mockPlan = jest.fn()
const mockLista = jest.fn()
const mockAlta = jest.fn()
const mockCambio = jest.fn()
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: jest.fn(), requirePermission: (...a: unknown[]) => mockPermiso(...(a as [])) }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: jest.fn(async () => ({ source: 'customer-mcp' })) }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlan(...(a as [])) }))
jest.mock('@/services/dashboard/serviceCharge.dashboard.service', () => ({
  exigirQueCabe: jest.fn(),
  exigirCambioPosible: jest.fn(),
  listServiceChargeCatalog: (...a: unknown[]) => mockLista(...(a as [])),
  createServiceCharge: (...a: unknown[]) => mockAlta(...(a as [])),
  updateServiceCharge: (...a: unknown[]) => mockCambio(...(a as [])),
}))

const VISTO = new Date('2026-12-23T18:00:00.000Z')
const actual = { id: 'c1', name: 'Descorche', type: 'FIXED_AMOUNT', value: 250, autoApplyMinCovers: null, active: false, updatedAt: VISTO }
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'org1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const llamar = async (a: Record<string, unknown>) =>
  JSON.parse((await handlers.get('save_service_charge')!({ venueId: 'v1', ...a }, {})).content[0].text)

beforeAll(() => {
  registerServiceChargeTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlan.mockResolvedValue(null)
  mockLista.mockResolvedValue([actual])
  mockAlta.mockResolvedValue({ ...actual, id: 'nuevo' })
  mockCambio.mockResolvedValue({ ...actual, value: 300 })
})

it('sin confirmar no escribe: enseña lo nuevo y avisa que el cliente debe aceptarlo', async () => {
  const r = await llamar({ name: 'Grupos', type: 'PERCENTAGE', value: 10, autoApplyMinCovers: 8 })
  expect(r).toMatchObject({ requiresConfirmation: true, nuevo: { name: 'Grupos', value: 10, autoApplyMinCovers: 8 } })
  expect(r.message).toMatch(/antes de servir/)
  expect(mockAlta).not.toHaveBeenCalled()
})

it('confirmado lo da de alta', async () => {
  expect(await llamar({ name: 'Grupos', type: 'PERCENTAGE', value: 10, confirm: true })).toMatchObject({ ok: true })
  expect(mockAlta).toHaveBeenCalledWith('v1', { name: 'Grupos', type: 'PERCENTAGE', value: 10 }, 's1', { source: 'customer-mcp' })
})

it('editar enseña actual → nuevo (también uno apagado) y guarda contra lo que se vio', async () => {
  const previa = await llamar({ serviceChargeId: 'c1', value: 300, active: true })
  expect(previa).toMatchObject({ requiresConfirmation: true, actual: { value: 250, active: false }, nuevo: { value: 300, active: true } })
  expect(mockCambio).not.toHaveBeenCalled()
  await llamar({ serviceChargeId: 'c1', value: 300, active: true, confirm: true, expectedUpdatedAt: previa.expectedUpdatedAt })
  expect(mockCambio).toHaveBeenCalledWith('v1', 'c1', VISTO, { value: 300, active: true }, 's1', { source: 'customer-mcp' })
})

it('editar confirmado sin haber visto la vista previa no escribe', async () => {
  expect(await llamar({ serviceChargeId: 'c1', value: 300, confirm: true })).toMatchObject({ ok: false })
  expect(mockCambio).not.toHaveBeenCalled()
})

it('un choque se contesta en llano; uno de otro local no existe; sin el plan no pasa', async () => {
  mockAlta.mockRejectedValueOnce(new ConflictError('Ya tienes un cobro por servicio encendido que se llama «X».'))
  expect(await llamar({ name: 'X', type: 'PERCENTAGE', value: 10, confirm: true })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/Ya tienes/),
  })
  expect(await llamar({ serviceChargeId: 'ajeno', value: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/No encontré/) })
  mockPlan.mockResolvedValueOnce('Requiere Pro')
  expect(await llamar({ name: 'X', type: 'PERCENTAGE', value: 10, confirm: true })).toMatchObject({ planRequired: true })
  expect(mockPermiso).toHaveBeenCalledWith('service-charges:manage', 'v1')
})
