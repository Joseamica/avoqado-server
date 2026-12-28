/**
 * «Todos mis negocios» en `/auth/status`: qué organizaciones le abre el login al dueño y el campo `user.businessPanel`, que tiene TRES
 * formas en la respuesta: ausente (no le toca), `null` (no se pudo leer) y el objeto.
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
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
    organizationModule: { findMany: jest.fn() },
    onboardingProgress: { findUnique: jest.fn() },
  },
}))

const db = prisma as unknown as Record<'staff' | 'venueRolePermission' | 'venue' | 'organizationModule', Record<string, jest.Mock>>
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

  it('como siempre: dueña sólo por ficha y sin membresía activa conserva la organización de su PRIMERA ficha OWNER', async () => {
    const r = await sesionDe([ficha('OWNER'), ficha('OWNER', sucursal('b1', 'org-2'))], [])
    expect(organizacionesQueAbrio()).toEqual(['org-1'])
    expect(r.user.venues.map((v: any) => v.id)).toEqual(['v1', 'b1', 'v2'])
  })

  it('dueña por ficha de dos organizaciones con membresía activa: las dos, no sólo la primera', async () => {
    await sesionDe([ficha('OWNER'), ficha('OWNER', sucursal('b1', 'org-2'))], [membresia('org-1', 'MEMBER'), membresia('org-2', 'MEMBER')])
    expect(organizacionesQueAbrio()).toEqual(['org-1', 'org-2'])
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
