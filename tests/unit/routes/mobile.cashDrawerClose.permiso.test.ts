/**
 * hz:211a4ce9:D4 — el reintento de un cierre que el SERVIDOR ya guardó se confirma aunque la cajera ya no tenga el permiso. Corre la
 * cadena REAL de la ruta (`checkPermission` con los permisos de fábrica y el controlador `closeSession`); sólo la base y el servicio de
 * caja van simulados, como `mobile.cashDrawerPayOut.permiso.test.ts`.
 *
 * Caso: la CAJERA cierra, la respuesta se pierde, le quitan `payments:create` (aquí: rol VIEWER) y el POS reenvía con la MISMA llave.
 * Antes: 403 y ANDROID marcaba «rechazado» un cierre que sí existe. El gancho corre SÓLO en el camino del «no» (Codex D4 r3: un atajo
 * antes del permiso abría carreras para los cierres nuevos).
 */
const mockStaffVenueFindUnique = jest.fn()
const mockBuscar = jest.fn()
const mockConfirmar = jest.fn()
const mockCerrar = jest.fn()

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
  closeSession: (...a: unknown[]) => mockCerrar(...a),
}))
// hz:de3ca3e4:D1 (S3 y v4 r3 #2): la foto de hoy va al lado de `data`.
const FOTO = { id: null, nombre: 'Caja principal', ninguna: false, abierta: null, version: '9' }
jest.mock('@/services/shared/cajasAbiertasEnMemoria', () => ({
  ...jest.requireActual('@/services/shared/cajasAbiertasEnMemoria'),
  fotoDeHoy: async () => FOTO,
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { StaffRole } from '@prisma/client'
import mobileRouter from '@/routes/mobile.routes'
import { closeSession, esCierreYaGuardado } from '@/controllers/mobile/cash-drawer.mobile.controller'

const RUTA = '/venues/:venueId/cash-drawer/close'
const URL = '/api/v1/mobile/venues/v1/cash-drawer/close'
const REINTENTO = { sessionId: 'caja-1', status: 'CLOSED', closedAt: '2026-12-05T18:00:00.000Z', reintento: true }
const CUERPO = { sessionId: 'caja-1', localId: 'close-loc-1', actualAmount: 480, staffName: 'Cajera' }
const CAJA = { id: 'caja-1', status: 'CLOSED' }

const cadena = () => {
  const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === RUTA && l.route.methods.post)
  return capa.route.stack.map((rl: any) => rl.handle) as any[]
}
const permiso = () => cadena().find(h => h.requiredPermission === 'payments:create')

/** Corre la cadena desde el permiso hasta el controlador `closeSession` incluido (el JWT ya está en authContext). */
async function correr(role: StaffRole, body: object, activa = true) {
  mockStaffVenueFindUnique.mockResolvedValue({ role, active: activa, permissionSetId: null, permissionSet: null })
  const req: any = {
    method: 'POST',
    originalUrl: URL,
    params: { venueId: 'v1' },
    headers: {},
    body,
    authContext: { userId: 'u1', venueId: 'v1', role },
  }
  const out: { status: number; json?: any; error?: unknown } = { status: 200 }
  const res: any = { status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
  const handlers = cadena()
  for (const h of handlers.slice(handlers.indexOf(permiso()))) {
    let avanzo = false
    await h(req, res, (err?: unknown) => {
      if (err) out.error = err
      else avanzo = true
    })
    if (!avanzo) return out
  }
  return out
}

beforeEach(() => {
  jest.clearAllMocks()
  mockBuscar.mockResolvedValue(null)
  mockConfirmar.mockResolvedValue(REINTENTO)
  mockCerrar.mockResolvedValue({ id: 'caja-1', status: 'CLOSED' })
})

describe('POST /cash-drawer/close — reintento de un cierre ya guardado sin el permiso (D4)', () => {
  it('la ruta: token, permiso con el gancho del reintento, controlador (sin atajos antes del permiso)', () => {
    const h = cadena()
    expect(h).toHaveLength(3)
    expect(h[1].requiredPermission).toBe('payments:create')
    expect(h[1].reintentoYaAplicado).toBe(esCierreYaGuardado)
    expect(h[2]).toBe(closeSession)
  })

  it('🔴 sin el permiso, el reintento de SU cierre ya guardado → 200 de reintento (antes 403) y NO vuelve a cerrar', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.status).toBe(200)
    expect(out.json).toEqual({ success: true, data: REINTENTO, fotoDeLaCaja: FOTO, versionDeLaOperacion: '9' })
    expect(mockBuscar).toHaveBeenCalledWith('v1', 'caja-1', 'close-loc-1')
    expect(mockConfirmar).toHaveBeenCalledWith('v1', CAJA)
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('sin el permiso y la llave NO cerró esta caja → el 403 de siempre, sin cerrar', async () => {
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.status).toBe(403)
    expect(out.json).toMatchObject({ required: 'payments:create' })
    expect(mockConfirmar).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('🔴 CON el permiso → ni siquiera pregunta por la llave: el cierre de siempre (Codex r3: sin carreras para un cierre nuevo)', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.CASHIER, CUERPO)
    expect(out.status).toBe(200)
    expect(mockBuscar).not.toHaveBeenCalled()
    expect(mockConfirmar).not.toHaveBeenCalled()
    expect(mockCerrar).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v1', sessionId: 'caja-1', localId: 'close-loc-1' }))
  })

  it('🔴 dada de BAJA de la sucursal (sesión viva) → el 403 de acceso: ni pregunta por la llave', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    const out = await correr(StaffRole.CASHIER, CUERPO, false)
    expect(out.status).toBe(403)
    expect(out.json).toMatchObject({ message: 'No access to this venue' })
    expect(mockBuscar).not.toHaveBeenCalled()
  })

  it('sin el permiso y un cuerpo que closeSession rechazaría (sin importe, negativo, sin llave o sin caja) → 403, no pregunta', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    for (const body of [
      { sessionId: 'caja-1', localId: 'close-loc-1' },
      { ...CUERPO, actualAmount: -1 },
      { ...CUERPO, actualAmount: 'abc' },
      {
        ...CUERPO,
        actualAmount: {
          valueOf: () => {
            throw new TypeError('x')
          },
        },
      },
      { actualAmount: 480 },
      { sessionId: 'caja-1', actualAmount: 480 },
      { localId: 'close-loc-1', actualAmount: 480 },
      { sessionId: 'caja-1', localId: '   ', actualAmount: 480 },
    ]) {
      const out = await correr(StaffRole.VIEWER, body)
      expect(out.status).toBe(403)
    }
    expect(mockBuscar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r4 #1: si falla la LECTURA de la llave → 500 «no se pudo verificar» (el POS reintenta), nunca un 403 que lo daría por rechazado', async () => {
    mockBuscar.mockRejectedValue(new Error('db caída'))
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(out.status).toBe(500)
    expect(out.json).toMatchObject({ message: 'Failed to verify permissions' })
    expect(mockConfirmar).not.toHaveBeenCalled()
    expect(mockCerrar).not.toHaveBeenCalled()
  })

  it('el turno de ese cierre todavía se está cerrando → next(error) (el 500 de siempre, el POS reintenta)', async () => {
    mockBuscar.mockResolvedValue(CAJA)
    mockConfirmar.mockRejectedValue(new Error('El turno de esta caja todavía se está cerrando'))
    const out = await correr(StaffRole.VIEWER, CUERPO)
    expect(String(out.error)).toContain('todavía se está cerrando')
  })

  it('regresión: el pay-out conserva su atajo propio y sus dos permisos (este cambio no lo toca)', () => {
    const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === '/venues/:venueId/cash-drawer/pay-out')
    const permisos = capa.route.stack.map((rl: any) => rl.handle.requiredPermission).filter(Boolean)
    expect(permisos).toEqual(['payments:create', 'cash-drawer:pay-out'])
  })
})
