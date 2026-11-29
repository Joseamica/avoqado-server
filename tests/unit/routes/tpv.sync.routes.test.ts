/**
 * POST /tpv/venues/:venueId/sync/intents — mounting audit (Plan B Task 3, 2026-07-27).
 *
 * The reducer that replays a POS's offline outbox already exists and is committed at
 * POST /mobile/venues/:venueId/sync/intents. The TPV is deliberately isolated to
 * /api/v1/tpv/* and must never call /mobile, so the SAME reducer has to be reachable
 * under /tpv too — via a re-exported controller (sync.tpv.controller.ts), not a copy.
 *
 * This file does static introspection of the REAL Express router stacks (both
 * tpv.routes.ts and mobile.routes.ts), the same technique as
 * tpv.tables.routes.permissions.test.ts — no mocked middleware, no supertest. It proves
 * three things that would otherwise fail silently:
 *
 *   1. The /tpv route resolves to the TPV controller, a thin wrapper that only drops the cash rounding fields and
 *      delegates to the /mobile controller (no copy of the reducer, so the namespaces cannot diverge).
 *   2. Ambas rutas llevan validateVenueAccess, así una sonda cross-tenant no
 *      alcanza el reducer.
 *   3. Ninguna ruta usa un permiso genérico para todo el batch: el controller
 *      resuelve el acceso y el reducer autoriza cada tipo con el permiso de su
 *      ruta online equivalente.
 */

import tpvRouter from '@/routes/tpv.routes'
import mobileRouter from '@/routes/mobile.routes'
import { validateVenueAccess } from '@/middlewares/validateVenueAccess.middleware'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { syncIntents as syncTpvHandler } from '@/controllers/tpv/sync.tpv.controller'
import { syncIntents as syncMobileHandler } from '@/controllers/mobile/sync.mobile.controller'

interface RouteInspection {
  handlers: any[]
  hasValidateVenueAccess: boolean
  hasAuthenticateToken: boolean
  permission?: string
  finalHandler: any
}

function inspectRoute(router: any, method: string, path: string): RouteInspection | undefined {
  for (const layer of router.stack ?? []) {
    if (!layer.route || layer.route.path !== path) continue
    const routeLayers: any[] = layer.route.stack ?? []
    if (!routeLayers.some(rl => rl.method === method)) continue

    const handlers = routeLayers.map(rl => rl.handle)
    const permissionLayer = routeLayers.find(rl => typeof (rl.handle as any)?.requiredPermission === 'string')

    return {
      handlers,
      hasValidateVenueAccess: handlers.includes(validateVenueAccess),
      hasAuthenticateToken: handlers.includes(authenticateTokenMiddleware),
      permission: (permissionLayer?.handle as any)?.requiredPermission,
      finalHandler: handlers[handlers.length - 1],
    }
  }
  return undefined
}

describe('sync/intents mounted under /tpv (Plan B Task 3)', () => {
  const TPV_PATH = '/venues/:venueId/sync/intents'
  const MOBILE_PATH = '/venues/:venueId/sync/intents'

  it('is registered under /tpv as POST /venues/:venueId/sync/intents', () => {
    const route = inspectRoute(tpvRouter, 'post', TPV_PATH)
    expect(route).toBeDefined()
  })

  // Redondeo de efectivo (Codex código r5 #2): /tpv ya no es la MISMA función, sino una envoltura que quita el redondeo del PAY_CASH
  // y delega en el controller de /mobile (sigue sin copia del reducer: lo pin-ea tests/unit/controllers/tpv/sync.tpv.controller.test.ts).
  it('/tpv uses its own controller wrapper and /mobile the mobile controller (no divergent copy of the reducer)', () => {
    const tpvRoute = inspectRoute(tpvRouter, 'post', TPV_PATH)!
    const mobileRoute = inspectRoute(mobileRouter, 'post', MOBILE_PATH)!

    expect(tpvRoute.finalHandler).toBe(syncTpvHandler)
    expect(mobileRoute.finalHandler).toBe(syncMobileHandler)
    expect(tpvRoute.finalHandler).not.toBe(mobileRoute.finalHandler)
  })

  it('/tpv carries authenticateTokenMiddleware + validateVenueAccess (tenant isolation)', () => {
    const route = inspectRoute(tpvRouter, 'post', TPV_PATH)!
    expect(route.hasAuthenticateToken).toBe(true)
    expect(route.hasValidateVenueAccess).toBe(true)
  })

  it('no usa un permiso genérico que autorice todos los tipos del batch', () => {
    const tpvRoute = inspectRoute(tpvRouter, 'post', TPV_PATH)!
    const mobileRoute = inspectRoute(mobileRouter, 'post', MOBILE_PATH)!

    expect(tpvRoute.permission).toBeUndefined()
    expect(mobileRoute.permission).toBeUndefined()
  })

  it('/tpv route has auth, validateVenueAccess y handler — no gate genérico', () => {
    const route = inspectRoute(tpvRouter, 'post', TPV_PATH)!
    expect(route.handlers).toHaveLength(3)
  })

  // REGRESSION — /mobile's own route must be untouched by this change (frozen contract).
  it('/mobile route is still registered and unaffected', () => {
    const route = inspectRoute(mobileRouter, 'post', MOBILE_PATH)
    expect(route).toBeDefined()
    expect(route!.hasValidateVenueAccess).toBe(true)
    expect(route!.permission).toBeUndefined()
  })
})
