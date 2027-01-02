import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

/**
 * 🔴 Quién LEE lo de toda la cadena por la dirección de SU sucursal (hz:172a60d9:D1).
 *
 * `/venues/:venueId/stores-analysis/*` sólo pedía ser empleado de una sucursal con marca blanca: un mesero leía ventas, cierre, asistencia,
 * metas y personal de TODAS las tiendas. Ahora lee supervisor o más, como en la otra puerta (`lecturasDeLaOrganizacion`).
 *
 * La regla del supervisor es la REAL; se simulan la autenticación, el candado de marca blanca (sólo prueba membresía y módulo), la base y los
 * servicios que leen.
 */

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = JSON.parse(req.headers['x-test-auth-context'] as string)
    next()
  },
}))
jest.mock('@/middlewares/verifyAccess.middleware', () => ({
  // Cada candado recuerda qué permiso pide, para que la guardia lo lea en la ruta.
  verifyAccess: (opciones: any) =>
    Object.assign(
      (req: any, _res: Response, next: NextFunction) => {
        req.access = { role: req.authContext?.role, userId: req.authContext?.userId }
        next()
      },
      { permiso: opciones?.permission },
    ),
}))

const mockLeyo = jest.fn()
// Un servicio entero sin escribir sus nombres: una lectura nueva también queda cubierta.
const mockServicio = () =>
  new Proxy({ __esModule: true } as any, { get: (t, k) => (k in t ? t[k] : async () => (mockLeyo(String(k)), { rows: [], total: 0 })) })
jest.mock('@/services/organization-dashboard/organizationDashboard.service', () => ({ organizationDashboardService: mockServicio() }))
jest.mock('@/services/command-center/commandCenter.service', () => ({ commandCenterService: mockServicio() }))
jest.mock('@/services/dashboard/commission/sales-goal.service', () => mockServicio())

import storesAnalysisRouter from '@/routes/dashboard/storesAnalysis.routes'

const ORG = 'org-a'
const BASE = '/dashboard/venues/suc-1/stores-analysis'

/** Fichas de sucursal (`StaffVenue`) y de organización (`StaffOrganization`), todas activas. */
const SUCURSAL: Record<string, { org: string; role: string }> = {
  cajera: { org: ORG, role: 'CASHIER' },
  mesero: { org: ORG, role: 'WAITER' }, // los promotores de una marca blanca también son WAITER
  hostess: { org: ORG, role: 'HOST' },
  cocina: { org: ORG, role: 'KITCHEN' },
  contador: { org: ORG, role: 'VIEWER' },
  gerente: { org: ORG, role: 'MANAGER' },
  admin: { org: ORG, role: 'ADMIN' },
  'duena-de-sucursal': { org: ORG, role: 'OWNER' },
  'gerente-de-otra': { org: 'org-b', role: 'MANAGER' },
  super: { org: 'plataforma', role: 'SUPERADMIN' },
}
const ORGANIZACION: Record<string, string> = { dueno: 'OWNER' } // sólo tiene la ficha de la organización
const caeEn = (filtro: any, rol: string) => filtro === undefined || filtro === rol || !!filtro?.in?.includes(rol)

const app = express()
app.use(express.json())
app.use('/dashboard/venues/:venueId/stores-analysis', storesAnalysisRouter)
app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ message: error.message })
})

const sesion = (userId: string, extra: object = {}) => ({
  userId,
  orgId: ORG,
  venueId: 'suc-1',
  role: SUCURSAL[userId]?.role ?? 'OWNER',
  ...extra,
})
const verComo = (role: string) => sesion('super', { role, realUserId: 'super', isImpersonating: true, impersonation: { mode: 'role' } })
const FECHAS = '?startDate=2026-12-01&endDate=2026-12-02'
const pedir = (ruta: string, como: object) =>
  request(app)
    .get(BASE + ruta + FECHAS)
    .set('x-test-auth-context', JSON.stringify(como))

