import { registerActivityLogTools } from '../../../src/mcp/tools/activity-log'
import type { McpScope } from '../../../src/mcp/scope'
import { z } from 'zod'

const mockFindMany = jest.fn()
const mockMembresias = jest.fn()

// Guard: requirePermission throws unless the venue is 'v1' (the only one the caller may audit).
// This models BOTH out-of-scope and lacking-activity:read for an explicitly requested venue.
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    requirePermission: (_perm: string, venueId: string) => {
      if (venueId !== 'v1') throw new Error(`Missing permission activity:read for venue ${venueId}`)
    },
  }),
}))
// hasPermission drives the all-venues filtering: only access objects flagged { canRead: true } pass.
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { canRead?: boolean } | undefined) => access?.canRead === true,
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    activityLog: {
      findMany: (...a: unknown[]) => mockFindMany(...(a as [])),
    },
    staffVenue: {
      findMany: (...a: unknown[]) => mockMembresias(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const shapes = new Map<string, z.ZodRawShape>()
// v1 has activity:read; v2 is in scope but LACKS it (canRead:false).
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1', 'v2'],
  perVenueAccess: new Map<string, { canRead: boolean }>([
    ['v1', { canRead: true }],
    ['v2', { canRead: false }],
  ]),
} as unknown as McpScope
const call = (args: Record<string, unknown>) => handlers.get('get_activity_log')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerActivityLogTools(
    {
      tool: (...a: unknown[]) => {
        descriptions.set(a[0] as string, a[1] as string)
        shapes.set(a[0] as string, a[2] as z.ZodRawShape)
        handlers.set(a[0] as string, a[a.length - 1] as never)
      },
    } as never,
    scope,
  )
})
beforeEach(() => jest.clearAllMocks())

