import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

/**
 * 🔴 Quién LEE lo de toda la organización (hz:b18b3ed3:D1).
 *
 * Estas lecturas sólo pedían ser miembro (`checkOrgAccess`, `requireOrgStaff`): un mesero de UNA sucursal, con su sesión, leía por la
 * API ventas, cierre, comercios, terminales, existencias y teléfonos del personal de TODAS. Ahora lee quien abre la pantalla: el dueño;
 * y en las de promotores, también el gerente, donde está el inventario serializado.
 *
 * La autorización es la REAL; sólo se simulan la autenticación, la base y los servicios que leen.
 */

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = JSON.parse(req.headers['x-test-auth-context'] as string)
    next()
  },
}))

const mockLeyo = jest.fn()
// Un servicio entero sin escribir sus nombres: una lectura nueva también queda cubierta.
const mockServicio = () =>
  new Proxy({ __esModule: true } as any, { get: (t, k) => (k in t ? t[k] : async () => (mockLeyo(String(k)), { rows: [], staff: [] })) })
jest.mock('@/services/organization-dashboard/organizationDashboard.service', () => ({ organizationDashboardService: mockServicio() }))
jest.mock('@/services/organization-dashboard/orgTerminals.service', () => mockServicio())

import ajustesDeLaOrg from '@/routes/dashboard/organizationConfig.routes'
import panelDeLaOrg from '@/routes/dashboard/organizationDashboard.routes'

const ORG = 'org-a'
const BASE = `/dashboard/organizations/${ORG}`

/** Fichas de sucursal (`StaffVenue`) y de organización (`StaffOrganization`), todas activas. */
const SUCURSAL: Record<string, { org: string; role: string }> = {
  cajera: { org: ORG, role: 'CASHIER' },
  mesero: { org: ORG, role: 'WAITER' },
  hostess: { org: ORG, role: 'HOST' },
  contador: { org: ORG, role: 'VIEWER' },
  gerente: { org: ORG, role: 'MANAGER' },
  admin: { org: ORG, role: 'ADMIN' },
  'duena-vieja': { org: ORG, role: 'OWNER' }, // cuenta vieja: dueña de su sucursal, miembro de la org
  'gerente-de-otra': { org: 'org-b', role: 'MANAGER' },
  super: { org: 'plataforma', role: 'SUPERADMIN' },
}
const ORGANIZACION: Record<string, string> = {
  ...Object.fromEntries(['cajera', 'mesero', 'hostess', 'contador', 'gerente', 'admin', 'duena-vieja'].map(quien => [quien, 'MEMBER'])),
  dueno: 'OWNER', // sólo tiene la ficha de la organización
}
const caeEn = (filtro: any, rol: string) => filtro === undefined || filtro === rol || !!filtro?.in?.includes(rol)
let conModulo = true

const app = express()
app.use(BASE.replace(`/${ORG}`, ''), panelDeLaOrg)
app.use(BASE.replace(ORG, ':orgId'), ajustesDeLaOrg)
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
const verComo = (role: string, extra: object = {}) =>
  sesion('super', { role, realUserId: 'super', isImpersonating: true, impersonation: { mode: 'role' }, ...extra })
const pedir = (ruta: string, como: object) =>
  request(app)
    .get(BASE + ruta)
    .set('x-test-auth-context', JSON.stringify(como))

/** Todas las GET de un archivo de rutas, con sus parámetros ya llenos. */
const lecturas = (router: any, prefijo = ''): string[] =>
  router.stack
    .filter((capa: any) => capa.route?.methods.get)
    .map((capa: any) => capa.route.path.replace(prefijo, '').replace(/:\w+/g, 'x1'))

const DEL_DUENO = [
  '/vision-global',
  '/store-performance',
  '/anomalies',
  '/managers',
  '/managers/x1',
  '/staff/online',
  '/activity-feed',
  '/stock-summary',
  '/charts/revenue-vs-target',
  '/charts/volume-vs-target',
  '/insights/top-promoter',
  '/insights/worst-attendance',
  '/zones',
  '/terminals',
  '/terminals/app-versions',
  '/terminals/x1',
  '/merchant-accounts',
  '/reports/closing-report',
  '/reports/closing-report/export',
]
const DE_PROMOTORES = [
  '/staff/attendance',
  '/staff/x1/sales-trend',
  '/staff/x1/sales-mix',
  '/staff/x1/attendance-calendar',
  '/promoters',
  '/supervisors',
]

beforeEach(() => {
  jest.clearAllMocks()
  conModulo = true
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staff.findMany.mockImplementation((async () => (mockLeyo('personal'), [])) as any)
  prismaMock.terminal.findMany.mockImplementation((async () => (mockLeyo('terminales'), [])) as any)
  ;(prismaMock as any).zone = { findMany: async () => (mockLeyo('zonas'), []) } // la base simulada no trae esta tabla
  prismaMock.staffVenue.findFirst.mockImplementation((async ({ where }: any) => {
    const ficha = SUCURSAL[where.staffId]
    return ficha && caeEn(where.role, ficha.role) && caeEn(where.venue?.organizationId, ficha.org) ? { id: 'sv' } : null
  }) as any)
  prismaMock.staffOrganization.findFirst.mockImplementation((async ({ where }: any) => {
    const rol = where.organizationId === ORG && ORGANIZACION[where.staffId]
    return rol && caeEn(where.role, rol) ? { id: 'so' } : null
  }) as any)
  prismaMock.staffOrganization.findUnique.mockImplementation((async ({ where }: any) => {
    const { staffId, organizationId } = where.staffId_organizationId
    return organizationId === ORG && ORGANIZACION[staffId] ? { isActive: true, role: ORGANIZACION[staffId], leftAt: null } : null
  }) as any)
  prismaMock.organizationModule.findFirst.mockImplementation((async () => (conModulo ? { id: 'om' } : null)) as any)
  prismaMock.venueModule.count.mockResolvedValue(0)
})

