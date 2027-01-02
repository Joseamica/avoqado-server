/**
 * hz:f65dda20:D1 · Las metas de venta y las categorías de artículos de la ORGANIZACIÓN valen para TODAS sus sucursales:
 * las escribe sólo la dueña de la organización (o un superadmin de verdad). Antes, la dueña de UNA sola tienda las creaba,
 * cambiaba o borraba por cuatro puertas:
 *   · `/organizations/:orgId/org-goals` y `/org-categories` (`requireOrgOwner`: ficha OWNER en CUALQUIER sucursal);
 *   · `/venues/:venueId/stores-analysis/org-goals` (`goals:org-manage`, OWNER de la sucursal de fábrica);
 *   · `/venues/:venueId/org-item-categories` (MANAGER o más en la sucursal).
 * Mismo criterio que los ajustes de TPV y checador de la org (founder, 17-oct: «la dueña de una sucursal cambia los ajustes
 * de TODAS las sucursales» se cierra).
 *
 * Y, para la puerta del DASHBOARD de hz:f65dda20:D4, las LECTURAS de la org (`requireOrgOwner`) aceptan también a la dueña
 * de la organización por su fila de organización, aunque en las tiendas no tenga ficha OWNER; sólo desde su propio panel.
 *
 * La regla de dueña es la REAL (`soloElDuenoDeLaOrgCambia` → `esDuenoDeEstaOrganizacionOSuperadmin`); se simulan la
 * sesión, el candado de marca blanca y permiso (`verifyAccess`), los servicios de metas y categorías y la base.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/rolVigente', () => ({
  esSuperadminReal: jest.fn(async () => false),
  esSuperadminDeLaSesion: jest.fn(async (s: any) => s?.role === 'SUPERADMIN'),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = JSON.parse(String(req.headers['x-test-auth-context']))
    next()
  },
}))
// Marca blanca + `goals:org-manage`: aquí pasan (la dueña de la sucursal los tiene de fábrica); se prueba la regla de la org.
jest.mock('@/middlewares/verifyAccess.middleware', () => ({
  verifyAccess: () => (req: any, _res: any, next: any) => {
    req.access = { role: req.authContext?.role }
    next()
  },
}))
jest.mock('@/services/dashboard/commission/goal-resolution.service', () => ({
  getOrgGoals: jest.fn(async () => []),
  createOrgGoal: jest.fn(async () => ({ id: 'meta-1' })),
  updateOrgGoal: jest.fn(async () => ({ id: 'meta-1' })),
  deleteOrgGoal: jest.fn(async () => undefined),
}))
jest.mock('@/services/dashboard/orgItemCategory.dashboard.service', () => ({
  getOrgCategories: jest.fn(async () => []),
  createOrgCategory: jest.fn(async () => ({ id: 'cat-1' })),
  updateOrgCategory: jest.fn(async () => ({ id: 'cat-1' })),
  deleteOrgCategory: jest.fn(async () => ({ deleted: true, message: 'ok' })),
}))

import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'
import storesAnalysisRouter from '@/routes/dashboard/storesAnalysis.routes'
import orgItemCategoryRouter from '@/routes/dashboard/orgItemCategory.routes'
import serializedInventoryRouter from '@/routes/dashboard/serializedInventory.routes'
import * as metas from '@/services/dashboard/commission/goal-resolution.service'
import * as categorias from '@/services/dashboard/orgItemCategory.dashboard.service'

const ORG = 'org-1'
const VA = 'venue-a'

const app = express()
app.use(express.json())
app.use('/dashboard/organizations/:orgId', organizationConfigRouter)
app.use('/dashboard/venues/:venueId/stores-analysis', storesAnalysisRouter)
app.use('/dashboard/venues/:venueId/org-item-categories', orgItemCategoryRouter)
app.use('/dashboard/venues/:venueId/serialized-inventory', serializedInventoryRouter)
app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
})

type Metodo = 'post' | 'patch' | 'put' | 'delete'
const ESCRITURAS: Array<[string, Metodo, string, jest.Mock, string]> = [
  ['meta · org', 'post', `/dashboard/organizations/${ORG}/org-goals`, metas.createOrgGoal as jest.Mock, 'metas'],
  ['meta · org', 'patch', `/dashboard/organizations/${ORG}/org-goals/meta-1`, metas.updateOrgGoal as jest.Mock, 'metas'],
  ['meta · org', 'delete', `/dashboard/organizations/${ORG}/org-goals/meta-1`, metas.deleteOrgGoal as jest.Mock, 'metas'],
  ['meta · sucursal', 'post', `/dashboard/venues/${VA}/stores-analysis/org-goals`, metas.createOrgGoal as jest.Mock, 'metas'],
  ['meta · sucursal', 'patch', `/dashboard/venues/${VA}/stores-analysis/org-goals/meta-1`, metas.updateOrgGoal as jest.Mock, 'metas'],
  ['meta · sucursal', 'delete', `/dashboard/venues/${VA}/stores-analysis/org-goals/meta-1`, metas.deleteOrgGoal as jest.Mock, 'metas'],
  ['categoría · org', 'post', `/dashboard/organizations/${ORG}/org-categories`, prismaMock.itemCategory.create, 'categorías'],
  ['categoría · org', 'put', `/dashboard/organizations/${ORG}/org-categories/cat-1`, prismaMock.itemCategory.update, 'categorías'],
  ['categoría · org', 'delete', `/dashboard/organizations/${ORG}/org-categories/cat-1`, prismaMock.itemCategory.delete, 'categorías'],
  ['categoría · sucursal', 'post', `/dashboard/venues/${VA}/org-item-categories`, categorias.createOrgCategory as jest.Mock, 'categorías'],
  [
    'categoría · sucursal',
    'put',
    `/dashboard/venues/${VA}/org-item-categories/cat-1`,
    categorias.updateOrgCategory as jest.Mock,
    'categorías',
  ],
  [
    'categoría · sucursal',
    'delete',
    `/dashboard/venues/${VA}/org-item-categories/cat-1`,
    categorias.deleteOrgCategory as jest.Mock,
    'categorías',
  ],
]
const CUERPO = { goal: 1000, goalType: 'AMOUNT', period: 'MONTHLY', name: 'Negra' }

const sesion = (extra: Record<string, unknown> = {}) => JSON.stringify({ userId: 'u1', orgId: ORG, venueId: VA, role: 'OWNER', ...extra })
const pedir = (metodo: Metodo, ruta: string, ctx = sesion()) => request(app)[metodo](ruta).set('x-test-auth-context', ctx).send(CUERPO)

/** u1 tiene ficha OWNER en la tienda A (`staffVenue`) y, si `duenaDeLaOrg`, la fila OWNER de la organización. */
function persona({ fichaOwner, duenaDeLaOrg }: { fichaOwner: boolean; duenaDeLaOrg: boolean }) {
  prismaMock.staffVenue.findFirst.mockResolvedValue(fichaOwner ? ({ id: 'sv-owner' } as any) : null)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(duenaDeLaOrg ? ({ id: 'so-owner' } as any) : null)
}

