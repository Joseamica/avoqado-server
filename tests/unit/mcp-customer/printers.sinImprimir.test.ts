/** hz:ffa5d034:D3 — `list_unprinted_kitchen_tickets`: sólo la sucursal y el permiso de quien pregunta, y vacía nunca dice «todo bien». */
import { registerPrinterTools } from '../../../src/mcp/tools/printers'
import type { McpScope } from '../../../src/mcp/scope'

const guard = { venueFilter: jest.fn(), requirePermission: jest.fn() }
const mockAlertas = jest.fn()
jest.mock('@/mcp/guard', () => ({ createGuard: () => guard }))
jest.mock('@/services/printing/kitchenPending.service', () => ({ getKitchenPendingAlerts: (...a: unknown[]) => mockAlertas(...a) }))
jest.mock('@/services/dashboard/printStation.dashboard.service', () => ({}))

type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>
const preguntar = async () => {
  const handlers = new Map<string, Handler>()
  registerPrinterTools(
    { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never,
    {
      staffId: 's1',
    } as unknown as McpScope,
  )
  return JSON.parse((await handlers.get('list_unprinted_kitchen_tickets')!({ venueId: 'v1' }, {})).content[0].text)
}

describe('list_unprinted_kitchen_tickets', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockAlertas.mockResolvedValue({ alerts: [] })
  })

  it('fuera de la sucursal o sin permiso no lee nada', async () => {
    guard.venueFilter.mockImplementationOnce(() => {
      throw new Error('fuera')
    })
    await expect(preguntar()).rejects.toThrow('fuera')
    guard.requirePermission.mockImplementationOnce(() => {
      throw new Error('sin permiso')
    })
    await expect(preguntar()).rejects.toThrow('sin permiso')
    expect(guard.requirePermission).toHaveBeenCalledWith('printers:read', 'v1')
    expect(mockAlertas).not.toHaveBeenCalled()
  })

  it('vacía no confirma que todo imprima; con avisos los devuelve sin la llave interna', async () => {
    expect((await preguntar()).nota).toMatch(/no confirma/)
    mockAlertas.mockResolvedValue({ alerts: [{ key: 'cocina', station: 'Cocina', total: 2 }] })
    expect((await preguntar()).avisos).toEqual([{ station: 'Cocina', total: 2 }])
  })
})
