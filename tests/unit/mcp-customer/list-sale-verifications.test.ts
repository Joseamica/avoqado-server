import { registerSaleVerificationTools } from '../../../src/mcp/tools/saleVerifications'
import type { McpScope } from '../../../src/mcp/scope'

const mockList = jest.fn()
jest.mock('@/services/dashboard/sale-verification.org.dashboard.service', () => ({
  __esModule: true,
  listOrgSaleVerifications: (...a: unknown[]) => mockList(...(a as [])),
  getOrgSalesSummary: jest.fn(),
  getSalesByMonth: jest.fn(),
  getSalesByCity: jest.fn(),
  getSalesByStore: jest.fn(),
  getSalesBySupervisor: jest.fn(),
  getSalesByPromoter: jest.fn(),
  getSalesByPromoterDaily: jest.fn(),
  getSalesBySaleTypeWeekly: jest.fn(),
  getSalesBySimTypeWeekly: jest.fn(),
  getSalesByPromoterWeekly: jest.fn(),
  getOrgStructure: jest.fn(),
  parseRange: jest.requireActual('@/services/dashboard/sale-verification.org.dashboard.service').parseRange,
}))
jest.mock('@/services/access/access.service', () => ({ hasPermission: () => true }))
jest.mock('@/services/playtelecom/linkingNumber.flag', () => ({ isLinkingNumberEnabledForOrg: jest.fn() }))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map([['v1', { organizationId: 'o1' }]]),
} as unknown as McpScope
const call = (n: string, a: Record<string, unknown>) => handlers.get(n)!(a, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() =>
  registerSaleVerificationTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descriptions.set(a[0] as string, a[1] as string)
      },
    } as never,
    scope,
  ),
)
beforeEach(() => jest.clearAllMocks())

it('passes filters and returns the rows', async () => {
  mockList.mockResolvedValue({ rows: [{ id: 'sv1', status: 'FAILED' }], totalCount: 1, pageNumber: 1, pageSize: 20 })
  const out = parse(await call('list_sale_verifications', { status: 'FAILED', pageSize: 20, pageNumber: 1 }))
  expect(out.totalCount).toBe(1)
  expect(mockList).toHaveBeenCalledWith('o1', expect.objectContaining({ status: 'FAILED', pageSize: 20, pageNumber: 1 }))
})

describe('número de vinculación', () => {
  it('la descripción dice que trae los números y sus alertas, y que search encuentra un número de 9 o 10 dígitos', () => {
    const desc = descriptions.get('list_sale_verifications')!
    expect(desc).toMatch(/número de vinculación/i)
    expect(desc).toMatch(/portado/i)
    expect(desc).toMatch(/numberAlerts/)
    expect(desc).toMatch(/9 (o|or) 10/)
  })

  it('un número en search llega al servicio tal cual y la fila regresa con sus números y alertas', async () => {
    const row = {
      id: 'sv1',
      linkingNumber: '5512345678',
      portedNumber: null,
      linkingNumberSource: 'TPV',
      numberAlerts: [{ code: 'LINKING_DUPLICATE', saleVerificationId: 'sv2' }],
    }
    mockList.mockResolvedValue({ data: [row], pagination: { pageSize: 20, pageNumber: 1, totalCount: 1, totalPages: 1 } })
    const out = parse(await call('list_sale_verifications', { search: '55 1234-5678' }))
    expect(mockList).toHaveBeenCalledWith('o1', expect.objectContaining({ search: '55 1234-5678' }))
    expect(out.data[0]).toEqual(row)
  })
})

