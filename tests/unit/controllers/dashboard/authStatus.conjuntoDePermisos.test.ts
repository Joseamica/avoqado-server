/**
 * hz:58b9ff48:D2: `/auth/status` armaba los permisos de cada sucursal sólo con el puesto e ignoraba el Conjunto de Permisos, mientras el
 * login (`auth.service`) y `getUserAccess` mandaban el conjunto. La misma cajera recibía dos listas distintas según la ruta: con «Crear
 * órdenes» apagado en su conjunto, el estado le seguía diciendo que la tenía. Ahora las tres mandan la lista exacta del conjunto.
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { efectivosDeFila, SIN_PERMISOS } from '@/lib/permisosDelRol'

jest.mock('jsonwebtoken')
jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayNamesForVenues: jest.fn(async () => new Map()),
  DEFAULT_ROLE_DISPLAY_NAMES: {},
}))
jest.mock('@/services/master-catalog/masterCatalogAccess.service', () => ({
  resolveMasterCatalogAccess: jest.fn(async () => ({ canRead: false })),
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

const db = prisma as unknown as {
  staff: { findUnique: jest.Mock }
  venueRolePermission: { findMany: jest.Mock }
  organizationModule: { findMany: jest.Mock }
}

const sucursal = (id: string) => ({
  id,
  name: `Sucursal ${id}`,
  slug: id,
  logo: null,
  currency: 'MXN',
  type: 'RESTAURANT',
  status: 'ACTIVE',
  kycStatus: null,
  timezone: 'America/Mexico_City',
  organizationId: 'org-1',
  organization: { id: 'org-1', name: 'Org', slug: 'org' },
  features: [],
  venueModules: [],
  settings: null,
})

const conjunto = (permissions: string[]) => ({ id: 'set-1', venueId: 'v1', name: 'Cajera', permissions })

function cajera(venues: Array<{ venue: ReturnType<typeof sucursal>; permissionSet: ReturnType<typeof conjunto> | null }>) {
  return {
    id: 'staff-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    emailVerified: true,
    photoUrl: null,
    phone: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastLoginAt: new Date('2026-10-01T00:00:00.000Z'),
    organizations: [
      {
        organizationId: 'org-1',
        role: 'MEMBER',
        isActive: true,
        leftAt: null,
        isPrimary: true,
        organization: { id: 'org-1', name: 'Org', email: 'otro@example.com', onboardingCompletedAt: new Date('2026-01-01') },
      },
    ],
    venues: venues.map(({ venue, permissionSet }) => ({
      role: 'CASHIER',
      pin: null,
      permissionSetId: permissionSet?.id ?? null,
      permissionSet,
      venue,
    })),
  }
}

async function permisosPorSucursal() {
  const res: Partial<Response> & { payload?: any } = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn((payload: unknown) => {
    res.payload = payload
    return res
  }) as Response['json']
  res.clearCookie = jest.fn().mockReturnValue(res)
  res.cookie = jest.fn().mockReturnValue(res)
  res.setHeader = jest.fn().mockReturnValue(res)
  await getAuthStatus({ cookies: { accessToken: 'valido' } } as unknown as Request, res as Response)
  return Object.fromEntries((res.payload.user.venues as Array<{ id: string; permissions: string[] }>).map(v => [v.id, v.permissions]))
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'staff-1' })
  db.venueRolePermission.findMany.mockResolvedValue([])
  db.organizationModule.findMany.mockResolvedValue([])
})

describe('/auth/status manda la lista exacta del Conjunto de Permisos (hz:58b9ff48:D2)', () => {
  it('🔴 con conjunto: sus casillas tal cual, sin dependencias ni la fábrica del puesto', async () => {
    db.staff.findUnique.mockResolvedValue(cajera([{ venue: sucursal('v1'), permissionSet: conjunto(['orders:read', 'orders:update']) }]))
    const permisos = await permisosPorSucursal()
    expect(permisos.v1).toEqual(['orders:read', 'orders:update'])
    expect(db.staff.findUnique.mock.calls[0][0].select.venues.select.permissionSet).toBeTruthy()
  })

  it('conjunto vacío: viaja como «sin permisos», nunca como lista vacía (las apps caerían al puesto)', async () => {
    db.staff.findUnique.mockResolvedValue(cajera([{ venue: sucursal('v1'), permissionSet: conjunto([]) }]))
    expect((await permisosPorSucursal()).v1).toEqual([SIN_PERMISOS])
  })

  it('sin conjunto: el puesto, como siempre (regresión)', async () => {
    db.staff.findUnique.mockResolvedValue(cajera([{ venue: sucursal('v1'), permissionSet: null }]))
    expect(new Set((await permisosPorSucursal()).v1)).toEqual(new Set(efectivosDeFila('CASHIER', null)))
  })

  it('cada sucursal con lo suyo: conjunto en una, puesto en la otra', async () => {
    db.staff.findUnique.mockResolvedValue(
      cajera([
        { venue: sucursal('v1'), permissionSet: conjunto(['orders:read']) },
        { venue: sucursal('v2'), permissionSet: null },
      ]),
    )
    const permisos = await permisosPorSucursal()
    expect(permisos.v1).toEqual(['orders:read'])
    expect(new Set(permisos.v2)).toEqual(new Set(efectivosDeFila('CASHIER', null)))
  })
})
