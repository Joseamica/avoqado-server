import { z } from 'zod'
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'
import { BadRequestError } from '../../../src/errors/AppError'

const mockUpdate = jest.fn()
const mockFindFirst = jest.fn()
const mockAudit = jest.fn()
const mockValidar = jest.fn()
const mockProductos = jest.fn()
const mockCategorias = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (_perm: string, v: string) => {
      if (v === 'no-perm') throw new Error('Forbidden: missing loyalty:update')
    },
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/dashboard/loyalty.dashboard.service', () => ({
  adjustPoints: jest.fn(),
  updateLoyaltyConfig: (...a: unknown[]) => mockUpdate(...(a as [])),
  // La vista previa pasa por la MISMA validación que el guardado (no se duplica en el MCP).
  validarProgramaDeSellos: (...a: unknown[]) => mockValidar(...(a as [])),
  exigirNumerosDelPrograma: (...a: unknown[]) =>
    jest.requireActual('@/services/dashboard/loyalty.dashboard.service').exigirNumerosDelPrograma(...(a as [])),
  // H11: los nombres los lee la MISMA función del GET de la configuración (sobre el prisma de esta prueba).
  nombresDelPrograma: (...a: unknown[]) =>
    jest.requireActual('@/services/dashboard/loyalty.dashboard.service').nombresDelPrograma(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    loyaltyConfig: { findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])) },
    customer: { findMany: jest.fn() },
    product: { findMany: (...a: unknown[]) => mockProductos(...(a as [])) },
    menuCategory: { findMany: (...a: unknown[]) => mockCategorias(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const schemas = new Map<string, Record<string, z.ZodTypeAny>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('configure_loyalty')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerLoyaltyTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        if (a.length === 4) schemas.set(a[0] as string, a[2] as Record<string, z.ZodTypeAny>)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockValidar.mockResolvedValue({}) // por defecto, la regla de sellos no objeta nada
  mockProductos.mockResolvedValue([])
  mockCategorias.mockResolvedValue([])
})