describe('guardia: ninguna lectura de toda la organización queda abierta a cualquier empleado', () => {
  const todas = [...lecturas(panelDeLaOrg, '/:orgId'), ...lecturas(ajustesDeLaOrg)]

  it('encuentra las rutas de los dos archivos', () => {
    expect(todas.length).toBeGreaterThan(30)
    expect(todas).toEqual(expect.arrayContaining([...DEL_DUENO, ...DE_PROMOTORES]))
  })

  it('🔴 y nada entra por donde esta lista no mira: un sub-router o un `router.all` nuevo se revisa a mano', () => {
    const sinVer = [...(panelDeLaOrg as any).stack, ...(ajustesDeLaOrg as any).stack].filter(capa => !capa.route || capa.route.methods._all)
    // Lista exacta, no «¿se parece?»: un `use('/:orgId', …)` también acepta la dirección de los celulares.
    const celulares = express.Router().use('/:orgId/celulares-de-campo', express.Router()) as any
    expect(sinVer.map(capa => [capa.name, String(capa.regexp)])).toEqual(
      ['authenticateTokenMiddleware', 'checkOrgAccess', 'requireOrgManager', 'router'].map(puerta => [
        puerta,
        String(celulares.stack[0].regexp),
      ]),
    )
  })

  it.each(todas)('🔴 GET %s: un mesero recibe 403 y no se lee nada', async ruta => {
    const res = await pedir(ruta, sesion('mesero'))
    expect(res.status).toBe(403)
    expect(mockLeyo).not.toHaveBeenCalled()
  })
})

describe.each(DEL_DUENO)('GET %s · sólo el dueño', ruta => {
  it.each(['cajera', 'hostess', 'contador', 'gerente', 'admin'])('🔴 %s → 403 en español', async quien => {
    const res = await pedir(ruta, sesion(quien))
    expect([res.status, res.body.error]).toEqual([403, 'owner_required'])
    expect(res.body.message).toBe('Sólo el dueño del negocio puede ver esta información.')
    expect(mockLeyo).not.toHaveBeenCalled()
  })

  it.each([
    ['el dueño de la organización', sesion('dueno')],
    ['la dueña de cuenta vieja', sesion('duena-vieja')],
    ['el superadmin', sesion('super')],
    ['el superadmin en «Ver como» dueño', verComo('OWNER')],
  ])('%s la lee igual que antes', async (_quien, como) => {
    expect((await pedir(ruta, como)).status).not.toBe(403)
  })

  it('🔴 el superadmin en «Ver como» gerente → 403, como el gerente', async () => {
    expect((await pedir(ruta, verComo('MANAGER'))).status).toBe(403)
  })
})

describe.each(DE_PROMOTORES)('GET %s · gerente o más, con inventario serializado', ruta => {
  it.each(['cajera', 'hostess', 'contador', 'gerente-de-otra'])('🔴 %s → 403', async quien => {
    expect((await pedir(ruta, sesion(quien))).status).toBe(403)
    expect(mockLeyo).not.toHaveBeenCalled()
  })

  it.each([
    ['el gerente', sesion('gerente')],
    ['el administrador', sesion('admin')],
    ['el dueño de la organización', sesion('dueno')],
    ['la dueña de cuenta vieja', sesion('duena-vieja')],
    ['el superadmin', sesion('super')],
    ['el superadmin en «Ver como» gerente', verComo('MANAGER')],
    ['el superadmin en «Ver como» dueño', verComo('OWNER')],
  ])('%s la lee', async (_quien, como) => {
    expect((await pedir(ruta, como)).status).toBe(200)
    expect(mockLeyo).toHaveBeenCalled()
  })

  it.each([
    ['«Ver como» mesero', verComo('WAITER')],
    ['«Ver como» gerente en OTRA organización', verComo('MANAGER', { orgId: 'org-b' })],
    ['«Ver como» gerente de quien ya no es superadmin', verComo('MANAGER', { userId: 'mesero', realUserId: 'mesero' })],
  ])('🔴 %s → 403', async (_quien, como) => {
    expect((await pedir(ruta, como)).status).toBe(403)
    expect(mockLeyo).not.toHaveBeenCalled()
  })

  it('🔴 sin el módulo, el gerente de una sucursal no lee las demás', async () => {
    conModulo = false
    const res = await pedir(ruta, sesion('gerente'))
    expect([res.status, res.body.code]).toEqual([403, 'MODULE_DISABLED'])
    expect(mockLeyo).not.toHaveBeenCalled()
  })
})
