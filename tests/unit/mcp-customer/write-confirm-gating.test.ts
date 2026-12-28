import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import { operationHash } from '@/utils/operationHash'
/**
 * Write-safety confirm-gating (2026-06-28). The MCP is LLM-driven over ~hundreds of
 * tools; a vague request must NOT silently mutate. High-impact/hard-to-reverse writes
 * are two-step: first call → human-readable preview (current → new), only confirm:true
 * executes. Covers set_menu_item_price (customer-visible price) and
 * downgrade_venue_to_free (plan/billing). See critical-warnings.md MCP invariant #4.
 */
import { registerMenuTools } from '../../../src/mcp/tools/menu'
import { registerSeatTools } from '../../../src/mcp/tools/seats'
import type { McpScope } from '../../../src/mcp/scope'

const mockProductFindMany = jest.fn()
const mockUpdateProduct = jest.fn()
const mockSchedule = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/services/dashboard/product.dashboard.service', () => ({
  updateProduct: (...a: unknown[]) => mockUpdateProduct(...(a as [])),
  createProduct: jest.fn(),
}))
jest.mock('@/services/dashboard/menu.dashboard.service', () => ({ createMenuCategory: jest.fn(), createModifierGroup: jest.fn() }))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  getVenueSeatStatus: jest.fn(),
  getDowngradePreview: jest.fn(),
  scheduleDowngradeToFree: (...a: unknown[]) => mockSchedule(...(a as [])),
  equipoAlPasarAGratis: (...a: unknown[]) => mockEquipo(...a),
}))
const persona = (id: string, firstName: string) => ({ id, role: 'WAITER', staff: { firstName, lastName: '', lastLoginAt: null } })
const mockEquipo = jest.fn()
const mockPlan = jest.fn()
jest.mock('@/services/dashboard/planState.service', () => ({ getPlanState: (...a: unknown[]) => mockPlan(...a) }))
jest.mock('@/services/access/seatCap.service', () => ({ getPendingInvitationCount: async () => 0 }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
const mockEstado = jest.fn()
const mockQuitarTarjeta = jest.fn()
const mockVenueFindUnique = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({ estadoDelPlan: (...a: unknown[]) => mockEstado(...a) }))
const YA_COBRADO = 'Tu tarjeta ya se había cobrado y tu plan sigue.'
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({
  quitarTarjeta: (...a: unknown[]) => mockQuitarTarjeta(...a),
  YA_SE_HABIA_COBRADO: 'Tu tarjeta ya se había cobrado y tu plan sigue.',
}))
const mockVigente = jest.fn()
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({ vigenteV2ParaMostrar: (...a: unknown[]) => mockVigente(...a) }))
const mockVersiones = jest.fn()
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => ({ venueId: { in: [v ?? 'v1'] } }),
    requirePermission: jest.fn(),
    tienePermiso: () => true,
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    product: { findMany: (...a: unknown[]) => mockProductFindMany(...(a as [])) },
    venue: { findUnique: (...a: unknown[]) => mockVenueFindUnique(...a) },
    planOfferVersion: { findMany: (...a: unknown[]) => mockVersiones(...a) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  const reg = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never
  registerMenuTools(reg, scope)
  registerSeatTools(reg, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockUpdateProduct.mockResolvedValue({ name: 'Carnitas', price: 99 })
  mockSchedule.mockResolvedValue({ tier: 'FREE', scheduled: true })
})

