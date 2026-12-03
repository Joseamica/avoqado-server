/**
 * MCP: `set_table_time_colors` (escribe por el servicio, nunca Prisma directo) y `tableTimeColors` en `floor_plan`.
 *   npx jest --selectProjects unit --testPathPattern "set-table-time-colors" --ci
 */
import { z } from 'zod'
import { registerTableTools } from '../../../src/mcp/tools/tables'
import type { McpScope } from '../../../src/mcp/scope'

const mockFindUnique = jest.fn()
const mockCreate = jest.fn()
const mockUpdateMany = jest.fn()
const mockLogAction = jest.fn()
const mockGetFloorPlan = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (perm: string, v: string) => {
      if (v === 'no-perm') throw new Error(`Forbidden: missing ${perm}`)
    },
  }),
}))
jest.mock('@/mcp/requireWriteScopeAlways', () => ({ requireWriteScopeAlways: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => mockLogAction(...(a as [])) }))
jest.mock('@/services/dashboard/floorPlan/floorPlan.read', () => ({ getFloorPlan: (...a: unknown[]) => mockGetFloorPlan(...(a as [])) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    table: { findMany: jest.fn(), findFirst: jest.fn() },
    area: { findMany: jest.fn() },
    venueSettings: {
      findUnique: (...a: unknown[]) => mockFindUnique(...(a as [])),
      create: (...a: unknown[]) => mockCreate(...(a as [])),
      updateMany: (...a: unknown[]) => mockUpdateMany(...(a as [])),
    },
    $transaction: jest.fn(),
  },
}))

type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>
const handlers = new Map<string, Handler>()
const shapes = new Map<string, z.ZodRawShape>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerTableTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        if (a.length >= 4) shapes.set(a[0] as string, a[a.length - 2] as z.ZodRawShape)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockLogAction.mockResolvedValue(undefined)
})

const args = (over: Record<string, unknown> = {}) => ({
  venueId: 'v1',
  enabled: false,
  orangeMinutes: 45,
  redMinutes: 90,
  revision: 1,
  ...over,
})

describe('set_table_time_colors', () => {
  it('existe y exige los cuatro valores (sin revision lo rechaza el esquema)', () => {
    const shape = shapes.get('set_table_time_colors')!
    expect(shape).toBeDefined()
    const schema = z.object(shape)
    expect(schema.safeParse(args()).success).toBe(true)
    const { revision: _omit, ...sinRevision } = args()
    void _omit
    expect(schema.safeParse(sinRevision).success).toBe(false)
    for (const k of ['enabled', 'orangeMinutes', 'redMinutes']) {
      const { [k]: _x, ...resto } = args() as Record<string, unknown>
      void _x
      expect(schema.safeParse(resto).success).toBe(false)
    }
  })

  it('rojo menor que naranja ⇒ «debe ser mayor» y no toca la base', async () => {
    const out = parse(await call('set_table_time_colors', args({ enabled: true, orangeMinutes: 30, redMinutes: 20 })))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/debe ser mayor/)
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('guarda con el servicio: CAS por la revisión recibida, registra al autor MCP', async () => {
    mockFindUnique.mockResolvedValue({ id: 'row' })
    mockUpdateMany.mockResolvedValue({ count: 1 })
    const out = parse(await call('set_table_time_colors', args()))
    expect(out).toMatchObject({ ok: true, tableTimeColors: { enabled: false, orangeMinutes: 45, redMinutes: 90, revision: 2 } })
    expect(mockUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'v1', tableTimeColorsRevision: 1 } }))
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 's1',
        action: 'TABLE_TIME_COLORS_UPDATED',
        venueId: 'v1',
        data: expect.objectContaining({ source: 'customer-mcp' }),
      }),
    )
  })

  it('floor_plan dio revisión 1, el panel guardó (2) y la tool llega con 1 ⇒ conflicto y nada cambia', async () => {
    mockFindUnique.mockResolvedValue({ id: 'row' })
    mockUpdateMany.mockResolvedValue({ count: 0 })
    const out = parse(await call('set_table_time_colors', args({ revision: 1 })))
    expect(out).toMatchObject({ ok: false, error: 'Alguien más cambió los colores; vuelve a leer el plano' })
    expect(mockLogAction).not.toHaveBeenCalled()
  })

  it('sin tables:configure ⇒ rechazada y no escribe', async () => {
    await expect(call('set_table_time_colors', args({ venueId: 'no-perm' }))).rejects.toThrow('tables:configure')
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it('un venue fuera de alcance ⇒ rechazada', async () => {
    await expect(call('set_table_time_colors', args({ venueId: 'foreign' }))).rejects.toThrow('out of scope')
  })
})

describe('floor_plan agrega tableTimeColors', () => {
  beforeEach(() => mockGetFloorPlan.mockResolvedValue({ areas: [], tables: [], elements: [], overLimit: false }))

  it('con fila: los valores guardados y su revisión', async () => {
    mockFindUnique.mockResolvedValue({
      tableTimeColorsEnabled: false,
      tableTimeOrangeMinutes: 30,
      tableTimeRedMinutes: 60,
      tableTimeColorsRevision: 1,
    })
    const out = parse(await call('floor_plan', { venueId: 'v1' }))
    expect(out.tableTimeColors).toEqual({ enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 1 })
  })

  it('sin fila: los de fábrica con revisión 0', async () => {
    mockFindUnique.mockResolvedValue(null)
    const out = parse(await call('floor_plan', { venueId: 'v1' }))
    expect(out.tableTimeColors).toEqual({ enabled: true, orangeMinutes: 45, redMinutes: 90, revision: 0 })
  })
})
