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
}))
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
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v?: string) => ({ venueId: { in: [v ?? 'v1'] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    product: { findMany: (...a: unknown[]) => mockProductFindMany(...(a as [])) },
    venue: { findUnique: (...a: unknown[]) => mockVenueFindUnique(...a) },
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
    mockVenueFindUnique.mockReset().mockResolvedValue({ conContratosNuevos: false })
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
    const cobroDelBasico = { tipo: 'SUSCRIPCION', id: 'c_basico', revision: 3, planId: 'BASICO_2', estado: 'AL_DIA' }
    beforeEach(() => {
      mockVenueFindUnique.mockResolvedValue({ conContratosNuevos: true })
      mockEstado.mockResolvedValue({ manda: basico, obligacion: cobroDelBasico })
    })

    it('Codex r1 #3: con una cortesía Premium encima de su Básico con tarjeta, se deja de cobrar el Básico', async () => {
      const premium = { fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'l_premium', planId: 'PREMIUM_2', planName: 'Premium' }
      mockEstado.mockResolvedValue({ manda: { ...premium, finDeCobertura: basico.finDeCobertura }, obligacion: cobroDelBasico })
      mockVigente.mockResolvedValue({ definition: { schemaVersion: 2, planes: [{ id: 'BASICO_2', displayName: 'Básico' }] } })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
      expect(out.change).toMatchObject({ from: 'Básico' })
      expect(out.message).toMatch(/dejará de cobrar el plan Básico/)
    })

    it('Codex r1 #3: sin cobro automático (prueba, prepago, cortesía) no hay nada que quitar ni que auditar', async () => {
      mockEstado.mockResolvedValue({ manda: { ...basico, fuente: 'LOCAL', tipo: 'PREPAGO' }, obligacion: null })
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [], confirm: true }))
      expect(out).toMatchObject({ ok: true, nothingToCancel: true })
      expect(out.message).toMatch(/no tiene un cobro automático que quitar/)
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

    it('sin confirm: la vista previa nombra SU plan y su fecha; no programa nada', async () => {
      const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
      expect(out.requiresConfirmation).toBe(true)
      expect(out.change).toMatchObject({ from: 'Básico', to: 'FREE (al terminar lo pagado)' })
      expect(out.message).toMatch(/dejará de cobrar el plan Básico/)
      expect(out.message).toMatch(/2026-12-31/)
      expect(out.message).toMatch(/Volver a activarlas/)
      expect(mockQuitarTarjeta).not.toHaveBeenCalled()
      expect(mockSchedule).not.toHaveBeenCalled()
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
      mockVigente.mockResolvedValue({ definition: { schemaVersion: 2, planes: [{ id: 'BASICO_2', displayName: 'Básico' }] } })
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

  it('without confirm → preview, does NOT schedule the downgrade', async () => {
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: ['sv1', 'sv2'] }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.change).toMatchObject({ from: 'PRO', keepUsers: 2 })
    expect(out.message).toMatch(/AGENDAR/)
    expect(mockSchedule).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  // An empty list (allowed only at/under the cap) keeps today's team; whoever no longer fits when the plan ends is
  // deactivated automatically in Shopify's order. The preview must say THAT, not "el resto se DESACTIVA".
  it('empty keep list → the preview explains the automatic order, not a blanket deactivation', async () => {
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: [] }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toMatch(/se desactivan solos/)
    expect(out.message).toMatch(/invitaciones pendientes/)
    expect(out.message).not.toMatch(/el resto se DESACTIVA/)
  })

  it('confirm:true → schedules the downgrade and audits', async () => {
    const out = parse(await call('downgrade_venue_to_free', { venueId: 'v1', keepStaffVenueIds: ['sv1'], confirm: true }))
    expect(mockSchedule).toHaveBeenCalledWith('v1', ['sv1'], { reason: undefined, comment: undefined, staffId: 's1' })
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
    expect(mockSchedule).toHaveBeenCalledWith('v1', ['sv1'], { reason: 'TOO_EXPENSIVE', comment: 'Caro', staffId: 's1' })
    expect(mockAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ data: expect.objectContaining({ reason: 'TOO_EXPENSIVE', comment: 'Caro' }) }),
    )
  })
})
