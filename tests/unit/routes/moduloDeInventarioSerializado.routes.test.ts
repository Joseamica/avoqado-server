/**
 * hz:28afb55e:D2 · Lo del módulo de inventario serializado sólo contesta donde está prendido. Sus permisos vienen de fábrica en puestos
 * de TODOS los negocios (`sale-verifications:review` en MANAGER y ADMIN): sin mirar el módulo, el gerente de una sucursal leía las
 * ventas de las demás. La lista de fábrica no se toca (founder, 27-dic); el candado va en la ruta.
 */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import express from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'

const pasa = (_req: unknown, _res: unknown, next: () => void) => next()
// Un controlador entero sin escribir sus nombres: una ruta nueva también queda cubierta.
const contesta = () =>
  new Proxy({ __esModule: true } as any, { get: (t, k) => (k in t ? t[k] : (_q: unknown, res: any) => res.json({ llego: String(k) })) })

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: unknown, next: () => void) => {
    req.authContext = { userId: 'u-1', orgId: 'org-1', venueId: 'suc-1', role: 'MANAGER' }
    next()
  },
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: () => pasa,
}))
jest.mock('@/middlewares/simCustodyIdempotency.middleware', () => ({
  ...jest.requireActual('@/middlewares/simCustodyIdempotency.middleware'),
  simCustodyIdempotency: () => pasa,
}))
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => pasa, ipKeyGenerator: (ip: string) => ip }))
jest.mock('@/routes/dashboard/organizationDashboard.routes', () => ({ checkOrgAccess: pasa }))
jest.mock('@/controllers/dashboard/sale-verification.org.dashboard.controller', () => contesta())
jest.mock('@/controllers/dashboard/simCustody.dashboard.controller', () => contesta())
jest.mock('@/controllers/dashboard/simRegistration.dashboard.controller', () => contesta())
jest.mock('@/controllers/dashboard/itemCategory.dashboard.controller', () => contesta())

import { requireSerializedInventoryOrg, requireSerializedInventoryVenue } from '@/middlewares/requireSerializedInventory.middleware'
import categorias from '@/routes/dashboard/itemCategory.routes'
import ajustesDeLaOrg from '@/routes/dashboard/organizationConfig.routes'
import ventas from '@/routes/dashboard/saleVerification.org.dashboard.routes'
import custodia from '@/routes/dashboard/simCustody.dashboard.routes'
import altas from '@/routes/dashboard/simRegistration.dashboard.routes'
import tpv from '@/routes/tpv.routes'

const rutasDe = (router: any): [string, string, any[]][] =>
  router.stack
    .filter((c: any) => c.route)
    .map((c: any) => [Object.keys(c.route.methods)[0], c.route.path, c.route.stack.map((s: any) => s.handle)])

/** Sin fila en la sucursal manda la de la organización, como en `moduleService`. */
const modulo = (en: 'organizacion' | 'sucursal' | 'ninguno') => {
  prismaMock.organizationModule.findFirst.mockResolvedValue((en === 'organizacion' ? { id: 'om' } : null) as any)
  prismaMock.venueModule.count.mockResolvedValue(en === 'sucursal' ? 1 : 0)
  prismaMock.venueModule.findFirst.mockResolvedValue((en === 'sucursal' ? { enabled: true } : null) as any)
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as any)
}

beforeEach(() => jest.clearAllMocks())

describe.each([
  ['ventas de la organización', ventas, '/organizations/:orgId/sale-verifications', 17],
  ['custodia', custodia, '/organizations/:orgId', 10],
  ['altas', altas, '/organizations/:orgId', 7],
  ['categorías de la sucursal', categorias, '/venues/:venueId/item-categories', 7],
] as const)('%s', (_nombre, router, base, cuantas) => {
  const app = express().use(base, router)
  const pedir = (metodo: string, ruta: string) =>
    (request(app) as any)[metodo](base.replace(':orgId', 'org-1').replace(':venueId', 'suc-1') + ruta.replace(/:(id|categoryId)/, 'x-1'))
  const rutas = rutasDe(router)

  it(`tiene ${cuantas} rutas`, () => expect(rutas).toHaveLength(cuantas))

  it.each(rutas)('🔴 %s %s: sin el módulo contesta 403 y no llega al controlador', async (metodo, ruta) => {
    modulo('ninguno')
    const r = await pedir(metodo, ruta)
    expect([r.status, r.body.moduleRequired, r.body.llego]).toEqual([403, true, undefined])
  })

  it.each(rutas)('%s %s: con el módulo sigue igual', async (metodo, ruta) => {
    modulo('organizacion')
    const r = await pedir(metodo, ruta)
    expect([r.status, typeof r.body.llego]).toEqual([200, 'string'])
  })

  it('con el módulo prendido sólo en una sucursal también entra', async () => {
    modulo('sucursal')
    const [metodo, ruta] = rutas[0]
    expect((await pedir(metodo, ruta)).status).toBe(200)
  })

  it('si la base falla al preguntar contesta error y no llega al controlador', async () => {
    prismaMock.organizationModule.findFirst.mockRejectedValue(new Error('base caída') as never)
    prismaMock.venueModule.findFirst.mockRejectedValue(new Error('base caída') as never)
    const [metodo, ruta] = rutas[0]
    const r = await pedir(metodo, ruta)
    expect([r.status, r.body.llego]).toEqual([500, undefined])
  })
})

