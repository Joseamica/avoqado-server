/**
 * hz:211a4ce9:D4 — el reintento de un cierre que el SERVIDOR ya guardó se confirma ANTES del permiso de la ruta. Corre el
 * `checkPermission` REAL con los permisos de fábrica (sólo la base va simulada), como `mobile.cashDrawerPayOut.permiso.test.ts`.
 *
 * Caso: la CAJERA cierra, la respuesta se pierde, le quitan el permiso de cobrar/cerrar (aquí: rol VIEWER, sin `payments:create`)
 * y el POS reenvía con la MISMA llave. Antes: 403 y ANDROID marcaba «rechazado» un cierre que sí existe.
 */
const mockStaffVenueFindUnique = jest.fn()
const mockReintento = jest.fn()

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: { findFirst: async () => null, findUnique: (...a: unknown[]) => mockStaffVenueFindUnique(...a) },
    venue: { findUnique: async () => null },
    staffOrganization: { findUnique: async () => null, findFirst: async () => null },
    venueRolePermission: { findUnique: async () => null },
  },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(),
}))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  consumePermissionOverride: jest.fn(async () => null),
  isManagerPinOverrideEnabled: async () => true,
}))
jest.mock('@/services/mobile/cash-drawer.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/cash-drawer.mobile.service'),
  reintentoDelMismoCierre: (...a: unknown[]) => mockReintento(...a),
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'
import { closeSession, devolverCierreYaRegistrado } from '@/controllers/mobile/cash-drawer.mobile.controller'

const RUTA = '/venues/:venueId/cash-drawer/close'
const URL = '/api/v1/mobile/venues/v1/cash-drawer/close'
const REINTENTO = { sessionId: 'caja-1', status: 'CLOSED', closedAt: '2026-12-05T18:00:00.000Z', reintento: true }

const cadena = () => {
  const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === RUTA && l.route.methods.post)
  return capa.route.stack.map((rl: any) => rl.handle) as any[]
}

/** Corre la cadena desde el atajo hasta antes del controlador final (el JWT ya está en authContext). */
async function correr(role: StaffRole, body: object, tokenVenueId = 'v1') {
  mockStaffVenueFindUnique.mockResolvedValue({ role, active: true, permissionSetId: null, permissionSet: null })
  const req: any = {
    method: 'POST',
    originalUrl: URL,
    params: { venueId: 'v1' },
    headers: {},
    body,
    authContext: { userId: 'u1', venueId: tokenVenueId, role },
  }
  const out: { status?: number; json?: any; llego: boolean } = { llego: false }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
  const handlers = cadena()
  const pasos = handlers.slice(handlers.indexOf(devolverCierreYaRegistrado), handlers.length - 1)
  for (const h of pasos) {
    let avanzo = false
    await h(req, res, (err?: unknown) => {
      if (err) throw err
      avanzo = true
    })
    if (!avanzo) return out
  }
  out.llego = true
  return out
}

const CUERPO = { sessionId: 'caja-1', localId: 'close-loc-1', actualAmount: 480, staffName: 'Cajera' }

beforeEach(() => {
  jest.clearAllMocks()
  mockReintento.mockResolvedValue(null)
})

describe('POST /cash-drawer/close — reintento de un cierre ya guardado sin el permiso (D4)', () => {
  it('orden de la cadena: token, atajo del reintento, permiso, controlador', () => {
    const h = cadena()
    const i = (f: unknown) => h.indexOf(f)
    expect(i(devolverCierreYaRegistrado)).toBeGreaterThan(0)
    expect(h[i(devolverCierreYaRegistrado) + 1].requiredPermission).toBe('payments:create')
    expect(h[h.length - 1]).toBe(closeSession)
  })

  it('🔴 sin el permiso, el reintento de SU cierre ya guardado → 200 de reintento (antes 403)', async () => {
    mockReintento.mockResolvedValue(REINTENTO)
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.llego).toBe(false)
    expect(out.status).toBeUndefined() // res.json sin status = 200
    expect(out.json).toEqual({ success: true, data: REINTENTO })
    expect(mockReintento).toHaveBeenCalledWith('v1', 'caja-1', 'close-loc-1')
  })

  it('sin el permiso y la llave NO cerró esta caja → el 403 de siempre', async () => {
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.llego).toBe(false)
    expect(out.status).toBe(403)
    expect(mockReintento).toHaveBeenCalledWith('v1', 'caja-1', 'close-loc-1')
  })

  it('token de OTRO negocio que el de la URL → ni siquiera busca: sigue al permiso', async () => {
    mockReintento.mockResolvedValue(REINTENTO)
    const out = await correr(StaffRole.VIEWER, CUERPO, 'otro-venue')
    expect(mockReintento).not.toHaveBeenCalled()
    expect(out.status).toBe(403)
  })

  it('sin llave o sin caja (apps viejas) → no busca y sigue la cadena normal', async () => {
    for (const body of [
      { actualAmount: 480 },
      { sessionId: 'caja-1', actualAmount: 480 },
      { localId: 'close-loc-1', actualAmount: 480 },
      { sessionId: 'caja-1', localId: '   ', actualAmount: 480 },
    ]) {
      const out = await correr(StaffRole.CASHIER, body)
      expect(out.llego).toBe(true)
    }
    expect(mockReintento).not.toHaveBeenCalled()
  })

  it('regresión: con el permiso y sin cierre previo, llega al controlador como siempre', async () => {
    const out = await correr(StaffRole.CASHIER, CUERPO)
    expect(out.llego).toBe(true)
  })

  it('un error de la base en el atajo va a next(error), no se traga', async () => {
    mockReintento.mockRejectedValue(new Error('db caída'))
    const h = devolverCierreYaRegistrado
    const next = jest.fn()
    await h({ params: { venueId: 'v1' }, body: CUERPO, authContext: { venueId: 'v1' } } as any, {} as any, next)
    expect(next).toHaveBeenCalledWith(expect.any(Error))
  })
})
