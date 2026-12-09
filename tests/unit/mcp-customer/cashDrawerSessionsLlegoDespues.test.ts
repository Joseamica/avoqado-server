/**
 * hz:de3ca3e4:D1 (Codex v12 r1 #7): `list_cash_drawer_sessions` pide la página siguiente de «Llegó después» de UNA sesión, con el mismo
 * cursor opaco que el DASHBOARD (`sesionId` + `llegoDespuesCursor`). Sin cursor, igual que antes.
 */
import { registerShiftTools } from '../../../src/mcp/tools/shifts'
import type { McpScope } from '../../../src/mcp/scope'

const mockGetDrawerSessions = jest.fn()
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: jest.fn(),
    tienePermiso: () => true,
  }),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))
const mockListar = jest.fn()
jest.mock('@/services/shared/efectivoSinCorte', () => ({ listarEfectivoSinCorte: (...a: unknown[]) => mockListar(...a) }))
jest.mock('@/services/dashboard/cashDrawer.dashboard.service', () => ({
  getDrawerStatus: jest.fn(),
  getDrawerSessions: (...a: unknown[]) => mockGetDrawerSessions(...a),
}))

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>
const handlers = new Map<string, Handler>()
beforeAll(() =>
  registerShiftTools(
    { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as Handler) } as never,
    { staffId: 's', activeOrg: 'o', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope,
  ),
)

it('pasa sesionId y llegoDespuesCursor al servicio; sin ellos, la llamada de siempre', async () => {
  mockGetDrawerSessions.mockResolvedValue({ sessions: [], pagination: {} })
  const h = handlers.get('list_cash_drawer_sessions')!
  await h({ venueId: 'v1', sessionId: 'ses-1', llegoDespuesCursor: 'abc' }, {})
  expect(mockGetDrawerSessions).toHaveBeenLastCalledWith(
    'v1',
    { page: 1, pageSize: 20, sesionId: 'ses-1', llegoDespuesCursor: 'abc' },
    true,
  )
  await h({ venueId: 'v1' }, {})
  expect(mockGetDrawerSessions).toHaveBeenLastCalledWith('v1', { page: 1, pageSize: 20 }, true)
})

// v12.3 B12 + #10: «Efectivo sin corte» en el MCP dice, por renglón, su llave y si es por cuenta de un tercero; y el día aplicado (`fecha`).
it('list_cash_without_drawer: cada renglón trae llave y porCuentaDeTercero, y la respuesta el día aplicado', async () => {
  mockListar.mockResolvedValue({
    fecha: '2026-12-08',
    desde: 'a',
    hasta: 'b',
    totalCents: 12000,
    cuenta: 2,
    renglones: [
      { paymentId: 'p1', tipo: 'VENTA', montoCents: 10000, llave: 'srv-cash-sale:p1', aparato: null, cobradoPor: null },
      {
        paymentId: 'p1',
        tipo: 'VENTA',
        montoCents: 2000,
        llave: 'srv-third-party:p1',
        porCuentaDeTercero: true,
        aparato: null,
        cobradoPor: null,
      },
    ],
    siguiente: null,
  })
  const r = JSON.parse((await handlers.get('list_cash_without_drawer')!({ venueId: 'v1' }, {})).content[0].text)
  expect(r).toMatchObject({ date: '2026-12-08', fecha: '2026-12-08', total: 120, count: 2 })
  expect(r.rows.map((f: any) => [f.llave, f.porCuentaDeTercero])).toEqual([
    ['srv-cash-sale:p1', false],
    ['srv-third-party:p1', true],
  ])
})
