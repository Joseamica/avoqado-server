/**
 * «Todos mis negocios» en `/auth/status`: qué organizaciones le abre el login al dueño y los campos `user.businessPanel` (el dueño) y
 * `user.zonePanel` (el gerente), que tienen TRES formas en la respuesta: ausente (no le toca), `null` (no se pudo leer) y el objeto.
 * Lo que `zonePanel` trae cuando sí se lee se prueba con la base: `tests/integration/negocios/sucursalesDelGerente.integration.test.ts`.
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { DEFAULT_PERMISSIONS } from '@/lib/permissions'
import { panelDeLaSesion } from '@/services/negocios/sucursalesDelDueno'

jest.mock('jsonwebtoken')
jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayNamesForVenues: jest.fn(async () => new Map()),
  DEFAULT_ROLE_DISPLAY_NAMES: {},
}))
jest.mock('@/services/master-catalog/masterCatalogAccess.service', () => ({
  resolveMasterCatalogAccess: jest.fn(async () => ({ canRead: false })),
}))
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminReal: jest.fn(async () => true),
}))
jest.mock('@/services/negocios/sucursalesDelDueno', () => ({
  ...jest.requireActual('@/services/negocios/sucursalesDelDueno'),
  panelDeLaSesion: jest.fn(),
}))
// hz:4c6cc82a:D1: aquí nadie es SUPERADMIN (su caso: authStatus.superadminVigente.test.ts).
jest.mock('@/services/access/sesionDeSuperadmin', () => ({ superadminSinSesion: async () => false }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: jest.fn() },
    venueRolePermission: { findMany: jest.fn() },
    venue: { findMany: jest.fn() },
    venueModule: { findMany: jest.fn() },
    organizationModule: { findMany: jest.fn() },
    onboardingProgress: { findUnique: jest.fn() },
  },
}))

const db = prisma as unknown as Record<
  'staff' | 'venueRolePermission' | 'venue' | 'venueModule' | 'organizationModule',
  Record<string, jest.Mock>
>
const panel = jest.mocked(panelDeLaSesion)
const PANEL = { entry: { kind: 'ALL' as const }, organizations: [{ id: 'org-1', name: 'Org 1' }] }

type Rol = 'OWNER' | 'ADMIN' | 'MANAGER' | 'SUPERADMIN'

const modulo = (enabled: boolean) => ({ enabled, config: {}, module: { code: 'WHITE_LABEL_DASHBOARD', name: 'Marca blanca' } })
const sucursal = (id: string, organizationId = 'org-1', venueModules: unknown[] = []) => ({
  id,
  name: `Sucursal ${id}`,
  slug: id,
  currency: 'MXN',
  timezone: 'America/Mexico_City',
  type: 'RESTAURANT',
  status: 'ACTIVE',
  organizationId,
  organization: { id: organizationId, name: organizationId },
  features: [],
  venueModules,
  settings: null,
})
const ficha = (role: Rol, venue = sucursal('v1')) => ({ role, pin: null, venue })
const membresia = (organizationId: string, role: string) => ({
  organizationId,
  role,
  isActive: true,
  leftAt: null,
  isPrimary: organizationId === 'org-1',
  organization: { id: organizationId, name: organizationId, email: 'otro@example.com', onboardingCompletedAt: new Date('2026-01-01') },
})

async function sesionDe(
  venues: ReturnType<typeof ficha>[],
  organizations: ReturnType<typeof membresia>[] = [membresia('org-1', venues[0].role === 'OWNER' ? 'OWNER' : 'MEMBER')],
) {
  db.staff.findUnique.mockResolvedValue({ id: 'staff-1', firstName: 'Ada', lastName: 'L', email: 'ada@example.com', organizations, venues })
  const res = {} as Response
  for (const m of ['status', 'json', 'cookie', 'clearCookie', 'setHeader'] as const) (res as any)[m] = jest.fn().mockReturnValue(res)
  await getAuthStatus({ cookies: { accessToken: 'valido' } } as unknown as Request, res)
  return (res.json as jest.Mock).mock.calls[0][0]
}
const organizacionesQueAbrio = () => db.venue.findMany.mock.calls[0][0].where.organizationId.in

beforeEach(() => {
  jest.resetAllMocks()
  jest
    .mocked(jest.requireMock('@/services/dashboard/venueRoleConfig.dashboard.service').getRoleDisplayNamesForVenues)
    .mockResolvedValue(new Map())
  jest.mocked(jest.requireMock('@/services/master-catalog/masterCatalogAccess.service').resolveMasterCatalogAccess).mockResolvedValue({})
  jest.mocked(jest.requireMock('@/services/access/rolVigente').esSuperadminReal).mockResolvedValue(true)
  jest.mocked(jwt.verify).mockReturnValue({ sub: 'staff-1' } as never)
  db.venueRolePermission.findMany.mockResolvedValue([])
  db.organizationModule.findMany.mockResolvedValue([])
  db.venue.findMany.mockResolvedValue([sucursal('v1'), sucursal('v2')])
  panel.mockResolvedValue(PANEL)
})

describe('qué organizaciones abre el login', () => {
  it('como siempre: con filas OWNER de organización, sólo ésas', async () => {
    await sesionDe([ficha('OWNER'), ficha('OWNER', sucursal('b1', 'org-2'))], [membresia('org-1', 'OWNER'), membresia('org-2', 'MEMBER')])
    expect(organizacionesQueAbrio()).toEqual(['org-1'])
  })

  it.each([
    ['sin membresía activa', []],
    ['miembro de los dos negocios', [membresia('org-1', 'MEMBER'), membresia('org-2', 'MEMBER')]],
  ])('dueña sólo por ficha, %s: nada más las sucursales donde tiene su ficha (hz:0817eb11:D2)', async (_n, organizaciones) => {
    const r = await sesionDe([ficha('OWNER'), ficha('OWNER', sucursal('b1', 'org-2'))], organizaciones)
    expect(db.venue.findMany).not.toHaveBeenCalled()
    expect(r.user.venues.map((v: any) => v.id)).toEqual(['v1', 'b1'])
    expect(r.allVenues.map((v: any) => v.id)).toEqual(['v1', 'b1'])
    expect(r.user.role).toBe('OWNER')
  })

  it('🔴 su alta quedó a medias y SOPORTE ya le creó la sucursal, con ficha de administradora: entra, no la regresa al alta', async () => {
    const aMedias = membresia('org-1', 'OWNER')
    Object.assign(aMedias.organization, { onboardingCompletedAt: null })
    const r = await sesionDe([ficha('ADMIN', Object.assign(sucursal('v1'), { onboardingCompletedAt: null }))], [aMedias])
    expect([r.user.role, r.user.onboardingCompleted]).toEqual(['OWNER', true])
  })

  it('🔴 dueña del negocio con ficha de administradora: sale OWNER ahí y ve todas sus sucursales (hz:0817eb11:D2)', async () => {
    const r = await sesionDe([ficha('ADMIN')], [membresia('org-1', 'OWNER')])
    expect(r.user.venues.map((v: any) => [v.id, v.role])).toEqual([
      ['v1', 'OWNER'],
      ['v2', 'OWNER'],
    ])
    expect(r.user.venues[0].permissions).toEqual(DEFAULT_PERMISSIONS.OWNER)
    expect(r.user.role).toBe('OWNER')
    expect(r.user.businessPanel).toEqual(PANEL)
  })
})

describe('user.businessPanel', () => {
  it('un dueño con dos sucursales lo recibe tal como se leyó', async () => {
    const r = await sesionDe([ficha('OWNER')])
    expect(r.user.businessPanel).toEqual(PANEL)
    expect(panel).toHaveBeenCalledWith('staff-1', new Set())
  })

  it('le dice cuáles de sus organizaciones tienen marca blanca, heredada o propia; una apagada no cuenta', async () => {
    db.organizationModule.findMany.mockResolvedValue([
      { organizationId: 'org-1', config: {}, module: { code: 'WHITE_LABEL_DASHBOARD', name: 'Marca blanca', defaultConfig: {} } },
    ])
    db.venue.findMany.mockResolvedValue([sucursal('v2'), sucursal('b1', 'org-2', [modulo(true)]), sucursal('c1', 'org-3', [modulo(false)])])
    await sesionDe([ficha('OWNER')])
    expect(panel).toHaveBeenCalledWith('staff-1', new Set(['org-1', 'org-2']))
  })

  it('si falla la lectura del panel, la sesión sigue autenticada y businessPanel llega null', async () => {
    panel.mockRejectedValue(new Error('sin base'))
    const r = await sesionDe([ficha('OWNER')])
    expect(r.authenticated).toBe(true)
    expect(r.user.venues).toHaveLength(2)
    expect(r.user).toHaveProperty('businessPanel', null)
    expect(logger.warn).toHaveBeenCalled()
  })

  it('en «Ver como» no viaja', async () => {
    jest.mocked(jwt.verify).mockReturnValue({
      sub: 'staff-1',
      act: { sub: 'staff-super', role: 'SUPERADMIN', mode: 'user', expiresAt: Math.floor(Date.now() / 1000) + 600, extensionsUsed: 0 },
    } as never)
    const r = await sesionDe([ficha('OWNER')])
    expect(r.authenticated).toBe(true)
    expect(r.user).not.toHaveProperty('businessPanel')
    expect(panel).not.toHaveBeenCalled()
  })

  it.each(['MANAGER', 'ADMIN', 'SUPERADMIN'] as const)('quien no es dueño no lo recibe (%s)', async rol => {
    const r = await sesionDe([ficha(rol), ficha(rol, sucursal('v2'))])
    expect(r.authenticated).toBe(true)
    expect(r.user).not.toHaveProperty('businessPanel')
    expect(panel).not.toHaveBeenCalled()
  })

  it('un dueño con una sola sucursal no lo recibe', async () => {
    db.venue.findMany.mockResolvedValue([sucursal('v1')])
    const r = await sesionDe([ficha('OWNER')])
    expect(r.user.venues).toHaveLength(1)
    expect(r.user).not.toHaveProperty('businessPanel')
  })
})

describe('user.zonePanel', () => {
  const dosDeGerente = () => [ficha('MANAGER'), ficha('MANAGER', sucursal('v2'))]
  const consultas = () => [db.staff.findUnique, db.venueRolePermission.findMany, db.venue.findMany, db.organizationModule.findMany]
  /** Sin el campo y sin haber leído nada para saberlo: las mismas consultas que antes de que existiera. */
  async function noLeToca(r: Awaited<ReturnType<typeof sesionDe>>) {
    expect(r.authenticated).toBe(true)
    expect(r.user).not.toHaveProperty('zonePanel')
    expect(db.venueModule.findMany).not.toHaveBeenCalled()
  }
  const interruptor = process.env.PANEL_SE_PUEDE_QUITAR
  afterEach(() => {
    if (interruptor === undefined) delete process.env.PANEL_SE_PUEDE_QUITAR
    else process.env.PANEL_SE_PUEDE_QUITAR = interruptor
  })

  it('al dueño le contesta, letra por letra, lo mismo que antes, y con las mismas consultas', async () => {
    const r = await sesionDe(
      [ficha('OWNER'), ficha('OWNER', sucursal('b1', 'org-2'))],
      [membresia('org-1', 'OWNER'), membresia('org-2', 'MEMBER')],
    )
    const venue = (id: string, organizationId: string, role?: string) => ({
      id,
      name: `Sucursal ${id}`,
      slug: id,
      currency: 'MXN',
      timezone: 'America/Mexico_City',
      type: 'RESTAURANT',
      ...(role && { role }),
      status: 'ACTIVE',
      features: [],
      modules: [],
      organizationId,
      organization: { id: organizationId, name: organizationId },
      settings: null,
    })
    const permissions = DEFAULT_PERMISSIONS.OWNER
    const deOrg = (organizationId: string, role: string) => ({
      organizationId,
      organizationName: organizationId,
      role,
      masterCatalogVisible: false,
    })
    const antes = {
      authenticated: true,
      user: {
        id: 'staff-1',
        firstName: 'Ada',
        lastName: 'L',
        email: 'ada@example.com',
        organizationId: 'org-1',
        role: 'OWNER',
        wizardVersion: null,
        onboardingCompleted: true,
        venues: [
          { ...venue('v1', 'org-1', 'OWNER'), pin: null, permissions },
          { ...venue('b1', 'org-2', 'OWNER'), pin: null, permissions },
          { ...venue('v2', 'org-1'), role: 'OWNER', permissions },
        ],
        organizationMemberships: [deOrg('org-1', 'OWNER'), deOrg('org-2', 'MEMBER')],
        businessPanel: PANEL,
      },
      allVenues: [venue('v1', 'org-1'), venue('v2', 'org-1')],
    }
    expect(JSON.stringify(r)).toBe(JSON.stringify(antes))
    await noLeToca(r)
    expect(consultas().map(c => c.mock.calls.length)).toEqual([1, 1, 1, 2])
  })

  it('si la base falla, la sesión sigue y el campo llega null', async () => {
    db.venueModule.findMany.mockRejectedValue(new Error('sin base'))
    const r = await sesionDe(dosDeGerente())
    expect(r.authenticated).toBe(true)
    expect(r.user.venues).toHaveLength(2)
    expect(r.user).toHaveProperty('zonePanel', null)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ve juntas un gerente'), {
      userId: 'staff-1',
      error: new Error('sin base'),
    })
  })

  it('si no se pudo leer a cuáles entra por el panel, null; a quien trabaja en una sola no le llega', async () => {
    process.env.PANEL_SE_PUEDE_QUITAR = '1'
    jest.mocked(jest.requireMock('@/services/access/rolVigente').esSuperadminReal).mockRejectedValue(new Error('sin base'))
    const r = await sesionDe(dosDeGerente())
    expect(r.user).toHaveProperty('zonePanel', null)
    expect(r.user.venues.map((v: any) => v.panel)).toEqual([undefined, undefined])
    expect((await sesionDe([ficha('MANAGER')])).user).not.toHaveProperty('zonePanel')
    expect(db.venueModule.findMany).not.toHaveBeenCalled()
  })

  it('quien trabaja en una sola sucursal, o no ve reportes, no lo recibe', async () => {
    await noLeToca(await sesionDe([ficha('MANAGER')]))
    db.venueRolePermission.findMany.mockResolvedValue(
      ['v1', 'v2'].map(venueId => ({ venueId, role: 'MANAGER', exactPermissions: ['orders:read'] })),
    )
    await noLeToca(await sesionDe(dosDeGerente()))
  })

  it('con marca blanca, heredada o de la sucursal, no viaja', async () => {
    await noLeToca(await sesionDe(['v1', 'v2'].map(id => ficha('MANAGER', sucursal(id, 'org-1', [modulo(true)])))))
    db.organizationModule.findMany.mockResolvedValue([
      { organizationId: 'org-1', config: {}, module: { code: 'WHITE_LABEL_DASHBOARD', name: 'Marca blanca', defaultConfig: {} } },
    ])
    await noLeToca(await sesionDe(dosDeGerente()))
  })

  it('al SUPERADMIN, aunque también sea gerente de dos, no le llega', async () => {
    await noLeToca(await sesionDe([...dosDeGerente(), ficha('SUPERADMIN', sucursal('v3'))]))
  })

  it('la dueña con ficha de ADMINISTRADOR en su propio negocio no lo recibe', async () => {
    const fichas = [ficha('ADMIN'), ficha('ADMIN', sucursal('v2'))]
    await noLeToca(await sesionDe(fichas, [membresia('org-1', 'OWNER')]))
  })

  it.each([
    ['«Ver como»', { act: { sub: 'staff-super', role: 'SUPERADMIN', mode: 'user', expiresAt: 0, extensionsUsed: 0 } }],
    ['la caja', { origen: 'POS' }],
    ['la terminal', { terminalSerialNumber: 'SERIE-1' }],
  ])('desde %s no viaja', async (_desde, token) => {
    const conPlazo = 'act' in token ? { act: { ...token.act, expiresAt: Math.floor(Date.now() / 1000) + 600 } } : token
    jest.mocked(jwt.verify).mockReturnValue({ sub: 'staff-1', ...conPlazo } as never)
    await noLeToca(await sesionDe(dosDeGerente()))
  })
})