it('las categorías de la organización exigen el módulo', () => {
  const rutas = rutasDe(ajustesDeLaOrg).filter(([, r]) => r.startsWith('/org-categories'))
  expect(rutas.map(([m, , pasos]) => [m, pasos.includes(requireSerializedInventoryOrg)])).toEqual([
    ['get', true],
    ['post', true],
    ['put', true],
    ['delete', true],
  ])
})

describe('terminal', () => {
  // Éstas dos ya lo revisan en su servicio: `scan` contesta 200 «module_disabled» (contrato de la app) y `sell`, su propio error.
  const EN_EL_SERVICIO = ['/serialized-inventory/scan', '/serialized-inventory/sell']
  const rutas = rutasDe(tpv).filter(([, r]) => /^\/(serialized-inventory|sim-custody)\//.test(r))

  it('toda ruta de serializado o custodia exige el módulo', () => {
    const sinCandado = rutas.filter(([, , pasos]) => !pasos.includes(requireSerializedInventoryVenue)).map(([, r]) => r)
    expect(sinCandado).toEqual(EN_EL_SERVICIO)
    expect(rutas).toHaveLength(10)
  })

  it.each([
    ['ninguno', 403],
    ['organizacion', 200],
    ['sucursal', 200],
  ] as const)('módulo en %s → %i, con la sucursal de la sesión', async (en, status) => {
    modulo(en)
    const app = express().get(
      '/x',
      (req: any, _res, next) => {
        req.authContext = { venueId: 'suc-1' }
        next()
      },
      requireSerializedInventoryVenue,
      (_req, res) => void res.json({ llego: 'sí' }),
    )
    const r = await request(app).get('/x')
    expect(r.status).toBe(status)
    expect(prismaMock.venueModule.findFirst.mock.calls[0][0]?.where).toMatchObject({ venueId: 'suc-1' })
  })
})

it('las 5 rutas de verificaciones de una sucursal exigen el módulo', () => {
  const codigo = readFileSync(join(process.cwd(), 'src/routes/dashboard.routes.ts'), 'utf8')
  const rutas = [...codigo.matchAll(/'\/venues\/:venueId\/sale-verifications[^']*',\s+authenticateTokenMiddleware,\s+(\w+),/g)]
  expect(rutas.map(r => r[1])).toEqual(Array(5).fill('requireSerializedInventoryVenue'))
})

/**
 * Vigilante: un archivo de rutas nuevo que pida un permiso de este módulo sale aquí en rojo. Antes de agregarlo, ponle el candado
 * (o comprueba que su servicio lo revisa) y pruébalo sin el módulo.
 */
it('los archivos que piden permisos del módulo son los revisados', () => {
  const PERMISO = /checkPermission\(\s*'(cash-out|manual-sales|sim-custody|tpv-sim-custody|serialized-inventory|sale-verifications):/
  const raiz = join(process.cwd(), 'src/routes')
  const piden = (readdirSync(raiz, { recursive: true }) as string[]).filter(
    f => f.endsWith('.ts') && PERMISO.test(readFileSync(join(raiz, f), 'utf8')),
  )
  expect(piden.sort()).toEqual([
    'campo.tpv.routes.ts', // personasDeCampo.ts: sólo entra quien trabaja en una sucursal con el módulo
    'dashboard.routes.ts', // las verificaciones de una sucursal: requireSerializedInventoryVenue
    'dashboard/cash-out.routes.ts', // cash-out.config.service.ts
    'dashboard/organizationDashboard.routes.ts', // manualSale.controller.ts
    'dashboard/saleVerification.org.dashboard.routes.ts',
    'dashboard/simCustody.dashboard.routes.ts',
    'dashboard/simRegistration.dashboard.routes.ts',
    'dashboard/stockDashboard.routes.ts', // verifyAccess({ requireWhiteLabel: true })
    'tpv.routes.ts',
  ])
})
