/** `list_invoices` (hz:eebc2dd4:D1): las facturas de UNA sucursal con el ticket de cada una, sobre la misma lista del dashboard. */
import { registerCfdiTools } from '../../../src/mcp/tools/cfdi'
import type { McpScope } from '../../../src/mcp/scope'

const mockList = jest.fn()
const mockVenues = jest.fn()
const mockEntitled = jest.fn()
const mockHasPermission = jest.fn()
const mockRequirePermission = jest.fn()
jest.mock('@/services/fiscal/cfdi.service', () => ({ listCfdisForVenue: (p: unknown) => mockList(p) }))
jest.mock('@/services/fiscal/cfdiEmail.service', () => ({ sendCfdiByEmail: jest.fn() }))
jest.mock('@/services/fiscal/cfdiCreditNote.service', () => ({ emitRefundCreditNote: jest.fn(), getRefundCreditNoteStatus: jest.fn() }))
jest.mock('@/services/fiscal/confirmarContratoDePrecio.service', () => ({
  vistaPreviaContrato: jest.fn(),
  confirmarContratoIvaIncluido: jest.fn(),
}))
jest.mock('@/services/access/access.service', () => ({ hasPermission: (a: unknown, p: string) => mockHasPermission(a, p) }))
jest.mock('@/services/access/basePlan.service', () => ({ venuesWithFeatureAccess: () => mockEntitled() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: jest.fn(), requirePermission: (...a: unknown[]) => mockRequirePermission(...a) }),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { venue: { findMany: (a: unknown) => mockVenues(a) } } }))

let handler: (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1', 'v2'],
  perVenueAccess: new Map([
    ['v1', { v: 'v1' }],
    ['v2', { v: 'v2' }],
  ]),
} as unknown as McpScope
const llamar = async (a: Record<string, unknown> = {}) => JSON.parse((await handler({ page: 1, pageSize: 25, ...a }, {})).content[0].text)

beforeAll(() => {
  registerCfdiTools({ tool: (...a: unknown[]) => a[0] === 'list_invoices' && (handler = a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.resetAllMocks()
  mockEntitled.mockResolvedValue(new Set(['v1', 'v2']))
  mockHasPermission.mockReturnValue(true)
  mockVenues.mockImplementation(async ({ where }: any) => where.id.in.map((id: string) => ({ id, name: id, timezone: 'America/Tijuana' })))
  mockList.mockResolvedValue({
    total: 26,
    cfdis: [
      {
        type: 'INGRESO',
        isGlobal: false,
        status: 'STAMPED',
        estadoCancelacion: null,
        orderNumber: 'ORD-0000000001234',
        saleDate: new Date('2026-12-31T05:30:00.000Z'),
        stampedAt: new Date('2027-01-02T18:00:00.000Z'),
        serie: 'F',
        folio: '12',
        uuid: 'U',
        receptorNombre: 'X',
        receptorRfc: 'XAXX010101000',
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
      },
    ],
  })
})

it('cada factura dice su ticket, la fecha de la venta en la hora del negocio y pesos', async () => {
  const r = await llamar({ venueId: 'v1', search: '001234', from: '2026-12-01' })
  expect(mockRequirePermission).toHaveBeenCalledWith('cfdi:view', 'v1')
  expect(mockList).toHaveBeenCalledWith(
    expect.objectContaining({
      venueId: 'v1',
      search: '001234',
      from: '2026-12-01',
      page: 1,
      pageSize: 25,
      venueTimezone: 'America/Tijuana',
    }),
  )
  expect(r).toMatchObject({ total: 26, hasMore: true })
  expect(r.invoices[0]).toMatchObject({
    ticket: '001234',
    orderNumber: 'ORD-0000000001234',
    saleDate: '2026-12-30 21:30',
    stampedAt: '2027-01-02 10:00',
    type: 'factura',
    folio: 'F-12',
    totalMxn: 116,
  })
})

it('con varias sucursales pregunta cuál; si sólo en una puede ver facturas, usa ésa', async () => {
  expect(await llamar()).toMatchObject({ needsInput: true, field: 'venueId' })
  expect(mockList).not.toHaveBeenCalled()
  mockHasPermission.mockImplementation((a: any) => a.v === 'v2')
  await llamar()
  expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v2' }))
})

it('sin facturación activa no lee nada', async () => {
  mockEntitled.mockResolvedValue(new Set(['v2']))
  expect(await llamar({ venueId: 'v1' })).toMatchObject({ ok: false, planRequired: true })
  expect(mockList).not.toHaveBeenCalled()
})
