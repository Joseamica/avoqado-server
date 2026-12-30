/**
 * Canjear el premio de la tarjeta de sellos desde el MCP. Tarjeta de sellos fase 1: ya no regala «lo más caro» a secas: regala la parte
 * que el premio congeló, y la vista previa dice QUÉ artículo recibe y por cuánto.
 *
 * Codex código r1 · H6 (hz:ca384958:D2): la vista previa es EXACTAMENTE lo que hará el canje (`vistaPreviaDelCanjeEnTx`: su cálculo, su
 * tope y sus guardas, sólo leyendo). Si el canje lo rechazaría, `ok:false` con su texto y nunca se ofrece confirmar. Dice sólo «descontará
 * $N» (el «pasaría de $X a $Y» mentía con cargos en %). Y el monto que se VIO viaja a la confirmación: si la cuenta cambió, no se aplica.
 */
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import type { McpScope } from '../../../src/mcp/scope'

const mockRedeem = jest.fn()
const mockVista = jest.fn()
const mockAudit = jest.fn()
const mockRenglon = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: v }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  redeemStampReward: (...a: unknown[]) => mockRedeem(...(a as [])),
  vistaPreviaDelCanje: (...a: unknown[]) => mockVista(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { orderItem: { findFirst: (...a: unknown[]) => mockRenglon(...(a as [])) } },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('redeem_stamp_reward')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const VERSION = '2026-12-03T10:00:00.000Z'
const PREMIO = {
  rewardLabel: 'Un café gratis',
  status: 'PENDING',
  expiresAt: null,
  rewardType: 'FREE_PRODUCT',
  rewardValue: null,
  updatedAt: new Date(VERSION),
}
const CUENTA = { orderNumber: 'A-101', total: 165, paymentStatus: 'PENDING' }
const ARGS = { venueId: 'v1', orderId: 'o1', rewardId: 'rw1' }
const vistaOk = (over: Record<string, unknown> = {}) => ({
  ok: true,
  discountAmount: 45,
  baja: 45,
  renglonPremiadoId: 'oi-pan',
  reward: PREMIO,
  order: CUENTA,
  ...over,
})

beforeAll(() => {
  registerLoyaltyTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descriptions.set(a[0] as string, a[1] as string)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockVista.mockResolvedValue(vistaOk())
})

describe('redeem_stamp_reward', () => {
  it('la descripción ya no promete «el más caro»: dice que el premio va a su artículo y que la vista previa lo dice', () => {
    const d = descriptions.get('redeem_stamp_reward')!
    expect(d).not.toMatch(/most expensive|priciest|el más caro/i)
    expect(d).toMatch(/preview/i)
    expect(d).toMatch(/item/i)
  })

  it('la vista previa dice qué artículo recibe el premio y cuánto descuenta (sólo eso), y lo ata a la confirmación', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Pan dulce' })

    const out = parse(await call(ARGS))

    expect(out.requiresConfirmation).toBe(true)
    expect(out.lands).toEqual({ item: 'Pan dulce', discount: 45 })
    expect(out.expectedDiscount).toBe(45)
    // R6 (Codex r2): también el renglón donde cae, para que la confirmación regale ESA pieza.
    expect(out.resolvedOrderItemId).toBe('oi-pan')
    // R6b (Codex r3): y la versión del premio, que cambia si se vuelve a ganar con el mismo id.
    expect(out.expectedUpdatedAt).toBe(VERSION)
    expect(out.message).toContain('Pan dulce')
    expect(out.message).toContain('descontará $45.00')
    expect(out.message).not.toMatch(/pasaría/)
    // Lo calcula la vista previa del canje, y el renglón se busca en ESA cuenta.
    expect(mockVista).toHaveBeenCalledWith('v1', 'o1', 'rw1')
    expect(mockRenglon.mock.calls[0][0]).toMatchObject({ where: { id: 'oi-pan', orderId: 'o1' } })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 D1 · Codex r2 #8 (dirección A): con un 10 % de cuenta el premio de $100 baja la cuenta $90; la vista previa enseña y ata $90 (el canje mismo, deshecho)', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Pay' })
    mockVista.mockResolvedValue(vistaOk({ discountAmount: 100, baja: 90, renglonPremiadoId: 'oi-pay' }))

    const out = parse(await call(ARGS))

    // En 7975fe310 decía «descontará $100» y ataba $100: la cuenta bajaba $90 y la confirmación comparaba el premio, no la baja.
    expect(out.lands).toEqual({ item: 'Pay', discount: 90 })
    expect(out.expectedDiscount).toBe(90)
    expect(out.message).toContain('descontará $90.00 (la pieza vale $100.00; el % de la cuenta se recalcula sin ella)')
  })

  it('🔴 monto fijo de $100 sobre una base de $40: la vista previa dice $40 (lo que hará el canje), de la cuenta entera', async () => {
    mockVista.mockResolvedValue(
      vistaOk({
        discountAmount: 40,
        baja: 40,
        renglonPremiadoId: null,
        reward: { ...PREMIO, rewardLabel: '$100 de premio', rewardType: 'FIXED_AMOUNT', rewardValue: 100 },
      }),
    )

    const out = parse(await call(ARGS))

    expect(out.lands).toEqual({ wholeBill: true, type: 'FIXED_AMOUNT', value: 100, discount: 40 })
    expect(out.expectedDiscount).toBe(40)
    expect('resolvedOrderItemId' in out).toBe(false)
    expect(out.expectedUpdatedAt).toBe(VERSION)
    expect(out.message).toContain('descontará $40.00 de la cuenta')
    expect(mockRenglon).not.toHaveBeenCalled()
  })

  it.each([
    ['premio ya canjeado', 'Este premio ya fue canjeado.'],
    ['base $0 con porcentaje', 'Esta cuenta no tiene nada sobre lo que aplicar el premio.'],
    ['sin la pieza', 'Agrega Café para usar el premio'],
  ])('🔴 %s ⇒ ok:false con el texto del canje, sin ofrecer confirmar', async (_caso, error) => {
    mockVista.mockResolvedValue({ ok: false, error })

    const out = parse(await call(ARGS))

    expect(out).toEqual({ ok: false, error })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 S6: la vista previa de un combo enseña sus partes y no ofrece confirmar', async () => {
    mockVista.mockResolvedValue({ ok: false, error: 'Este premio se canjea en la caja al cobrar', partes: ['Pan', 'Café'] })

    const out = parse(await call(ARGS))

    expect(out).toEqual({ ok: false, error: 'Este premio se canjea en la caja al cobrar', parts: ['Pan', 'Café'] })
    expect(mockRenglon).not.toHaveBeenCalled()
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 S6: confirmar un combo se rechaza con «Este premio se canjea en la caja al cobrar» (lo decide el canje)', async () => {
    mockRedeem.mockRejectedValue(
      Object.assign(new Error('Este premio se canjea en la caja al cobrar'), { code: 'STAMP_REWARD_ONLY_AT_CHECKOUT' }),
    )

    const out = parse(await call({ ...ARGS, confirm: true, expectedDiscount: 45, expectedUpdatedAt: VERSION }))

    expect(out).toEqual({ ok: false, error: 'Este premio se canjea en la caja al cobrar' })
    expect(mockRedeem.mock.calls[0][3]).toMatchObject({ origen: { tipo: 'MCP' } })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('la descripción dice que un combo sólo se canjea en la caja al cobrar (S6)', () => {
    expect(descriptions.get('redeem_stamp_reward')!).toMatch(/combo/i)
  })

  it('con confirm:true canjea con quién lo hizo y el monto que se VIO, y deja su rastro', async () => {
    mockRedeem.mockResolvedValue({ discountAmount: 45, rewardLabel: 'Un café gratis' })

    const out = parse(await call({ ...ARGS, confirm: true, expectedDiscount: 45, expectedUpdatedAt: VERSION }))

    expect(mockRedeem).toHaveBeenCalledWith('v1', 'o1', 'rw1', {
      staffId: 's1',
      origen: { tipo: 'MCP' },
      bajaEsperada: 45,
      versionEsperada: new Date(VERSION),
    })
    expect(out).toEqual({ ok: true, applied: 'Un café gratis', discountAmount: 45 })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'STAMP_REWARD_REDEEMED', data: { orderId: 'o1', discountAmount: 45 } })
  })

  it('🔴 R6: con confirm:true y el renglón que se VIO, el canje exige esa pieza', async () => {
    mockRedeem.mockResolvedValue({ discountAmount: 45, rewardLabel: 'Un café gratis' })

    await call({ ...ARGS, confirm: true, expectedDiscount: 45, resolvedOrderItemId: 'oi-pan', expectedUpdatedAt: VERSION })

    expect(mockRedeem).toHaveBeenCalledWith('v1', 'o1', 'rw1', {
      staffId: 's1',
      origen: { tipo: 'MCP' },
      bajaEsperada: 45,
      renglonEsperado: 'oi-pan',
      versionEsperada: new Date(VERSION),
    })
  })

  it('🔴 R6: si la pieza cambió, no se aplica y lo dice con el código del cambio', async () => {
    mockRedeem.mockRejectedValue(
      Object.assign(new Error('El premio ahora cae en otro producto de la cuenta (descuenta $45.00): revisa el cobro'), {
        code: 'STAMP_REWARD_AMOUNT_CHANGED',
      }),
    )

    const out = parse(
      await call({ ...ARGS, confirm: true, expectedDiscount: 45, resolvedOrderItemId: 'oi-pan', expectedUpdatedAt: VERSION }),
    )

    expect(out).toEqual({
      ok: false,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      error: 'El premio ahora cae en otro producto de la cuenta (descuenta $45.00): revisa el cobro',
    })
  })

  it('si la cuenta cambió entre la vista previa y la confirmación, no se aplica y dice el monto nuevo', async () => {
    mockRedeem.mockRejectedValue(
      Object.assign(new Error('El premio ahora descuenta $30.00: revisa el cobro'), { code: 'STAMP_REWARD_AMOUNT_CHANGED' }),
    )

    const out = parse(await call({ ...ARGS, confirm: true, expectedDiscount: 45, expectedUpdatedAt: VERSION }))

    expect(out).toEqual({ ok: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', error: 'El premio ahora descuenta $30.00: revisa el cobro' })
  })

  it('🔴 R6b: una confirmación sin la versión (de una vista previa vieja) no canjea: pide otra vista previa', async () => {
    const out = parse(await call({ ...ARGS, confirm: true, expectedDiscount: 45 }))

    expect(out).toEqual({
      ok: false,
      needsInput: true,
      error: 'Esta confirmación es de una vista previa anterior: pide la vista previa otra vez.',
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 R6b: si el premio cambió desde la vista previa, no se aplica y lo dice con el código del cambio', async () => {
    mockRedeem.mockRejectedValue(
      Object.assign(new Error('El premio cambió desde la vista previa: pide la vista previa otra vez.'), {
        code: 'STAMP_REWARD_AMOUNT_CHANGED',
      }),
    )

    const out = parse(await call({ ...ARGS, confirm: true, expectedDiscount: 30, expectedUpdatedAt: VERSION }))

    expect(out).toEqual({
      ok: false,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      error: 'El premio cambió desde la vista previa: pide la vista previa otra vez.',
    })
  })
})

describe('redeem_stamp_reward por el catálogo: el monto que se VIO viaja atado a la confirmación (H6)', () => {
  const { conectarPorElCatalogo } = require('../../__helpers__/mcp-por-el-catalogo')
  let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
  beforeEach(async () => {
    c = await conectarPorElCatalogo((server: unknown) => registerLoyaltyTools(server as never, scope), scope)
  })
  afterEach(async () => {
    await c.close()
  })

  it('🔴 paso 1 y paso 2 con los confirmationArguments ⇒ canjea UNA vez exigiendo el monto de la vista previa', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Pan dulce' })
    mockRedeem.mockResolvedValue({ discountAmount: 45, rewardLabel: 'Un café gratis' })

    const vista = await c.call('redeem_stamp_reward', ARGS)
    expect(vista.confirmationArguments).toEqual({
      ...ARGS,
      expectedDiscount: 45,
      resolvedOrderItemId: 'oi-pan',
      expectedUpdatedAt: VERSION,
    })
    const out = await c.call('redeem_stamp_reward', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })

    expect(out).toMatchObject({ ok: true })
    expect(mockRedeem).toHaveBeenCalledTimes(1)
    expect(mockRedeem).toHaveBeenCalledWith('v1', 'o1', 'rw1', {
      staffId: 's1',
      origen: { tipo: 'MCP' },
      bajaEsperada: 45,
      renglonEsperado: 'oi-pan',
      versionEsperada: new Date(VERSION),
    })
  })

  it('🔴 R6b control: con otra versión del premio el token no vale y no canjea', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Pan dulce' })
    const vista = await c.call('redeem_stamp_reward', ARGS)
    await c.call('redeem_stamp_reward', {
      ...vista.confirmationArguments,
      expectedUpdatedAt: '2026-12-03T11:00:00.000Z',
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 R6 control: con otro renglón el token no vale y no canjea', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Pan dulce' })
    const vista = await c.call('redeem_stamp_reward', ARGS)
    await c.call('redeem_stamp_reward', {
      ...vista.confirmationArguments,
      resolvedOrderItemId: 'oi-otro',
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('🔴 R6b: premio de toda la cuenta: no hay renglón, pero sí el monto y la versión del premio', async () => {
    mockVista.mockResolvedValue(vistaOk({ discountAmount: 40, baja: 40, renglonPremiadoId: null }))
    mockRedeem.mockResolvedValue({ discountAmount: 40, rewardLabel: 'Un café gratis' })
    const vista = await c.call('redeem_stamp_reward', ARGS)
    expect(vista.confirmationArguments).toEqual({ ...ARGS, expectedDiscount: 40, expectedUpdatedAt: VERSION })
    await c.call('redeem_stamp_reward', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
    expect(mockRedeem).toHaveBeenCalledWith('v1', 'o1', 'rw1', {
      staffId: 's1',
      origen: { tipo: 'MCP' },
      bajaEsperada: 40,
      versionEsperada: new Date(VERSION),
    })
  })

  it('🔴 S6: la vista previa de un combo no trae confirmationArguments ni token: no hay qué confirmar', async () => {
    mockVista.mockResolvedValue({ ok: false, error: 'Este premio se canjea en la caja al cobrar', partes: ['Pan', 'Café'] })
    const vista = await c.call('redeem_stamp_reward', ARGS)
    expect(vista).toMatchObject({ ok: false, parts: ['Pan', 'Café'] })
    expect(vista.confirmationArguments).toBeUndefined()
    expect(vista.confirmationToken).toBeUndefined()
  })

  it('S6 · una pieza sigue confirmando con resolvedOrderItemId (regresión)', async () => {
    mockRenglon.mockResolvedValue({ productName: 'Café' })
    mockVista.mockResolvedValue(vistaOk({ renglonPremiadoId: 'oi-cafe' }))
    mockRedeem.mockResolvedValue({ discountAmount: 45, rewardLabel: 'Un café gratis' })
    const vista = await c.call('redeem_stamp_reward', ARGS)
    expect(vista.confirmationArguments.resolvedOrderItemId).toBe('oi-cafe')
    await c.call('redeem_stamp_reward', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
    expect(mockRedeem.mock.calls[0][3]).toMatchObject({ renglonEsperado: 'oi-cafe', origen: { tipo: 'MCP' } })
  })

  it('control: con otro monto el token no vale y no canjea', async () => {
    const vista = await c.call('redeem_stamp_reward', ARGS)
    await c.call('redeem_stamp_reward', { ...ARGS, expectedDiscount: 1, confirm: true, confirmationToken: vista.confirmationToken })
    expect(mockRedeem).not.toHaveBeenCalled()
  })
})
