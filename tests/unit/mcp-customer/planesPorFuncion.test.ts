/**
 * Planes editables F2 (Task 14): los textos del MCP no dicen el plan «a mano»; lo calculan con la vigente. Un reparto roto o ausente
 * nunca tumba la llamada de un cliente (cae al texto de siempre).
 */
import { planGateMessage } from '@/mcp/planGate'
import { registerPromotionTools } from '@/mcp/tools/promotions'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { registerSalesTools } from '@/mcp/tools/sales'
import { registerFeatureTools } from '@/mcp/tools/features'
import { REPARTO_V1, type RepartoDePlanes } from '@/services/access/repartoDePlanes'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'
import type { McpScope } from '@/mcp/scope'

const mockAcceso = jest.fn()
jest.mock('@/services/access/basePlan.service', () => ({
  venueHasFeatureAccess: (...a: unknown[]) => mockAcceso(...(a as [])),
  venuesWithFeatureAccess: jest.fn(async () => []),
  getVenuePlanInfo: jest.fn(),
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartoDeLaVigente: jest.fn(), repartosPublicados: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))

const reparto = (r: Partial<RepartoDePlanes>): RepartoDePlanes => ({ ...REPARTO_V1, ...r })
const sin = (code: string, tier: 'PRO' | 'PREMIUM' | 'FREE') => REPARTO_V1[tier].filter(c => c !== code)
const vigente = repartoDeLaVigente as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockAcceso.mockResolvedValue(false)
})

describe('planGateMessage con la vigente', () => {
  it('función que ya ningún plan trae: lo dice y no sugiere subir de plan', async () => {
    vigente.mockResolvedValue(reparto({ PRO: sin('PROMOTIONS', 'PRO'), PREMIUM: sin('PROMOTIONS', 'PREMIUM') }))
    const msg = (await planGateMessage('v1', 'PROMOTIONS', 'Las promociones'))!
    expect(msg).toMatch(/ya no se incluye en los planes/)
    expect(msg).not.toMatch(/subir/i)
  })

  it('función que la vigente mete a Gratis: no dice «PRO»', async () => {
    vigente.mockResolvedValue(reparto({ FREE: [...REPARTO_V1.FREE, 'RESERVATIONS'] }))
    const msg = (await planGateMessage('v1', 'RESERVATIONS', 'Las reservaciones'))!
    expect(msg).not.toMatch(/\bpro\b/i)
    expect(msg).not.toMatch(/subir/i)
  })

  it('función que la vigente pone en Premium: nombra Premium', async () => {
    vigente.mockResolvedValue(reparto({ PRO: sin('PROMOTIONS', 'PRO') }))
    expect(await planGateMessage('v1', 'PROMOTIONS', 'Las promociones')).toMatch(/Premium/)
  })

  it('si la vigente no se puede leer, cae al texto de siempre', async () => {
    vigente.mockRejectedValue(new Error('boom'))
    expect(await planGateMessage('v1', 'PROMOTIONS', 'Las promociones')).toMatch(/subir de plan/)
  })

  it('un código que el editor no mueve conserva el texto de siempre', async () => {
    vigente.mockResolvedValue(reparto({}))
    expect(await planGateMessage('v1', 'CODIGO_QUE_NO_EXISTE', 'Algo')).toMatch(/subir de plan/)
  })

  it('con acceso no dice nada', async () => {
    mockAcceso.mockResolvedValue(true)
    expect(await planGateMessage('v1', 'PROMOTIONS', 'Las promociones')).toBeNull()
  })

  // hz:e81bf885:D5 — cada tool pasa su sujeto («Las promociones», «La DIOT», «Registrar merma»): la frase no puede concordar con él.
  it('la negativa concuerda con un sujeto femenino o plural (plan que la trae)', async () => {
    vigente.mockResolvedValue(reparto({ PRO: sin('PROMOTIONS', 'PRO') }))
    expect(await planGateMessage('v1', 'PROMOTIONS', 'Las promociones')).toBe(
      'Las promociones: el plan actual de este local no incluye esta función (requiere PROMOTIONS, que trae el plan Premium). El dueño puede subir de plan en el dashboard (Configuración → Plan).',
    )
  })

  it('la negativa concuerda cuando la vigente la mete a Gratis', async () => {
    vigente.mockResolvedValue(reparto({ FREE: [...REPARTO_V1.FREE, 'RESERVATIONS'] }))
    expect(await planGateMessage('v1', 'RESERVATIONS', 'Las reservaciones')).toBe(
      'Las reservaciones: esta función no está disponible en este local (requiere RESERVATIONS).',
    )
  })

  it('la negativa concuerda con un código que el editor no mueve', async () => {
    vigente.mockResolvedValue(reparto({}))
    expect(await planGateMessage('v1', 'CODIGO_QUE_NO_EXISTE', 'Las cuentas por pagar')).toBe(
      'Las cuentas por pagar: el plan actual de este local no incluye esta función (requiere CODIGO_QUE_NO_EXISTE). El dueño puede subir de plan en el dashboard (Configuración → Plan).',
    )
  })
})