describe('set_menu_item_price — confirm-gated (customer-visible price)', () => {
  it('without confirm → preview current → new, does NOT write', async () => {
    mockProductFindMany.mockResolvedValueOnce([{ id: 'p1', name: 'Carnitas', active: true, price: 129 }])
    const out = parse(await call('set_menu_item_price', { venueId: 'v1', name: 'Carnitas', price: 99 }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.change).toMatchObject({ item: 'Carnitas', from: 129, to: 99 })
    expect(mockUpdateProduct).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('confirm:true → writes the new price and audits', async () => {
    mockProductFindMany.mockResolvedValueOnce([{ id: 'p1', name: 'Carnitas', active: true, price: 129 }])
    const out = parse(
      await call('set_menu_item_price', {
        venueId: 'v1',
        name: 'Carnitas',
        price: 99,
        confirm: true,
        resolvedProductId: 'p1',
        expectedSourceFingerprint: operationHash({ id: 'p1', name: 'Carnitas', active: true, price: 129 }),
      }),
    )
    expect(mockUpdateProduct).toHaveBeenCalledWith(
      'v1',
      'p1',
      { price: 99 },
      {
        type: 'HUMAN',
        staffId: 's1',
        impersonating: false,
      },
      { name: 'Carnitas', active: true, price: 129 },
    )
    expect(mockAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'MENU_ITEM_PRICE_SET' }))
    expect(out.ok).toBe(true)
  })

  it('ambiguous name → asks, never previews a write', async () => {
    mockProductFindMany.mockResolvedValueOnce([
      { id: 'p1', name: 'Taco A', price: 1 },
      { id: 'p2', name: 'Taco B', price: 2 },
    ])
    const out = parse(await call('set_menu_item_price', { venueId: 'v1', name: 'taco', price: 99 }))
    expect(out.ambiguous).toBe(true)
    expect(out.requiresConfirmation).toBeUndefined()
    expect(mockUpdateProduct).not.toHaveBeenCalled()
  })
})

describe('downgrade_venue_to_free — confirm-gated (plan/billing)', () => {
  beforeEach(() => {
    mockEstado.mockReset()
    mockVenueFindUnique.mockReset().mockResolvedValue({ conContratosNuevos: false, name: 'Centro', timezone: 'America/Mexico_City' })
    mockEquipo
      .mockReset()
      .mockResolvedValue({ elegidos: ['sv1'], tope: 2, seQuedan: [persona('sv1', 'Ana')], seVan: [persona('sv2', 'Bea')], lugares: 0 })
    mockPlan.mockReset().mockResolvedValue({
      hasPlan: true,
      state: 'active',
      planTier: 'PREMIUM',
      planName: 'Plan Premium',
      stripeSubscriptionId: 'sub_1',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: '2027-01-05T18:00:00.000Z',
      grandfathered: false,
    })
    mockQuitarTarjeta.mockReset()
    mockSchedule.mockReset()
    mockAudit.mockReset()
  })

  it('P2: sin la marca del negocio no se pregunta por el plan nuevo (hoy, todos): la baja clásica de siempre', async () => {
    await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: ['sv1'], confirm: true })
    expect(mockEstado).not.toHaveBeenCalled()
    expect(mockSchedule).toHaveBeenCalled()
  })

  describe('P2 (planes libres): con un plan nuevo, la baja es la de «Tu plan» (dejar de cobrar), no la clásica', () => {
    const basico = {
      fuente: 'HIBRIDO',
      contratoId: 'c_basico',
      planId: 'BASICO_2',
      planName: 'Básico',
      finDeCobertura: new Date('2026-12-31T06:00:00Z'),
    }
    const cobroDelBasico = { tipo: 'SUSCRIPCION', id: 'c_basico', revision: 3, planId: 'BASICO_2', ofertaNumero: 2, estado: 'AL_DIA' }
    /** La oferta donde el Básico se llama así: la que ella contrató (la 2) o la de hoy. */
    const conElNombre = (displayName: string) => {
      const def = definicionV2DePrueba()
      def.planes.find(p => p.id === 'BASICO_2')!.displayName = displayName
      return def
    }
    const vistaPrevia = async () => parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
    beforeEach(() => {
      mockVigente.mockReset().mockResolvedValue({ definition: conElNombre('Básico') })
      mockVersiones.mockReset().mockResolvedValue([{ number: 2, definition: conElNombre('Básico') }])
      mockVenueFindUnique.mockResolvedValue({ conContratosNuevos: true })
      mockEquipo.mockResolvedValue({ elegidos: [], tope: 2, seQuedan: [persona('sv1', 'Ana')], seVan: [persona('sv2', 'Bea')], lugares: 0 })
      mockEstado.mockResolvedValue({ manda: basico, obligacion: cobroDelBasico })
    })

    it('Codex r1 #3: con una cortesía Premium encima de su Básico con tarjeta, se deja de cobrar el Básico', async () => {
      const premium = { fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'l_premium', planId: 'PREMIUM_2', planName: 'Premium' }
      mockEstado.mockResolvedValue({ manda: { ...premium, finDeCobertura: basico.finDeCobertura }, obligacion: cobroDelBasico })
      const out = await vistaPrevia()
      expect(out.change).toMatchObject({ from: 'Básico' })
      expect(out.message).toMatch(/^Se detendrá el cobro del plan Básico; lo que ya pagó se respeta\. /)
    })

    it('Codex r1 #3: sin cobro automático (prueba, prepago, cortesía) no hay nada que quitar ni que auditar', async () => {
      mockEstado.mockResolvedValue({ manda: { ...basico, fuente: 'LOCAL', tipo: 'PREPAGO' }, obligacion: null })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toMatchObject({ ok: true, nothingToCancel: true })
      expect(out.message).toBe('El plan Básico no tiene un cobro automático que quitar. No se cambió nada.')
      expect(mockQuitarTarjeta).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
      expect(mockSchedule).not.toHaveBeenCalled()
    })

    it('Codex r1 #3: si la renovación se cobró justo antes, no se registra como baja programada', async () => {
      mockQuitarTarjeta.mockResolvedValue({ mensaje: YA_COBRADO, quitada: false })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toEqual({ ok: false, error: YA_COBRADO })
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('sin confirm: la vista previa nombra SU plan, sin prometer fecha ni qué sigue; no programa nada', async () => {
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
      expect(out.requiresConfirmation).toBe(true)
      expect(out.change).toMatchObject({ from: 'Básico', to: 'sin cobro automático' })
      expect(out.message).toBe(
        'Se detendrá el cobro del plan Básico; lo que ya pagó se respeta. Con este plan no se elige quién se queda: si al terminar ya no caben todos, pierden el acceso los que sobren, primero las invitaciones pendientes y luego quien lleve más tiempo sin entrar, nunca los propietarios. Sin otro plan caben 2: con tu equipo de hoy (2 personas) perdería el acceso Bea. Nadie se borra: los vuelves a activar en Equipo.',
      )
      expect(mockQuitarTarjeta).not.toHaveBeenCalled()
      expect(mockSchedule).not.toHaveBeenCalled()
    })

    // B4 P6 (T5): qué sigue y cuándo lo dice «Tu plan». Aquí, con un clásico debajo, una cortesía encima o el mes ya devuelto, era falso.
    const premium = { fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'l_premium', planId: 'PREMIUM', planName: 'Premium' }
    const gratis = { fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', finDeCobertura: null }
    it.each([
      ['un plan nuevo solo', { manda: basico, quedaClasico: false }],
      ['con un clásico debajo', { manda: basico, quedaClasico: true }],
      ['con una cortesía de otro plan encima', { manda: { ...premium, finDeCobertura: new Date('2027-01-31T06:00:00Z') } }],
      ['con el mes ya devuelto', { manda: gratis }],
    ])('(B4 P6) %s: ni una fecha ni «Gratis»', async (_caso, estado) => {
      mockEstado.mockResolvedValue({ ...estado, obligacion: cobroDelBasico })
      const { change, message } = await vistaPrevia()
      expect(change.from).toBe('Básico')
      for (const texto of [change.to, message]) expect(texto).not.toMatch(/\d{4}-\d{2}|\d{1,2}-[a-z]{3}|gratis|free/i)
    })

    it('(B4 P6) la oferta de hoy le cambió el nombre: dice el que ella contrató', async () => {
      mockEstado.mockResolvedValue({ manda: { ...basico, planName: 'Esencial' }, obligacion: cobroDelBasico })
      mockVigente.mockResolvedValue({ definition: conElNombre('Esencial') })
      const { change, message } = await vistaPrevia()
      expect(change.from).toBe('Básico')
      expect(message).toMatch(/plan Básico;/)
    })

    it('con confirm: deja de cobrar por el camino de «Tu plan» y lo audita; nunca el clásico', async () => {
      mockQuitarTarjeta.mockResolvedValue({ mensaje: 'No volveremos a cobrar tu plan.', quitada: true })
      const out = parse(
        await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], reason: 'TOO_EXPENSIVE', confirm: true }),
      )
      // B4 P6: la que anunció, y sólo ésa. Si cambió mientras tanto, `quitarTarjeta` la rechaza (`CONFIRMACION_VIEJA`) sin quitar nada.
      expect(mockQuitarTarjeta).toHaveBeenCalledWith('v1', 's1', { obligacionId: 'c_basico', revision: 3 })
      expect(mockSchedule).not.toHaveBeenCalled()
      expect(mockAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'PLAN_DOWNGRADE_SCHEDULED',
          data: expect.objectContaining({ planId: 'BASICO_2', via: 'QUITAR_TARJETA', reason: 'TOO_EXPENSIVE' }),
        }),
      )
      expect(out).toEqual({ ok: true, mensaje: 'No volveremos a cobrar tu plan.' })
    })

    it('Codex r2 #3: si otra petición ya la había quitado (nada cambió), no se audita la baja', async () => {
      mockQuitarTarjeta.mockResolvedValue({ mensaje: 'Listo. No tienes una tarjeta guardada', quitada: false })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toEqual({ ok: true, nothingToCancel: true, mensaje: 'Listo. No tienes una tarjeta guardada' })
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('Codex r2 #2: una suscripción v2 que todavía cobra sin cobertura (periodo reembolsado) deja de cobrar por «Tu plan»', async () => {
      const gratis = { fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', finDeCobertura: null }
      mockEstado.mockResolvedValue({ manda: gratis, obligacion: cobroDelBasico })
      mockQuitarTarjeta.mockResolvedValue({ mensaje: 'Listo. Tu tarjeta ya no se cobrará.', quitada: true })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toEqual({ ok: true, mensaje: 'Listo. Tu tarjeta ya no se cobrará.' })
      expect(mockSchedule).not.toHaveBeenCalled()
      expect(mockAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ data: expect.objectContaining({ planId: 'BASICO_2' }) }),
      )
    })

    it('si el camino de «Tu plan» lo rechaza: el error tal cual y sin auditar', async () => {
      mockQuitarTarjeta.mockRejectedValue(new Error('Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.'))
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toEqual({ ok: false, error: 'Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.' })
      expect(mockAudit).not.toHaveBeenCalled()
    })
  })

  // El detalle de cada caso, contra la base: tests/integration/mcp/ensena/bajarAGratis.integration.test.ts (hz:39ee10e9:D9).
  it('without confirm → preview with the real plan and names, does NOT schedule the downgrade', async () => {
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: ['sv1'] }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.change).toMatchObject({ from: 'PREMIUM', keepUsers: 1, stay: ['Ana'], leave: ['Bea'] })
    expect(out.message).toMatch(/^Se cancela el Plan Premium de Centro: lo conservas hasta el 5 de enero de 2027 y ya no se renueva\. /)
    expect(mockSchedule).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  // An empty list (allowed only at/under the cap) keeps today's team; whoever no longer fits when the plan ends is
  // deactivated automatically in Shopify's order. The preview must say THAT, and that nobody loses access today.
  it('empty keep list → the preview explains the automatic order, not a blanket deactivation', async () => {
    mockEquipo.mockResolvedValue({ elegidos: [], tope: 2, seQuedan: [persona('sv1', 'Ana')], seVan: [] })
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toContain('cabe todo tu equipo de hoy (Ana)')
    expect(out.message).toMatch(/primero quien lleve más tiempo sin entrar/)
    expect(out.change.leave).toEqual([])
  })

  it.each([
    ['sin plan', { hasPlan: false, stripeSubscriptionId: null }, 'Esta sucursal no tiene un plan base activo.'],
    ['sin suscripción', { hasPlan: true, stripeSubscriptionId: null }, 'No hay suscripción de Stripe que cancelar. Contacta a soporte.'],
  ])('%s: lo dice en vez de pedir el sí', async (_caso, plan, error) => {
    mockPlan.mockResolvedValue(plan)
    expect(parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))).toEqual({ ok: false, error })
    expect(mockSchedule).not.toHaveBeenCalled()
  })

  it('confirm:true → schedules the downgrade and audits', async () => {
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: ['sv1'], confirm: true }))
    expect(mockSchedule).toHaveBeenCalledWith('v1', ['sv1'], {
      reason: undefined,
      comment: undefined,
      staffId: 's1',
      suscripcion: 'sub_1',
      elegidos: ['sv1'],
    })
    expect(mockAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'PLAN_DOWNGRADE_SCHEDULED' }))
    expect(out.ok).toBe(true)
  })

  it('confirm:true forwards the owner reason and audits it', async () => {
    await call('downgrade_venue_to_free', {
      venueId: 'v1',
      keepStaffVenueIds: ['sv1'],
      reason: 'TOO_EXPENSIVE',
      comment: 'Caro',
      confirm: true,
    })
    expect(mockSchedule).toHaveBeenCalledWith('v1', ['sv1'], {
      reason: 'TOO_EXPENSIVE',
      comment: 'Caro',
      staffId: 's1',
      suscripcion: 'sub_1',
      elegidos: ['sv1'],
    })
    expect(mockAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ data: expect.objectContaining({ reason: 'TOO_EXPENSIVE', comment: 'Caro' }) }),
    )
  })
})
