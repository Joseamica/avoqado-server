/** hz:e255fb63:D1, fase 6: `sales_today` contesta con cualquiera de los tres permisos, y nunca acepta una fecha. */
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import type { McpScope } from '../../../src/mcp/scope'
import { registerSalesTodayTools } from '../../../src/mcp/tools/salesToday'

const mockVentasDeHoy = jest.fn()
jest.mock('@/services/dashboard/ventasDeHoy.service', () => ({
  ...jest.requireActual('@/services/dashboard/ventasDeHoy.service'),
  ventasDeHoy: (...a: unknown[]) => mockVentasDeHoy(...a),
}))
const mockTiene = jest.fn()
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: jest.fn(),
    tienePermiso: (p: string) => mockTiene(p),
    requirePermission: (p: string) => {
      if (!mockTiene(p)) throw new Error(`Missing permission ${p}`)
    },
  }),
}))

let schema: Record<string, unknown>
let handler: (a: { venueId: string }) => Promise<{ content: Array<{ text: string }> }>
beforeAll(() => {
  registerSalesTodayTools(
    { tool: (...a: unknown[]) => ([, , schema, handler] = a as [unknown, unknown, typeof schema, typeof handler]) } as never,
    {} as McpScope,
  )
})
beforeEach(() => mockVentasDeHoy.mockReset().mockResolvedValue({ cobrado: 900 }))

it.each(['sales:view-today', 'analytics:read', 'reports:read'])('con sólo %s contesta lo de hoy', async permiso => {
  mockTiene.mockImplementation(p => p === permiso)
  expect(JSON.parse((await handler({ venueId: 'v1' })).content[0].text)).toEqual({ venueId: 'v1', cobrado: 900 })
  expect(mockVentasDeHoy).toHaveBeenCalledWith('v1')
})

it('sin ninguno niega y no lee nada', async () => {
  mockTiene.mockReturnValue(false)
  await expect(handler({ venueId: 'v1' })).rejects.toThrow('sales:view-today')
  expect(mockVentasDeHoy).not.toHaveBeenCalled()
})

it('sólo pide la sucursal, y es de lectura', () => {
  expect(Object.keys(schema)).toEqual(['venueId'])
  expect(TOOL_EFFECTS.sales_today).toBe('read')
})