type Handler = (a: Record<string, unknown>, e?: unknown) => Promise<{ content: Array<{ text: string }> }>
function capturar(registrar: (server: never, scope: McpScope) => void) {
  const handlers = new Map<string, Handler>()
  const descripciones = new Map<string, string>()
  const server = {
    tool: (...a: unknown[]) => {
      handlers.set(a[0] as string, a[a.length - 1] as Handler)
      descripciones.set(a[0] as string, a[1] as string)
    },
  }
  registrar(server as never, { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope)
  return { handlers, descripciones }
}

describe('las tools con la vigente', () => {
  it('con PROMOTIONS en ningún plan, list_promotions rechaza sin sugerir subir de plan', async () => {
    vigente.mockResolvedValue(reparto({ PRO: sin('PROMOTIONS', 'PRO'), PREMIUM: sin('PROMOTIONS', 'PREMIUM') }))
    const { handlers } = capturar(registerPromotionTools as never)
    const r = JSON.parse((await handlers.get('list_promotions')!({ venueId: 'v1' })).content[0].text)
    expect(r).toMatchObject({ ok: false, planRequired: true })
    expect(r.error).toMatch(/ya no se incluye en los planes/)
    expect(r.error).not.toMatch(/subir/i)
  })

  it('con RESERVATIONS en Gratis, el rechazo de una tool de reservaciones no dice PRO', async () => {
    vigente.mockResolvedValue(reparto({ FREE: [...REPARTO_V1.FREE, 'RESERVATIONS'] }))
    const { handlers } = capturar(registerReservationTools as never)
    const r = JSON.parse((await handlers.get('reservation_settings')!({ venueId: 'v1' })).content[0].text)
    expect(r.planRequired).toBe(true)
    expect(r.error).not.toMatch(/\bpro\b/i)
  })

  it('ninguna descripción estática de reservaciones, ventas o promociones dice «PRO feature (CÓDIGO)» a mano', () => {
    for (const registrar of [registerReservationTools, registerSalesTools, registerPromotionTools]) {
      const { descripciones } = capturar(registrar as never)
      for (const [nombre, d] of descripciones)
        expect({ nombre, d }).toEqual({ nombre, d: expect.not.stringMatching(/(PRO|PREMIUM) feature \(/) })
    }
  })

  it('feature_catalog trae el plan mínimo de la vigente y pagina igual', async () => {
    vigente.mockResolvedValue(reparto({ FREE: [...REPARTO_V1.FREE, 'RESERVATIONS'] }))
    const { handlers } = capturar(registerFeatureTools as never)
    const r = JSON.parse((await handlers.get('feature_catalog')!({ q: 'reservas y citas', page: 1, pageSize: 50 })).content[0].text)
    const item = r.items.find((i: { featureCode: string | null }) => i.featureCode === 'RESERVATIONS')
    expect(item.minimumTier).toBe('FREE')
    expect(r).toMatchObject({ page: 1, pageSize: 50 })
    expect(r.totalPages).toBe(Math.ceil(r.total / 50))
  })

  it('planes libres (B4): venue_entitlements dice cuál es el plan de la sucursal cuando `tier` es sólo para apps anteriores', () => {
    const { descripciones } = capturar(registerFeatureTools as never)
    expect(descripciones.get('venue_entitlements')).toContain('Si viene planName, ése es su plan')
  })
})