describe('get_activity_log', () => {
  it('documents the canonical orphan-payment action and its reconciliation reasons', () => {
    const description = descriptions.get('get_activity_log')

    expect(description).toContain('PAYMENT_WITHOUT_SHIFT')
    expect(description).toContain('NO_SHIFT')
    expect(description).toContain('ORDER_AUTHORITY_UNAVAILABLE')
    expect(description).toContain('SHIFT_NOT_OPEN')
    expect(description).toContain('CLAIM_LOST')
  })

  it('documents the offline table charge whose expected balance did not match (D5 · bloque P)', () => {
    const description = descriptions.get('get_activity_log')

    expect(description).toContain('COBRO_SIN_RED_CON_DIFERENCIA')
    for (const key of ['data.saldoEsperado', 'data.saldoDelServidor', 'data.diferencia', 'data.aparato']) expect(description).toContain(key)
  })

  it('explica el automático que no cuadró, con su nombre del panel (hz:3d4be3d8:D3)', () => {
    const description = descriptions.get('get_activity_log')

    for (const dice of [
      'ORDER_AUTO_DISCOUNT_UNVERIFIED',
      'Descuento automático sin comprobar',
      'data.renglones',
      'FIRMA',
      'CLIENTE_NO_ES_DEL_GRUPO',
    ])
      expect(description).toContain(dice)
    // HORA también es «fuera de su vigencia», no sólo de sus días y horas.
    expect(description).toContain('HORA (outside its dates, days or hours)')
  })

  it('explica lo que cambió de precio al elegir al cliente de una mesa (hz:2eb4740a:D14)', () => {
    const description = descriptions.get('get_activity_log')

    for (const dice of ['ORDER_GROUP_DISCOUNT_MOVED', 'data.puestos', 'data.quitados', 'data.customerId'])
      expect(description).toContain(dice)
  })

  it('returns logs scoped to the requested venue (caller has activity:read)', async () => {
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'log-1',
        action: 'PAYMENT_COMPLETED',
        entity: 'Payment',
        entityId: 'pay-1',
        data: { amount: 500 },
        createdAt: new Date('2026-06-15T18:00:00Z'),
        venueId: 'v1',
        staff: { firstName: 'Ana', lastName: 'Lopez' },
      },
    ])

    const out = parse(await call({ venueId: 'v1', limit: 10 }))

    const whereArg = (mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> }).where
    expect(whereArg).toMatchObject({ venueId: { in: ['v1'] } })
    expect(out.count).toBe(1)
    expect(out.logs[0].action).toBe('PAYMENT_COMPLETED')
    expect(out.logs[0].staff).toEqual({ firstName: 'Ana', lastName: 'Lopez' })
  })

  it('all-venues query returns ONLY venues where the caller has activity:read', async () => {
    mockFindMany.mockResolvedValueOnce([])
    await call({ limit: 5 })
    const whereArg = (mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> }).where
    // v2 is in scope but lacks activity:read → excluded. Only v1 remains.
    expect(whereArg).toEqual({ venueId: { in: ['v1'] } })
  })

  // Permisos 4e-3 (hz:1c2e2347:D7)
  it('get_activity_log trae personas, acotado a las sucursales que puede leer', async () => {
    const GERENTE = `c${'g'.repeat(24)}`
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'log-1',
        action: 'PERMISSION_OVERRIDE_USED',
        entity: 'permission',
        entityId: 'orders:comp',
        data: { authorizedByStaffVenueId: GERENTE },
        createdAt: new Date('2026-12-21T18:00:00Z'),
        venueId: 'v1',
        staff: { firstName: 'Cajera', lastName: 'Prueba' },
      },
    ])
    mockMembresias.mockResolvedValueOnce([{ id: GERENTE, staff: { firstName: 'Gerente', lastName: 'Prueba' } }])

    const out = parse(await call({ limit: 10 }))

    // v2 está en su alcance, pero sin activity:read: tampoco se buscan nombres ahí.
    expect(mockMembresias.mock.calls.map(([q]) => q.where)).toEqual([{ id: { in: [GERENTE] }, venueId: { in: ['v1'] } }])
    expect(out.personas).toEqual({ [GERENTE]: 'Gerente Prueba' })
    expect(out.logs[0].data).toEqual({ authorizedByStaffVenueId: GERENTE })
    // La descripción dice la regla: `personas` y las terminaciones, como palabras sueltas (no dentro de `autorizadoPor`).
    for (const palabra of ['personas', 'Por', 'StaffVenueId', 'overrideAuthorizedBy'])
      expect(descriptions.get('get_activity_log')).toMatch(new RegExp(`\\b${palabra}\\b`))
  })

  it('applies action filter when provided', async () => {
    mockFindMany.mockResolvedValueOnce([])
    await call({ action: 'SIM_CUSTODY_ASSIGNED_TO_PROMOTER', limit: 25 })
    const whereArg = (mockFindMany.mock.calls[0][0] as { where: Record<string, unknown> }).where
    expect(whereArg.action).toBe('SIM_CUSTODY_ASSIGNED_TO_PROMOTER')
  })

  it('applies a venue-tz date range filter (parsed as Dates, not host-tz bare dates)', async () => {
    mockFindMany.mockResolvedValueOnce([])
    await call({ venueId: 'v1', startDate: '2026-06-01', endDate: '2026-06-15', limit: 25 })
    const whereArg = (mockFindMany.mock.calls[0][0] as { where: { createdAt: { gte: Date; lte: Date } } }).where
    expect(whereArg.createdAt.gte).toBeInstanceOf(Date)
    expect(whereArg.createdAt.lte).toBeInstanceOf(Date)
    // America/Mexico_City is UTC-6 → 2026-06-01 local 00:00 = 06:00Z (NOT 00:00Z, which the old bare-date bug produced)
    expect(whereArg.createdAt.gte.toISOString()).toBe('2026-06-01T06:00:00.000Z')
  })

  // 26-nov: the same hole as landing_leads. A full ISO datetime got a second time glued on → Invalid Date → Prisma threw.
  // The SDK validates with this schema before the handler runs, so a bad date now comes back as a fixable error.
  it('rejects a datetime or an impossible day in the schema, before reaching the database', () => {
    const args = z.object(shapes.get('get_activity_log')!)
    for (const bad of ['2026-11-20T00:00:00Z', '2026-02-30', '2026/11/20']) {
      expect(args.safeParse({ startDate: bad }).success).toBe(false)
      expect(args.safeParse({ endDate: bad }).success).toBe(false)
    }
    expect(args.safeParse({ startDate: '2026-06-01', endDate: '2026-06-15' }).success).toBe(true)
  })

  it('throws for an explicit venueId the caller cannot audit (out-of-scope OR no activity:read)', async () => {
    await expect(call({ venueId: 'v2', limit: 10 })).rejects.toThrow('Missing permission activity:read')
    await expect(call({ venueId: 'foreign', limit: 10 })).rejects.toThrow('Missing permission activity:read')
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('response is text-content shaped', async () => {
    mockFindMany.mockResolvedValueOnce([])
    const result = await call({ limit: 1 })
    expect(result.content).toHaveLength(1)
    expect((result.content[0] as Record<string, unknown>).type).toBe('text')
    expect(typeof result.content[0].text).toBe('string')
  })
})
