/**
 * hz:211a4ce9:D4 — el reintento de un cierre que el SERVIDOR ya guardó se confirma ANTES del permiso de la ruta. Corre el
 * `checkPermission` REAL con los permisos de fábrica (sólo la base va simulada), como `mobile.cashDrawerPayOut.permiso.test.ts`.
 *
 * Caso: la CAJERA cierra, la respuesta se pierde, le quitan el permiso de cobrar/cerrar (aquí: rol VIEWER, sin `payments:create`)
 * y el POS reenvía con la MISMA llave. Antes: 403 y ANDROID marcaba «rechazado» un cierre que sí existe.
 */
const mockStaffVenueFindUnique = jest.fn()
const mockBuscar = jest.fn()
const mockConfirmar = jest.fn()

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
  cierrePropioYaGuardado: (...a: unknown[]) => mockBuscar(...a),
  confirmarReintentoDelCierre: (...a: unknown[]) => mockConfirmar(...a),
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
async function correr(role: StaffRole, body: object, tokenVenueId = 'v1', activa = true) {
  mockStaffVenueFindUnique.mockResolvedValue({ role, active: activa, permissionSetId: null, permissionSet: null })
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
const CAJA = { id: 'caja-1', status: 'CLOSED' }

beforeEach(() => {
  jest.clearAllMocks()
  mockBuscar.mockResolvedValue(null)
  mockConfirmar.mockResolvedValue(REINTENTO)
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
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.llego).toBe(false)
    expect(out.status).toBeUndefined() // res.json sin status = 200
    expect(out.json).toEqual({ success: true, data: REINTENTO })
    expect(mockBuscar).toHaveBeenCalledWith('v1', 'caja-1', 'close-loc-1')
    expect(mockConfirmar).toHaveBeenCalledWith('v1', CAJA)
  })

  it('sin el permiso y la llave NO cerró esta caja → el 403 de siempre', async () => {
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.llego).toBe(false)
    expect(out.status).toBe(403)
    expect(mockBuscar).toHaveBeenCalledWith('v1', 'caja-1', 'close-loc-1')
    expect(mockConfirmar).not.toHaveBeenCalled()
  })

  it('token de OTRO negocio que el de la URL → ni siquiera busca: sigue al permiso', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.VIEWER, CUERPO, 'otro-venue')
    expect(mockBuscar).not.toHaveBeenCalled()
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
    expect(mockBuscar).not.toHaveBeenCalled()
  })

  it('regresión: con el permiso y sin cierre previo, llega al controlador como siempre', async () => {
    const out = await correr(StaffRole.CASHIER, CUERPO)
    expect(out.llego).toBe(true)
  })

  it('🔴 Codex r1 #1: la dieron de BAJA de la sucursal (sesión viva) → no confirma nada: el 403 de siempre', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.CASHIER, CUERPO, 'v1', false)
    expect(out.status).toBe(403)
    expect(out.json).toMatchObject({ message: 'No access to this venue' })
    expect(mockBuscar).not.toHaveBeenCalled()
    expect(mockConfirmar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r1 #2: sin actualAmount → no toma el atajo: con permiso llega al controlador (su 400 de siempre)', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.CASHIER, { sessionId: 'caja-1', localId: 'close-loc-1' })
    expect(out.llego).toBe(true)
    expect(mockBuscar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r2 #2: importe negativo → no toma el atajo (con permiso, el 400 de siempre de closeSession)', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.CASHIER, { ...CUERPO, actualAmount: -1 })
    expect(out.llego).toBe(true)
    expect(mockBuscar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r2 #1: el permiso se lee DESPUÉS de buscar la llave (no reusa la lectura del atajo)', async () => {
    const orden: string[] = []
    mockBuscar.mockImplementation(async () => (orden.push('buscar'), null))
    mockStaffVenueFindUnique.mockImplementation(
      async () => (orden.push('acceso'), { role: StaffRole.CASHIER, active: true, permissionSetId: null, permissionSet: null }),
    )
    const req: any = {
      method: 'POST',
      originalUrl: URL,
      params: { venueId: 'v1' },
      headers: {},
      body: CUERPO,
      authContext: { userId: 'u1', venueId: 'v1', role: StaffRole.CASHIER },
    }
    const res: any = { status: () => res, json: () => res }
    const h = cadena()
    const desde = h.indexOf(devolverCierreYaRegistrado)
    for (const paso of h.slice(desde, desde + 2)) await paso(req, res, () => {})
    expect(orden).toEqual(['acceso', 'buscar', 'acceso'])
  })

  it('🔴 Codex r1 #3: si falla la LECTURA, sigue al permiso (sin permiso: el 403 de siempre, no un 500)', async () => {
    mockBuscar.mockRejectedValue(new Error('db caída'))
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.status).toBe(403)
    expect(mockConfirmar).not.toHaveBeenCalled()
  })

  it('el turno de ese cierre todavía se está cerrando → el error va a next(error) (el 500 de siempre, el POS reintenta)', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    mockConfirmar.mockRejectedValue(new Error('El turno de esta caja todavía se está cerrando'))
    await expect(correr(StaffRole.VIEWER, CUERPO)).rejects.toThrow('todavía se está cerrando')
  })
})