describe('configure_loyalty (config write)', () => {
  it('rejects out-of-scope / no-perm / empty payload', async () => {
    await expect(call({ venueId: 'foreign', pointsPerDollar: 2 })).rejects.toThrow('out of scope')
    await expect(call({ venueId: 'no-perm', pointsPerDollar: 2 })).rejects.toThrow('Forbidden')
    const empty = parse(await call({ venueId: 'v1' }))
    expect(empty.ok).toBe(false)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('without confirm → previews current → new (money economics), does NOT write', async () => {
    mockFindFirst.mockResolvedValueOnce({ pointsPerDollar: 1, redemptionRate: 0.01, minPointsRedeem: 100 })
    const out = parse(await call({ venueId: 'v1', redemptionRate: 100, pointsPerDollar: 50 }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.changes).toEqual(
      expect.arrayContaining([
        { label: 'Valor de 1 punto ($)', from: 0.01, to: 100 },
        { label: 'Puntos por $1', from: 1, to: 50 },
      ]),
    )
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('🔒 H3: preview reads via findFirst (never get-or-CREATE) so it NEVER activates a program', async () => {
    mockFindFirst.mockResolvedValueOnce(null) // venue has no loyalty config yet
    const out = parse(await call({ venueId: 'v1', pointsPerDollar: 3, active: true }))
    expect(out.requiresConfirmation).toBe(true)
    expect(mockFindFirst).toHaveBeenCalledTimes(1) // read-only path, no getOrCreate
    expect(out.changes).toEqual(expect.arrayContaining([{ label: 'Puntos por $1', from: null, to: 3 }]))
    expect(mockUpdate).not.toHaveBeenCalled() // and definitely no write/activate on a preview
  })

  it('D27: turning the program ON with days already saved says in the preview that points will expire', async () => {
    mockFindFirst.mockResolvedValueOnce({
      active: false,
      pointsPerDollar: 1,
      pointsPerVisit: 0,
      redemptionRate: 0.01,
      minPointsRedeem: 100,
      pointsExpireDays: 365,
    })
    const out = parse(await call({ venueId: 'v1', active: true }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toContain('vencen todos sus puntos')
    expect(out.message).toContain('365')
  })

  it('D27: turning the program ON with no expiration days does not mention expiration', async () => {
    mockFindFirst.mockResolvedValueOnce({
      active: false,
      pointsPerDollar: 1,
      pointsPerVisit: 0,
      redemptionRate: 0.01,
      minPointsRedeem: 100,
      pointsExpireDays: null,
    })
    const out = parse(await call({ venueId: 'v1', active: true }))
    expect(out.message).not.toContain('vencen')
  })

  it('confirm:true passes only supplied fields (mapping minPointsToRedeem) and audits', async () => {
    mockUpdate.mockResolvedValueOnce({
      id: 'lc1',
      active: true,
      pointsPerDollar: 2,
      pointsPerVisit: 0,
      redemptionRate: 0.05,
      minPointsRedeem: 200,
      pointsExpireDays: null,
    })
    const out = parse(await call({ venueId: 'v1', pointsPerDollar: 2, redemptionRate: 0.05, minPointsToRedeem: 200, confirm: true }))

    // Con quién lo cambió (`scope.staffId`): sin esto el ActivityLog del servicio se quedaba sin autor.
    expect(mockUpdate).toHaveBeenCalledWith('v1', { pointsPerDollar: 2, redemptionRate: 0.05, minPointsRedeem: 200 }, 's1')
    expect(out).toMatchObject({
      ok: true,
      program: { pointsPerDollar: 2, redemptionRate: 0.05, minPointsToRedeem: 200, pointsExpireDays: null },
    })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'LOYALTY_CONFIG_UPDATED', venueId: 'v1' })
  })
})

/**
 * Tarjeta de sellos, fase 1: el MCP lee y configura «qué da sello» y la parte del premio, con su vista previa arreglada (el antes de los
 * sellos ya no sale en `null`) y los sellos por día en 0 permitidos (= sin límite).
 */
describe('configure_loyalty · tarjeta de sellos (qué da sello y qué se regala)', () => {
  const SELLOS = {
    active: true,
    pointsPerDollar: 1,
    pointsPerVisit: 0,
    redemptionRate: 0.01,
    minPointsRedeem: 100,
    pointsExpireDays: null,
    stampsEnabled: true,
    stampsRequired: 10,
    maxStampsPerDay: 1,
    stampRewardType: 'FREE_PRODUCT',
    stampRewardValue: null,
    stampRewardProductId: 'p-cafe',
    stampRewardCategoryId: null,
    stampRewardLabel: 'Un café gratis',
    stampEarnProductIds: ['p-cafe', 'p-moka'],
    stampEarnCategoryIds: [],
  }
  const nombres = () => {
    mockProductos.mockResolvedValue([
      { id: 'p-cafe', name: 'Café' },
      { id: 'p-moka', name: 'Moka' },
      { id: 'p-pan', name: 'Pan dulce' },
    ])
    mockCategorias.mockResolvedValue([
      { id: 'c-cafes', name: 'Cafés' },
      { id: 'c-postres', name: 'Postres' },
    ])
  }

  it('el MCP acepta maxStampsPerDay 0 (sin límite) y sigue rechazando negativos', () => {
    const forma = z.object(schemas.get('configure_loyalty')!)
    expect(forma.safeParse({ venueId: 'v1', maxStampsPerDay: 0 }).success).toBe(true)
    expect(forma.safeParse({ venueId: 'v1', maxStampsPerDay: -1 }).success).toBe(false)
  })

  it('la descripción de stampRewardType (la que lee el certificado) es la de siempre: la categoría se explica en stampRewardCategoryId', () => {
    const forma = schemas.get('configure_loyalty')!
    expect(forma.stampRewardType.description).toBe(
      'What a full card wins: FREE_PRODUCT (priciest item on the check), FIXED_AMOUNT or PERCENTAGE',
    )
    expect(forma.stampRewardType.description).not.toMatch(/categor/i)
    expect(forma.stampRewardCategoryId.description).toMatch(/one item of it/)
  })

  it('el MCP acepta las listas de qué da sello (hasta 200) y la categoría del premio; rechaza «» como categoría', () => {
    const forma = z.object(schemas.get('configure_loyalty')!)
    expect(
      forma.safeParse({ venueId: 'v1', stampEarnProductIds: ['p1'], stampEarnCategoryIds: [], stampRewardCategoryId: 'c1' }).success,
    ).toBe(true)
    expect(forma.safeParse({ venueId: 'v1', stampRewardCategoryId: null, stampRewardProductId: null }).success).toBe(true)
    const doscientosUno = Array.from({ length: 201 }, (_, i) => `p${i}`)
    expect(forma.safeParse({ venueId: 'v1', stampEarnProductIds: doscientosUno }).success).toBe(false)
    expect(forma.safeParse({ venueId: 'v1', stampEarnCategoryIds: doscientosUno }).success).toBe(false)
    expect(forma.safeParse({ venueId: 'v1', stampRewardCategoryId: '' }).success).toBe(false)
    // H9 (Codex código r1): el producto conserva el esquema certificado de develop: «» pasa y el servicio lo guarda como null.
    expect(forma.safeParse({ venueId: 'v1', stampRewardProductId: '' }).success).toBe(true)
  })

  it('la vista previa del MCP muestra el antes de los sellos (ya no sale from: null) y lee esos campos', async () => {
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    nombres()

    const out = parse(await call({ venueId: 'v1', stampsRequired: 7, maxStampsPerDay: 0, stampRewardLabel: 'Un pan gratis' }))

    expect(out.requiresConfirmation).toBe(true)
    expect(out.changes).toEqual([
      { label: 'Sellos para llenar la cartilla', from: 10, to: 7 },
      { label: 'Tope de sellos por día (0 = sin límite)', from: 1, to: 0 },
      { label: 'Como se lee el premio', from: 'Un café gratis', to: 'Un pan gratis' },
    ])
    const select = mockFindFirst.mock.calls[0][0].select
    for (const campo of [
      'stampsEnabled',
      'stampsRequired',
      'maxStampsPerDay',
      'stampRewardType',
      'stampRewardValue',
      'stampRewardProductId',
    ]) {
      expect(select[campo]).toBe(true)
    }
    for (const campo of ['stampRewardCategoryId', 'stampRewardLabel', 'stampEarnProductIds', 'stampEarnCategoryIds']) {
      expect(select[campo]).toBe(true)
    }
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('el MCP configura qué da sello: la vista previa dice los NOMBRES (antes → después) y no escribe', async () => {
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    nombres()

    const out = parse(await call({ venueId: 'v1', stampEarnProductIds: ['p-pan'], stampEarnCategoryIds: ['c-postres'] }))

    expect(out.requiresConfirmation).toBe(true)
    expect(out.changes).toEqual([
      { label: 'Productos que dan sello', from: ['Café', 'Moka'], to: ['Pan dulce'] },
      { label: 'Categorías que dan sello', from: [], to: ['Postres'] },
    ])
    expect(out.message).toContain('Sólo las ventas que traigan al menos uno')
    expect(mockUpdate).not.toHaveBeenCalled()

    // Las dos listas vacías = toda venta con cliente suma: se dice, para que nadie lo borre sin saberlo.
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    const vacias = parse(await call({ venueId: 'v1', stampEarnProductIds: [], stampEarnCategoryIds: [] }))
    expect(vacias.message).toContain('toda venta con cliente da sello')
  })

  it('el MCP configura la categoría del premio con confirmación (vista previa → confirm:true, con quién lo cambió)', async () => {
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    nombres()

    const previa = parse(await call({ venueId: 'v1', stampRewardCategoryId: 'c-cafes', stampRewardProductId: null }))

    expect(previa.requiresConfirmation).toBe(true)
    expect(previa.changes).toEqual([
      { label: 'Producto del premio', from: 'Café', to: null },
      { label: 'Categoría del premio', from: null, to: 'Cafés' },
    ])
    expect(mockUpdate).not.toHaveBeenCalled()

    mockUpdate.mockResolvedValueOnce({
      id: 'lc1',
      active: true,
      pointsPerDollar: 1,
      pointsPerVisit: 0,
      redemptionRate: 0.01,
      minPointsRedeem: 100,
    })
    const hecho = parse(await call({ venueId: 'v1', stampRewardCategoryId: 'c-cafes', stampRewardProductId: null, confirm: true }))

    expect(hecho.ok).toBe(true)
    expect(mockUpdate).toHaveBeenCalledWith('v1', { stampRewardCategoryId: 'c-cafes', stampRewardProductId: null }, 's1')
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'LOYALTY_CONFIG_UPDATED',
      venueId: 'v1',
      data: { stampRewardCategoryId: 'c-cafes', stampRewardProductId: null },
    })
  })

  it('🔴 combo (hz:ca384958:D3): cambiar el premio a un café gratis quita el combo y la vista previa lo enseña', async () => {
    mockFindFirst.mockResolvedValueOnce({
      ...SELLOS,
      stampRewardProductId: null,
      stampRewardParts: [
        { tipo: 'PRODUCTO', productId: 'p-pan' },
        { tipo: 'CATEGORIA', categoryId: 'c-cafes' },
      ],
    })
    mockValidar.mockResolvedValueOnce({ stampRewardParts: null }) // el validador real decide que reemplazar el premio quita el combo
    nombres()

    const previa = parse(await call({ venueId: 'v1', stampRewardProductId: 'p-cafe' }))

    expect(previa.changes).toContainEqual({ label: 'Combo del premio', from: 'Pan dulce + Cafés', to: 'ninguno' })
    expect(mockFindFirst.mock.calls[0][0].select.stampRewardParts).toBe(true)
  })

  it('una edición que no toca el premio no menciona el combo en la vista previa', async () => {
    mockFindFirst.mockResolvedValueOnce({
      ...SELLOS,
      stampRewardParts: [
        { tipo: 'PRODUCTO', productId: 'p-pan' },
        { tipo: 'PRODUCTO', productId: 'p-moka' },
      ],
    })
    mockValidar.mockResolvedValueOnce({ stampRewardParts: undefined })
    nombres()
    const previa = parse(await call({ venueId: 'v1', stampRewardLabel: 'Otro texto' }))
    expect(previa.changes.map((c: { label: string }) => c.label)).not.toContain('Combo del premio')
  })

  it('🔴 la vista previa usa la MISMA validación que el guardado y nunca crea el programa: lee o usa los valores de fábrica', async () => {
    mockFindFirst.mockResolvedValueOnce(null) // el negocio no tiene programa
    mockValidar.mockRejectedValueOnce(new BadRequestError('Elige qué se regala'))

    const out = parse(await call({ venueId: 'v1', stampsEnabled: true, stampRewardProductId: null }))

    expect(out).toMatchObject({ ok: false, error: 'Elige qué se regala' })
    expect(out.requiresConfirmation).toBeUndefined()
    expect(mockValidar).toHaveBeenCalledWith('v1', { stampsEnabled: true, stampRewardProductId: null }, expect.any(Function))
    // La lectura que se le pasa NO es getOrCreate: sin programa, devuelve la configuración apagada de fábrica.
    const leer = mockValidar.mock.calls[0][2] as () => Promise<Record<string, unknown>>
    await expect(leer()).resolves.toMatchObject({ stampsEnabled: false, stampRewardType: 'FREE_PRODUCT', stampRewardProductId: null })
    expect(mockFindFirst).toHaveBeenCalledTimes(1)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('un error de la base al validar no se disfraza de rechazo del negocio: sube', async () => {
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    mockValidar.mockRejectedValueOnce(new Error('connection lost'))

    await expect(call({ venueId: 'v1', stampsRequired: 7 })).rejects.toThrow('connection lost')
  })

  it('al confirmar, el rechazo del servicio vuelve como ok:false con su texto (la misma regla)', async () => {
    mockUpdate.mockRejectedValueOnce(new BadRequestError('Pueden dar sello hasta 200 productos'))

    const out = parse(await call({ venueId: 'v1', stampEarnProductIds: ['p1'], confirm: true }))

    expect(out).toEqual({ ok: false, error: 'Pueden dar sello hasta 200 productos' })
  })

  // Ronda 3 · R10: el rechazo «Elige qué se regala» del guardado llega al MCP diciendo cómo elegir la pieza.
  it('🔴 al confirmar, «Elige qué se regala» vuelve con el cómo', async () => {
    mockFindFirst.mockResolvedValueOnce(SELLOS)
    mockUpdate.mockRejectedValueOnce(new BadRequestError('Elige qué se regala', 'STAMP_REWARD_CHOICE_REQUIRED'))

    const out = parse(await call({ venueId: 'v1', stampRewardProductId: null, confirm: true }))

    expect(out).toEqual({
      ok: false,
      error:
        'Elige qué se regala: pasa un producto en stampRewardProductId, o elige una categoría desde el panel (Clientes › Tarjeta digital).',
    })
  })
})
