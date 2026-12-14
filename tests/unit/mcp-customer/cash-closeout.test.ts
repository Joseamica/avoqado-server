/**
 * cash_closeout MCP tool (2026-06-17): the kardex of the cash drawer — corte de caja.
 * An operator asks "¿cuánto efectivo debería haber? ¿cuál fue el corte de ayer? ¿hubo
 * faltante?" and until now the MCP had list_shifts but no closeout reader.
 *
 * The platform gates cash-closeouts by PERMISSION only (settlements:read) — NO feature/
 * module/tier paywall — so this tool mirrors that: core, permission-gated, no plan gate.
 *
 * Tests: the current-drawer expected cash + the closeout history are mapped faithfully
 * (variance sign, who/when), and the settlements:read permission is enforced.
 */
import { registerShiftTools } from '../../../src/mcp/tools/shifts'
import type { McpScope } from '../../../src/mcp/scope'

const mockExpected = jest.fn()
const mockHistory = jest.fn()
const mockRequirePermission = jest.fn()
const mockPorCaja = jest.fn()
let veEsperado = true

jest.mock('@/services/dashboard/cashCloseout.dashboard.service', () => ({
  getExpectedCashAmount: (...a: unknown[]) => mockExpected(...(a as [])),
  getCloseoutHistory: (...a: unknown[]) => mockHistory(...(a as [])),
}))
jest.mock('@/services/mobile/end-of-day.mobile.service', () => ({ porCajaDeHoy: (...a: unknown[]) => mockPorCaja(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  ScopeError: class ScopeError extends Error {},
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v && v !== 'v1') throw new Error('out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])),
    tienePermiso: () => veEsperado,
  }),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { shift: { findMany: jest.fn() } } }))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerShiftTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  veEsperado = true
  mockPorCaja.mockRejectedValue(new Error('sin corte por caja en esta prueba'))
  mockExpected.mockResolvedValue({
    expectedAmount: 1094.5,
    periodStart: new Date('2026-06-10T06:00:00Z'),
    transactionCount: 12,
    daysSinceLastCloseout: 7,
    hasCloseouts: false,
    needsCloseout: true,
  })
  mockHistory.mockResolvedValue({ data: [], pagination: { page: 1, pageSize: 10, total: 0, totalPages: 0 } })
})

describe('cash_closeout — current drawer', () => {
  it('reports the expected cash and whether a cut is due', async () => {
    const out = parse(await call('cash_closeout', { venueId: 'v1' }))
    expect(out.currentDrawer.expectedCash).toBe(1094.5)
    expect(out.currentDrawer.cashTransactions).toBe(12)
    expect(out.currentDrawer.needsCloseout).toBe(true)
    expect(out.totalCloseouts).toBe(0)
    expect(out.recentCloseouts).toEqual([])
  })
})

describe('cash_closeout — history mapping', () => {
  it('maps a past closeout incl. variance sign and the staff name', async () => {
    mockHistory.mockResolvedValue({
      data: [
        {
          id: 'co1',
          periodStart: new Date('2026-06-01T06:00:00Z'),
          periodEnd: new Date('2026-06-10T06:00:00Z'),
          expectedAmount: 1000,
          actualAmount: 980, // counted less than expected → faltante
          variance: -20,
          variancePercent: -2,
          depositMethod: 'BANK_DEPOSIT',
          notes: 'faltó cambio',
          createdAt: new Date('2026-06-10T07:00:00Z'),
          closedBy: { id: 'st9', firstName: 'Ana', lastName: 'Ruiz' },
        },
      ],
      pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
    })
    const out = parse(await call('cash_closeout', { venueId: 'v1', limit: 5 }))
    expect(mockHistory).toHaveBeenCalledWith('v1', 1, 5)
    expect(out.totalCloseouts).toBe(1)
    const c = out.recentCloseouts[0]
    expect(c.variance).toBe(-20) // negative = faltante
    expect(c.actual).toBe(980)
    expect(c.depositMethod).toBe('BANK_DEPOSIT')
    expect(c.closedBy).toBe('Ana Ruiz')
  })
})

describe('cash_closeout — gates', () => {
  it('requires settlements:read for the venue', async () => {
    await call('cash_closeout', { venueId: 'v1' })
    expect(mockRequirePermission).toHaveBeenCalledWith('settlements:read', 'v1')
  })

  it('throws on an out-of-scope venue (venueFilter) before reading anything', async () => {
    await expect(call('cash_closeout', { venueId: 'other' })).rejects.toThrow()
    expect(mockExpected).not.toHaveBeenCalled()
  })
})

describe('cash_closeout — varias cajas (aditivo, Task 11)', () => {
  it('agrega el corte de hoy por caja y «Sin caja» en PESOS, con el conteo ciego de quien pregunta', async () => {
    mockPorCaja.mockResolvedValue({
      porCaja: [
        {
          cajaId: null,
          nombre: 'Caja principal',
          abierta: true,
          debeHaberCents: 145050,
          contadoCents: null,
          diferenciaCents: null,
          enCursoCents: 145050,
        },
        {
          cajaId: 'cbarra',
          nombre: 'Barra',
          abierta: false,
          debeHaberCents: 50000,
          contadoCents: 49000,
          diferenciaCents: -1000,
          enCursoCents: null,
        },
      ],
      sinCajaCents: 12550,
    })
    const out = parse(await call('cash_closeout', { venueId: 'v1' }))
    expect(mockPorCaja).toHaveBeenCalledWith('v1', true)
    expect(out.porCaja).toEqual([
      { cajaId: null, nombre: 'Caja principal', abierta: true, debeHaber: 1450.5, contado: null, diferencia: null, enCurso: 1450.5 },
      { cajaId: 'cbarra', nombre: 'Barra', abierta: false, debeHaber: 500, contado: 490, diferencia: -10, enCurso: null },
    ])
    expect(out.sinCaja).toBe(125.5)
    // Lo que ya existía no cambia.
    expect(out.currentDrawer.expectedCash).toBe(1094.5)
  })

  it('sin cash-drawer:view-expected pide el corte a ciegas', async () => {
    veEsperado = false
    mockPorCaja.mockResolvedValue({ porCaja: [] })
    const out = parse(await call('cash_closeout', { venueId: 'v1' }))
    expect(mockPorCaja).toHaveBeenCalledWith('v1', false)
    expect(out.porCaja).toEqual([])
    expect(out.sinCaja).toBeUndefined()
  })

  it('si el corte por caja falla, el corte sale como antes (sin los campos nuevos)', async () => {
    const out = parse(await call('cash_closeout', { venueId: 'v1' }))
    expect(out.porCaja).toBeUndefined()
    expect(out.sinCaja).toBeUndefined()
    expect(Object.keys(out).sort()).toEqual(['currentDrawer', 'recentCloseouts', 'totalCloseouts', 'venueId'])
  })
})
