/**
 * `apply_service_charge` (MCP) usa la misma regla del dinero que el alta, ANTES de la vista previa (hz:518a5782:D11): no pide confirmar
 * un cargo que se va a rechazar, ni manda a devolver un pago que no existe.
 */
import { Prisma } from '@prisma/client'
import { registerServiceChargeTools } from '../../../src/mcp/tools/service-charges'
import type { McpScope } from '../../../src/mcp/scope'

const mockOrder = jest.fn()
const mockCobros = jest.fn()

jest.mock('@/mcp/guard', () => ({ createGuard: () => ({ venueFilter: jest.fn(), requirePermission: jest.fn() }) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: { findFirst: (...a: unknown[]) => mockOrder(...(a as [])) },
    payment: { groupBy: (...a: unknown[]) => mockCobros(...(a as [])) },
    orderServiceCharge: { findFirst: jest.fn().mockResolvedValue(null) },
    serviceCharge: { findFirst: jest.fn().mockResolvedValue({ id: 'c1', name: 'Descorche', type: 'FIXED_AMOUNT', value: 20 }) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'org1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope

beforeAll(() => {
  registerServiceChargeTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})

async function vistaPrevia(paymentStatus: string, paidAmount: number, cobrado: number) {
  const dec = (n: number) => new Prisma.Decimal(n)
  mockOrder.mockResolvedValueOnce({
    id: 'o1',
    subtotal: dec(100),
    discountAmount: dec(0),
    total: dec(100),
    paymentStatus,
    paidAmount: dec(paidAmount),
  })
  mockCobros.mockResolvedValueOnce(
    cobrado ? [{ type: 'REGULAR', _sum: { amount: dec(cobrado), tipAmount: dec(0), reopenedAmount: null, reopenedTipAmount: null } }] : [],
  )
  const r = await handlers.get('apply_service_charge')!({ venueId: 'v1', orderId: 'o1', serviceChargeId: 'c1' }, {})
  return JSON.parse(r.content[0].text)
}

describe('apply_service_charge con dinero en la cuenta', () => {
  it('con un cobro registrado y la cabecera en PENDING, no pide confirmar: dice que primero se devuelva', async () => {
    const r = await vistaPrevia('PENDING', 0, 30)
    expect(r.requiresConfirmation).toBeUndefined()
    expect(r.error).toBe('Esta cuenta ya tiene un pago: para poner o quitar cargos por servicio, primero devuelve el pago.')
  })

  it('con el pago anotado sólo en el resumen, no manda a devolver un cobro que no existe', async () => {
    const r = await vistaPrevia('PARTIAL', 70, 0)
    expect(r.error).toBe('No se puede modificar una orden ya pagada')
  })

  it('con el abono devuelto y reabierto (PARTIAL con $0), vuelve a ofrecer el cargo como el POS', async () => {
    const r = await vistaPrevia('PARTIAL', 0, 0)
    expect(r.requiresConfirmation).toBe(true)
  })
})
