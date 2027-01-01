/**
 * getVenuePlanTier controller — the minimal plan-tier gating signal endpoint
 * (GET /api/v1/dashboard/venues/:venueId/plan-tier).
 *
 * Why it exists (prod incident 2026-06-13): the dashboard FeatureGate reads `grandfathered`/tier to
 * decide whether to paywall, but GET /plan is guarded by billing:subscriptions:read (ADMIN/OWNER
 * only, and it returns price + Stripe ids). Sub-ADMIN staff (MANAGER/CASHIER/…) 403'd on it, lost the
 * signal, and were wrongly paywalled (a Mindform MANAGER blocked from editing inventory). This
 * endpoint surfaces ONLY { tier, grandfathered, exempt } from getVenuePlanInfo and is guarded by
 * features:read (held by every role) — no price, no Stripe ids leak.
 */
jest.mock('@/services/access/basePlan.service', () => ({
  getVenuePlanInfo: jest.fn(),
}))
const mockModuloPrendido = jest.fn()
jest.mock('@/services/modules/module.service', () => ({
  ...jest.requireActual('@/services/modules/module.service'),
  moduleService: { isModuleEnabled: (...a: unknown[]) => mockModuloPrendido(...a) },
}))
const mockBasicoActivo = jest.fn()
jest.mock('@/services/dashboard/planState.service', () => ({
  ...jest.requireActual('@/services/dashboard/planState.service'),
  basicPlanActive: (...a: unknown[]) => mockBasicoActivo(...a),
}))

import type { NextFunction, Request, Response } from 'express'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { getVenuePlanTier } from '@/controllers/dashboard/venue.dashboard.controller'

const mockGetVenuePlanInfo = getVenuePlanInfo as jest.Mock

function makeRes(): Response {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as unknown as Response
}

const makeReq = (venueId: string) => ({ params: { venueId } }) as unknown as Request<{ venueId: string }>

beforeEach(() => {
  jest.clearAllMocks()
  mockBasicoActivo.mockResolvedValue(false)
  mockModuloPrendido.mockResolvedValue(false)
})

