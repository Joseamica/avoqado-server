/** `month_sales_for_accountant` (hz:eebc2dd4:D1): junta las páginas del mes y contesta en pesos. */
import { registerCfdiTools } from '../../../src/mcp/tools/cfdi'
import type { McpScope } from '../../../src/mcp/scope'

const mockPagina = jest.fn()
const mockEmisores = jest.fn()
const mockEntitled = jest.fn()
const mockRequirePermission = jest.fn()
jest.mock('@/services/fiscal/archivoDelContador.service', () => ({
  resumirPorForma: jest.requireActual('@/services/fiscal/archivoDelContador.service').resumirPorForma,
  paginaDelContador: (p: unknown) => mockPagina(p),
}))
jest.mock('@/services/access/access.service', () => ({ hasPermission: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({ venuesWithFeatureAccess: () => mockEntitled() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: jest.fn(), requirePermission: (...a: unknown[]) => mockRequirePermission(...a) }),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { fiscalEmisor: { findMany: (a: unknown) => mockEmisores(a) } } }))

let handler: (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>
const llamar = async (a: Record<string, unknown> = {}) =>
  JSON.parse((await handler({ venueId: 'v1', month: '2026-12', ...a }, {})).content[0].text)
const v = (x: object) => ({
  orderId: 'o',
  folio: 'ORD-0001234',
  forma: '01',
  formas: [],
  cobradoCents: 11600,
  devueltoCents: 0,
  iva: [],
  ...x,
})
const pagina = (x: object) => ({
  rfc: 'AAA010101AAA',
  variosRfc: false,
  corte: 'C',
  hasta: '2027-01-01T06:00:00.000Z',
  total: null,
  porAdelantado: null,
  siguiente: null,
  ...x,
})

beforeAll(() => {
  registerCfdiTools(
    { tool: (...a: unknown[]) => a[0] === 'month_sales_for_accountant' && (handler = a[a.length - 1] as never) } as never,
    {} as McpScope,
  )
})
beforeEach(() => {
  jest.resetAllMocks()
  mockEntitled.mockResolvedValue(new Set(['v1']))
  mockEmisores.mockResolvedValue([{ id: 'e1', rfc: 'AAA010101AAA', legalName: 'X' }])
})

it('suma todas las páginas con el mismo corte, en pesos', async () => {
  mockPagina
    .mockResolvedValueOnce(
      pagina({
        total: 3,
        siguiente: 'o2',
        porAdelantado: { paquetesCents: 50000, depositosCents: 0 },
        ventas: [
          v({ estado: 'FALTA', iva: [{ tasa: 'IVA_16', baseCents: 10000, ivaCents: 1600, totalCents: 11600 }] }),
          v({ estado: 'FACTURADA' }),
        ],
      }),
    )
    .mockResolvedValueOnce(pagina({ ventas: [v({ estado: 'REVISAR', motivo: 'Por esto.' })] }))
  const r = await llamar()
  expect(mockPagina.mock.calls[1][0]).toMatchObject({ corte: 'C', cursor: 'o2', mes: '2026-12', emisorId: 'e1' })
  expect(r.porFormaDePago).toEqual([
    {
      formaSat: '01',
      ventas: 3,
      ventasSinFactura: 1,
      cobradoMxn: 348,
      facturadoMxn: 116,
      faltaFacturarMxn: 116,
      porRevisarMxn: 116,
      iva: { IVA_16: { baseMxn: 100, ivaMxn: 16, totalMxn: 116 } },
    },
  ])
  expect(r.porRevisar).toEqual({
    total: 1,
    primeras: [{ orderNumber: 'ORD-0001234', ticket: '001234', cobradoMxn: 116, motivo: 'Por esto.' }],
  })
  expect(r.cobradoPorAdelantadoMxn).toEqual({ paquetes: 500, depositos: 0 })
  expect(mockRequirePermission).toHaveBeenCalledWith('cfdi:view', 'v1')
})

it('un mes enorme no se suma a medias: manda al Excel', async () => {
  mockPagina.mockResolvedValue(pagina({ total: 3001, siguiente: 'o1', ventas: [] }))
  expect(await llamar()).toMatchObject({ ok: false, demasiadasVentas: 3001 })
  expect(mockPagina).toHaveBeenCalledTimes(1)
})

it('con varios RFC pregunta cuál, y sin la función no contesta', async () => {
  mockEmisores.mockResolvedValue([{ id: 'e1' }, { id: 'e2' }])
  expect(await llamar()).toMatchObject({ needsInput: true, field: 'emisorId' })
  mockEntitled.mockResolvedValue(new Set())
  expect(await llamar()).toMatchObject({ planRequired: true })
  expect(mockPagina).not.toHaveBeenCalled()
})