beforeEach(() => {
  // Con el módulo de inventario serializado: sin él las categorías de la org contestan 403 a cualquiera (hz:28afb55e:D2).
  prismaMock.organizationModule.findFirst.mockResolvedValue({ id: 'om-1' } as any)
  for (const [, , , escritor] of ESCRITURAS) escritor.mockClear()
  ;(metas.getOrgGoals as jest.Mock).mockClear()
  prismaMock.venue.findFirst.mockResolvedValue({ id: VA } as any)
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: ORG } as any)
  prismaMock.itemCategory.aggregate.mockResolvedValue({ _max: { sortOrder: 0 } } as any)
  prismaMock.itemCategory.create.mockResolvedValue({ id: 'cat-1' } as any)
  prismaMock.itemCategory.update.mockResolvedValue({ id: 'cat-1' } as any)
  prismaMock.itemCategory.delete.mockResolvedValue({ id: 'cat-1' } as any)
})

describe.each(ESCRITURAS)('%s · %s %s', (_puerta, metodo, ruta, escritor, que) => {
  it('🔴 la dueña de UNA sucursal (no de la org) → 403 con el aviso, y no se escribe nada', async () => {
    persona({ fichaOwner: true, duenaDeLaOrg: false })

    const r = await pedir(metodo, ruta)

    expect(r.status).toBe(403)
    expect(r.body.code).toBe('ORG_OWNER_REQUIRED')
    expect(r.body.message).toBe(`Sólo el dueño del negocio puede cambiar las ${que} de todas las sucursales. Pídeselo al dueño.`)
    expect(escritor).not.toHaveBeenCalled()
  })

  it('la dueña de la organización sí, aunque no tenga ficha OWNER en ninguna tienda', async () => {
    persona({ fichaOwner: false, duenaDeLaOrg: true })

    const r = await pedir(metodo, ruta)

    expect([200, 201]).toContain(r.status) // las puertas de sucursal contestan 201 al crear
    expect(escritor).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['una terminal (PIN de la TPV)', { terminalSerialNumber: 'AVQD-1' }],
    ['el POS (PIN)', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
  ])('🔴 la dueña de la org desde %s → 403 y no se escribe nada (Codex r1 #3)', async (_desde, extra) => {
    persona({ fichaOwner: true, duenaDeLaOrg: true })

    const r = await pedir(metodo, ruta, sesion(extra))

    expect(r.status).toBe(403)
    expect(r.body.code).toBe('PANEL_SESSION_REQUIRED')
    expect(escritor).not.toHaveBeenCalled()
  })

  it('un superadmin de verdad sí', async () => {
    persona({ fichaOwner: false, duenaDeLaOrg: false })

    const r = await pedir(metodo, ruta, sesion({ role: 'SUPERADMIN' }))

    expect([200, 201]).toContain(r.status)
    expect(escritor).toHaveBeenCalledTimes(1)
  })
})

describe('Lecturas de los ajustes de la org: también la dueña de la organización sin ficha OWNER (para hz:f65dda20:D4)', () => {
  const LEER_METAS = `/dashboard/organizations/${ORG}/org-goals`

  it('la dueña de la org con sólo fichas ADMIN en las tiendas → 200', async () => {
    persona({ fichaOwner: false, duenaDeLaOrg: true })

    const r = await request(app)
      .get(LEER_METAS)
      .set('x-test-auth-context', sesion({ role: 'ADMIN' }))

    expect(r.status).toBe(200)
    expect(metas.getOrgGoals).toHaveBeenCalledWith(VA)
  })

  it('🔴 la misma dueña desde una sesión de terminal (PIN de la TPV) → 403: la fila de la org vale sólo en su panel', async () => {
    persona({ fichaOwner: false, duenaDeLaOrg: true })

    const r = await request(app)
      .get(LEER_METAS)
      .set('x-test-auth-context', sesion({ role: 'ADMIN', terminalSerialNumber: 'AVQD-1' }))

    expect(r.status).toBe(403)
    expect(metas.getOrgGoals).not.toHaveBeenCalled()
  })

  it('🔴 la dueña de UNA sucursal no lee las del negocio (hz:0817eb11:D2)', async () => {
    persona({ fichaOwner: true, duenaDeLaOrg: false })

    const r = await request(app).get(LEER_METAS).set('x-test-auth-context', sesion())

    expect(r.status).toBe(403)
    expect(metas.getOrgGoals).not.toHaveBeenCalled()
  })

  // «Usuarios» tiene su propia puerta desde hz:4f44541a:D4: pasa la dueña de la ORGANIZACIÓN (aunque sus fichas sean ADMIN)
  // y nadie más. Lo que estas dos cuidan sigue igual: leer las metas no abre el equipo a la dueña de UNA tienda.
  it('🔴 «Usuarios» no se abre con la lectura ampliada: la dueña de UNA tienda no lee el equipo (hz:4f44541a:D4; Codex r2 #2)', async () => {
    persona({ fichaOwner: true, duenaDeLaOrg: false })

    const r = await request(app)
      .get(`/dashboard/organizations/${ORG}/team/otra-persona/activity`)
      .set('x-test-auth-context', sesion({ role: 'OWNER' }))

    expect(r.status).toBe(403)
    expect(r.body.code).toBe('ORG_OWNER_REQUIRED')
    expect(prismaMock.activityLog.findMany).not.toHaveBeenCalled()
  })

  it('🔴 la ampliación es sólo para LEER: la dueña de UNA tienda no le cambia el rol a alguien del equipo (Codex r1 #2; hz:4f44541a:D4)', async () => {
    persona({ fichaOwner: true, duenaDeLaOrg: false })

    const r = await request(app)
      .patch(`/dashboard/organizations/${ORG}/team/otra-persona/role`)
      .set('x-test-auth-context', sesion({ role: 'OWNER' }))
      .send({ role: 'MANAGER', venueId: VA })

    expect(r.status).toBe(403)
    expect(r.body.code).toBe('ORG_OWNER_REQUIRED')
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('🔴 quien no es dueña de nada → 403, como hoy', async () => {
    persona({ fichaOwner: false, duenaDeLaOrg: false })

    const r = await request(app)
      .get(LEER_METAS)
      .set('x-test-auth-context', sesion({ role: 'MANAGER' }))

    expect(r.status).toBe(403)
    expect(r.body.message).toBe('Sólo el Propietario del negocio puede ver esta información.')
  })
})

describe('Reordenar categorías por inventario serializado (Codex r1 #1)', () => {
  it('🔴 la ruta sin candado que cambiaba el orden de cualquier categoría ya no existe (ningún cliente la usó nunca)', async () => {
    persona({ fichaOwner: true, duenaDeLaOrg: false })

    const r = await request(app)
      .put(`/dashboard/venues/${VA}/serialized-inventory/categories/reorder`)
      .set('x-test-auth-context', sesion({ role: 'CASHIER' }))
      .send({ categories: [{ id: 'cat-de-otro-negocio', sortOrder: 0 }] })

    expect(r.status).toBe(404)
    expect(prismaMock.itemCategory.update).not.toHaveBeenCalled()
  })
})