describe('getVenuePlanTier controller', () => {
  it('returns ONLY the gating signal { tier, grandfathered, exempt } from getVenuePlanInfo', async () => {
    const plan = {
      tier: 'PREMIUM',
      grandfathered: false,
      exempt: false,
      grantedFeatureCodes: [],
      accessSchemaVersion: 1,
      accessObservedAt: '2026-09-27T10:00:00Z',
    }
    mockGetVenuePlanInfo.mockResolvedValue(plan)
    const res = makeRes()

    await getVenuePlanTier(makeReq('venue-1'), res, jest.fn() as unknown as NextFunction)

    expect(mockGetVenuePlanInfo).toHaveBeenCalledWith('venue-1')
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...plan, grantedFeatureCodes: [] } })
    // The response must NOT carry billing detail (price / Stripe ids) — that's GET /plan's job.
    const body = (res.json as jest.Mock).mock.calls[0][0]
    expect(body.data).not.toHaveProperty('price')
    expect(body.data).not.toHaveProperty('stripeSubscriptionId')
  })

  it('grandfathered venue → exempt:true surfaced (the legacy bypass sub-ADMIN roles can now read)', async () => {
    mockGetVenuePlanInfo.mockResolvedValue({ tier: 'FREE', grandfathered: true, exempt: true, grantedFeatureCodes: [] })
    const res = makeRes()

    await getVenuePlanTier(makeReq('mindform'), res, jest.fn() as unknown as NextFunction)

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { tier: 'FREE', grandfathered: true, exempt: true, grantedFeatureCodes: [] },
    })
  })

  it('forwards service errors to next() (never throws)', async () => {
    const err = new Error('boom')
    mockGetVenuePlanInfo.mockRejectedValue(err)
    const res = makeRes()
    const next = jest.fn() as unknown as NextFunction

    await getVenuePlanTier(makeReq('venue-1'), res, next)

    expect(next).toHaveBeenCalledWith(err)
    expect(res.status).not.toHaveBeenCalled()
  })

  it('🔴 lleva los CÓDIGOS de las funciones sueltas pagadas, para que un empleado no vea «contrátala» sobre algo ya pagado', async () => {
    mockGetVenuePlanInfo.mockResolvedValue({
      tier: 'FREE',
      grandfathered: false,
      exempt: false,
      grantedFeatureCodes: ['INVENTORY_TRACKING'],
    })
    const res = makeRes()

    await getVenuePlanTier(makeReq('venue-1'), res, jest.fn() as unknown as NextFunction)

    const body = (res.json as jest.Mock).mock.calls[0][0]
    expect(body.data.grantedFeatureCodes).toEqual(['INVENTORY_TRACKING'])
    expect(body.data).not.toHaveProperty('price')
  })

  // Plan Básico (full-testing 17-nov): el chip del negocio decía «Free» con un Básico vigente. El Básico no es un tier: el
  // aviso viaja aparte, sólo cuando es verdad, para que un dashboard viejo y las respuestas de siempre no cambien.
  it('🔴 Básico vigente → `basicPlanActive: true` (sin precio ni ids)', async () => {
    mockGetVenuePlanInfo.mockResolvedValue({ tier: 'FREE', grandfathered: false, exempt: false, grantedFeatureCodes: ['RESERVATIONS'] })
    mockBasicoActivo.mockResolvedValue(true)
    const res = makeRes()

    await getVenuePlanTier(makeReq('venue-1'), res, jest.fn() as unknown as NextFunction)

    expect(mockBasicoActivo).toHaveBeenCalledWith('venue-1')
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { tier: 'FREE', grandfathered: false, exempt: false, grantedFeatureCodes: ['RESERVATIONS'], basicPlanActive: true },
    })
  })

  it('sin Básico vigente → la respuesta de siempre, sin el campo', async () => {
    mockGetVenuePlanInfo.mockResolvedValue({ tier: 'FREE', grandfathered: false, exempt: false, grantedFeatureCodes: [] })
    const res = makeRes()

    await getVenuePlanTier(makeReq('venue-1'), res, jest.fn() as unknown as NextFunction)

    expect((res.json as jest.Mock).mock.calls[0][0].data).not.toHaveProperty('basicPlanActive')
  })

  // hz:8b989ab1:D2: Comisiones también se da por módulo (`venueHasCommissionsAccess`). El panel sólo lee esto y le ponía «Incluido en
  // Premium» a un negocio al que el SERVIDOR sí le contesta sus comisiones.
  describe('Comisiones dadas por módulo', () => {
    const codigosCon = async (plan: object) => {
      mockGetVenuePlanInfo.mockResolvedValue({ tier: 'FREE', grandfathered: false, exempt: false, grantedFeatureCodes: [], ...plan })
      const res = makeRes()
      await getVenuePlanTier(makeReq('venue-1'), res, jest.fn() as unknown as NextFunction)
      return (res.json as jest.Mock).mock.calls[0][0].data.grantedFeatureCodes
    }

    it('🔴 con el módulo prendido y sin plan que las traiga, salen en lo concedido (y nada más se agrega)', async () => {
      mockModuloPrendido.mockResolvedValue(true)
      expect(await codigosCon({ grantedFeatureCodes: ['CHATBOT', 'INVENTORY_TRACKING'] })).toEqual([
        'CHATBOT',
        'COMMISSIONS',
        'INVENTORY_TRACKING',
      ])
      expect(mockModuloPrendido).toHaveBeenCalledWith('venue-1', 'COMMISSIONS')
    })

    it('con el módulo apagado no se agregan', async () => {
      expect(await codigosCon({ grantedFeatureCodes: ['CHATBOT'] })).toEqual(['CHATBOT'])
    })

    it('si el plan ya las trae o el negocio está exento, ni se pregunta por el módulo', async () => {
      expect(await codigosCon({ grantedFeatureCodes: ['COMMISSIONS'] })).toEqual(['COMMISSIONS'])
      expect(await codigosCon({ exempt: true })).toEqual([])
      expect(mockModuloPrendido).not.toHaveBeenCalled()
    })
  })
})