const capas = (storesAnalysisRouter as any).stack as any[]
/** Todas las GET del archivo, con sus parámetros ya llenos. */
const todas: string[] = capas.filter(c => c.route?.methods.get).map(c => c.route.path.replace(/:\w+/g, 'x1'))
/** Éstas ya pedían dueño: las metas por su permiso y las demás por su propio candado (`storesAnalysis.orgDefaults.verifyAccessReal`). */
const DEL_DUENO = ['/org-goals', '/org-attendance-config', '/org-tpv-defaults', '/org-tpv-defaults/stats']
const DE_SUPERVISOR = todas.filter(ruta => !DEL_DUENO.includes(ruta))

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'suc-1', organizationId: ORG, timezone: 'America/Mexico_City' } as any)
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findFirst.mockImplementation((async ({ where }: any) => {
    const ficha = SUCURSAL[where.staffId]
    return ficha && caeEn(where.role, ficha.role) && caeEn(where.venue?.organizationId, ficha.org) ? { id: 'sv', role: ficha.role } : null
  }) as any)
  prismaMock.staffOrganization.findFirst.mockImplementation((async ({ where }: any) => {
    const rol = where.organizationId === ORG && ORGANIZACION[where.staffId]
    return rol && caeEn(where.role, rol) ? { id: 'so' } : null
  }) as any)
})

describe('guardia: ninguna lectura de la cadena queda abierta a cualquier empleado', () => {
  it('encuentra las rutas del archivo', () => {
    expect(DE_SUPERVISOR.length).toBeGreaterThanOrEqual(23)
    expect(todas).toEqual(expect.arrayContaining(DEL_DUENO))
  })

  it('🔴 y nada entra por donde esta lista no mira: un sub-router o un `router.all` nuevo se revisa a mano', () => {
    expect(capas.filter(c => !c.route || c.route.methods._all)).toEqual([])
  })

  it.each(DE_SUPERVISOR)('🔴 GET %s: un mesero recibe 403 en español y no se lee nada', async ruta => {
    const res = await pedir(ruta, sesion('mesero'))
    expect([res.status, res.body.error, res.body.message]).toEqual([403, 'insufficient_role', 'Se requiere rol de supervisor o superior'])
    expect(mockLeyo).not.toHaveBeenCalled()
  })

  it.each(DEL_DUENO)('🔴 GET %s: sigue pidiendo dueño en su propio candado', ruta => {
    const candados = capas.find(c => c.route?.methods.get && c.route.path === ruta).route.stack.map((c: any) => c.handle)
    if (ruta === '/org-goals') expect(candados.map((c: any) => c.permiso)).toContain('goals:org-manage')
    else expect(candados.map((c: any) => c.name)).toContain('soloLaDuenaDelNegocioLee')
  })
})

describe('quién lee y quién no', () => {
  it.each(['cajera', 'hostess', 'cocina', 'contador', 'gerente-de-otra'])('🔴 %s → 403', async quien => {
    expect((await pedir('/overview', sesion(quien))).status).toBe(403)
    expect(mockLeyo).not.toHaveBeenCalled()
  })

  it('🔴 el superadmin en «Ver como» mesero → 403, como el mesero', async () => {
    expect((await pedir('/overview', verComo('WAITER'))).status).toBe(403)
  })

  describe.each([
    ['el gerente', sesion('gerente')],
    ['el administrador', sesion('admin')],
    ['la dueña de su sucursal', sesion('duena-de-sucursal')],
    ['el dueño de la organización', sesion('dueno')],
    ['el superadmin', sesion('super')],
    ['el superadmin en «Ver como» gerente', verComo('MANAGER')],
  ])('%s', (_quien, como) => {
    it.each(DE_SUPERVISOR)('lee %s: nadie pierde lo que ya veía', async ruta => {
      const res = await pedir(ruta, como)
      expect(res.body.error).not.toBe('insufficient_role')
    })
  })

  it('el gerente sí recibe los datos', async () => {
    expect((await pedir('/overview', sesion('gerente'))).status).toBe(200)
    expect(mockLeyo).toHaveBeenCalledWith('getVisionGlobalSummary')
  })
})

it('🔴 «se bajó el reporte de ventas» sólo lo anota quien puede bajarlo', async () => {
  const anotar = (como: object) =>
    request(app)
      .post(`${BASE}/sales-export-audit`)
      .set('x-test-auth-context', JSON.stringify(como))
      .send({ format: 'csv', startDate: 'x', endDate: 'y', rowCount: 1 })
  expect((await anotar(sesion('mesero'))).body.error).toBe('insufficient_role')
  expect((await anotar(sesion('gerente'))).body.error).not.toBe('insufficient_role')
})