// Un negocio carga sus ventas en Excel con Claude: 100 ventas completas (fotos, URLs, ids) no le caben en una respuesta.
describe('por fechas y en versión corta', () => {
  const venta = {
    id: 'sv1',
    paymentId: 'p1',
    hasVerification: true,
    status: 'COMPLETED',
    photos: ['https://storage.example/una-foto-muy-larga.jpg'],
    serialNumbers: ['8952140000000000001F', '8952140000000000002F'],
    // 23:30 del 19-dic en México: en UTC ya es día 20.
    createdAt: new Date('2026-12-20T05:30:00.000Z'),
    venue: { id: 'v1', name: 'Tienda Centro', city: 'Querétaro', slug: 'centro' },
    staff: { id: 's9', firstName: 'Ana', lastName: 'Ruiz', email: 'ana@example.com', photoUrl: null },
    payment: { id: 'p1', amount: 100, method: 'CASH', paymentForm: 'CASH', status: 'COMPLETED', createdAt: new Date() },
    category: { id: 'c1', name: 'SIM de Evento' },
    saleType: 'LINEA_NUEVA',
    linkingNumber: '5512345678',
    portedNumber: null,
  }
  const pagina = (data: unknown[]) => ({ data, pagination: { pageSize: 100, pageNumber: 1, totalCount: data.length, totalPages: 1 } })

  it('las fechas llegan al servicio como días completos de México, los dos incluidos', async () => {
    mockList.mockResolvedValue(pagina([]))
    await call('list_sale_verifications', { fromDate: '2026-12-19', toDate: '2026-12-30' })
    expect(mockList).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({ fromDate: new Date('2026-12-19T06:00:00.000Z'), toDate: new Date('2026-12-31T05:59:59.999Z') }),
    )
  })

  it.each([
    ['una fecha que no existe', { fromDate: '2026-13-40' }],
    ['un día que no existe en ese mes', { fromDate: '2026-02-31' }],
    ['fechas al revés', { fromDate: '2026-12-30', toDate: '2026-12-19' }],
  ])('%s se rechaza: nunca contesta con otras ventas', async (_caso, fechas) => {
    const out = parse(await call('list_sale_verifications', fechas))
    expect(out.ok).toBe(false)
    expect(mockList).not.toHaveBeenCalled()
  })

  it('compact: los encabezados una vez y un renglón por venta, con las columnas del Excel y sin fotos', async () => {
    mockList.mockResolvedValue(pagina([venta]))
    const res = await call('list_sale_verifications', { compact: true })
    const out = parse(res)
    expect(out.pagination.totalCount).toBe(1)
    expect(Object.fromEntries(out.columns.map((c: string, i: number) => [c, out.rows[0][i]]))).toEqual({
      'ID Venta': 'sv1',
      'ID SIM': '8952140000000000001F',
      'SIMs Adicionales': '8952140000000000002F',
      'Número de vinculación': '5512345678',
      'Número portado': '',
      'Tipo SIM': 'SIM de Evento',
      Fecha: '2026-12-19',
      Hora: '23:30:00',
      Promotor: 'Ana Ruiz',
      Ciudad: 'Querétaro',
      Tienda: 'Tienda Centro',
      'Tipo de Venta': 'Línea nueva',
      'Forma de Pago': 'Efectivo',
      'Monto MXN': 100,
      Status: 'Aprobada',
      'Fecha original': '2026-12-19 23:30:00',
    })
    expect(res.content[0].text).not.toMatch(/https?:|\n/)
  })

  it('compact: una venta regresada y vuelta a subir trae su fecha nueva y, aparte, la original', async () => {
    mockList.mockResolvedValue(
      pagina([{ ...venta, createdAt: new Date('2026-12-22T15:00:00.000Z'), originalCreatedAt: new Date('2026-12-20T05:30:00.000Z') }]),
    )
    const { columns, rows } = parse(await call('list_sale_verifications', { compact: true }))
    const celda = (c: string) => rows[0][columns.indexOf(c)]
    expect([celda('Fecha'), celda('Hora'), celda('Fecha original')]).toEqual(['2026-12-22', '09:00:00', '2026-12-19 23:30:00'])
  })

  it('compact: 100 ventas caben en menos de 30 mil caracteres', async () => {
    mockList.mockResolvedValue(pagina(Array.from({ length: 100 }, (_, i) => ({ ...venta, id: `cmybrl1n60000jkgtetr48${100 + i}` }))))
    expect((await call('list_sale_verifications', { compact: true, pageSize: 100 })).content[0].text.length).toBeLessThan(30_000)
  })

  it('compact: un cobro sin su verificación no se hace pasar por una venta en revisión, y $0 es «Gratis»', async () => {
    const huerfano = { ...venta, hasVerification: false, status: 'PENDING', staff: null, serialNumbers: [], category: null }
    mockList.mockResolvedValue(pagina([huerfano, { ...venta, payment: { ...venta.payment, amount: 0 } }]))
    const { columns, rows } = parse(await call('list_sale_verifications', { compact: true }))
    expect(rows[0][columns.indexOf('Status')]).toBe('Sin verificación')
    expect(rows[1][columns.indexOf('Forma de Pago')]).toBe('Gratis')
  })

  it('sin compact contesta la fila completa, como siempre', async () => {
    mockList.mockResolvedValue(pagina([venta]))
    expect(parse(await call('list_sale_verifications', {})).data[0].photos).toHaveLength(1)
  })
})
