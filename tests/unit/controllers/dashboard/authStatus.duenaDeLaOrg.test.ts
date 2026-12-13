/**
 * hz:f65dda20:D4 (founder, 12-dic: dirección B): el perfil describe a la dueña de la organización como la ve el SERVIDOR
 * (`rolVigente`: dueña de la org = OWNER en cada sucursal de esa org), aunque sus fichas digan ADMIN. Así el menú «Organización»,
 * «Control de Stock», «Ir a org» y las sucursales de su org le aparecen solas, sin que cada pantalla pregunte por separado.
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'

jest.mock('jsonwebtoken')
jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayNames: jest.fn(async () => new Map()),
  DEFAULT_ROLE_DISPLAY_NAMES: {},
}))
jest.mock('@/services/master-catalog/masterCatalogAccess.service', () => ({
  resolveMasterCatalogAccess: jest.fn(async () => ({ canRead: false })),
}))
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
  venue: { findMany: jest.Mock }
  organizationModule: { findMany: jest.Mock }
}

function sucursal(id: string, timezone: string, org = 'org-1') {
  return {
    id,
    name: `Sucursal ${id}`,
    slug: id,
    logo: null,
    currency: 'MXN',
    type: 'RESTAURANT',
    status: 'ACTIVE',
    kycStatus: null,
    timezone,
    address: null,
    city: null,
    state: null,
    zipCode: null,
    country: null,
    email: null,
    phone: null,
    organizationId: org,
    organization: { id: org, name: `Org ${org}`, slug: org },
    features: [],
    venueModules: [],
    settings: null,
  }
}

type Membresia = { org: string; rol: 'OWNER' | 'ADMIN' | 'MEMBER' }
type Ficha = { rol: string; venue: ReturnType<typeof sucursal> }

function staffCon(membresias: Membresia[], fichas: Ficha[]) {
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
    organizations: membresias.map((m, i) => ({
      organizationId: m.org,
      role: m.rol,
      isActive: true,
      leftAt: null,
      isPrimary: i === 0,
      organization: { id: m.org, name: m.org, email: 'otro@example.com', onboardingCompletedAt: new Date('2026-01-01') },
    })),
    venues: fichas.map(f => ({ role: f.rol, pin: null, venue: f.venue })),
  }
}

function respuesta() {
  const res: Partial<Response> & { payload?: any } = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn((payload: unknown) => {
    res.payload = payload
    return res
  }) as Response['json']
  res.clearCookie = jest.fn().mockReturnValue(res)
  res.cookie = jest.fn().mockReturnValue(res)
  res.setHeader = jest.fn().mockReturnValue(res)
  return res
}

async function estado() {
  const res = respuesta()
  await getAuthStatus({ cookies: { accessToken: 'valido' } } as unknown as Request, res as Response)
  return res.payload
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'staff-1' })
  db.venueRolePermission.findMany.mockResolvedValue([])
  db.organizationModule.findMany.mockResolvedValue([])
})

const roles = (venues: Array<{ id: string; role?: string }>) => Object.fromEntries(venues.map(v => [v.id, v.role]))

describe('/auth/status: la dueña de la organización con fichas de ADMIN sale como dueña (hz:f65dda20:D4)', () => {
  it('dueña de A con ficha ADMIN en A y en B: OWNER en las sucursales de A (también las que no tiene), ADMIN en B', async () => {
    db.staff.findUnique.mockResolvedValue(
      staffCon(
        [
          { org: 'org-a', rol: 'OWNER' },
          { org: 'org-b', rol: 'MEMBER' },
        ],
        [
          { rol: 'ADMIN', venue: sucursal('a1', 'America/Mexico_City', 'org-a') },
          { rol: 'ADMIN', venue: sucursal('b1', 'America/Mexico_City', 'org-b') },
        ],
      ),
    )
    db.venue.findMany.mockResolvedValue([sucursal('a1', 'America/Mexico_City', 'org-a'), sucursal('a2', 'America/Mexico_City', 'org-a')])
    const payload = await estado()
    expect(payload.user.role).toBe('OWNER')
    expect(roles(payload.user.venues)).toEqual({ a1: 'OWNER', b1: 'ADMIN', a2: 'OWNER' })
    expect(payload.allVenues.map((v: { id: string }) => v.id)).toEqual(['a1', 'a2'])
    expect(db.venue.findMany.mock.calls[0][0].where.organizationId).toEqual({ in: ['org-a'] })
  })

  it('dueña de la org sin ninguna ficha en ella: ve sus sucursales como dueña', async () => {
    db.staff.findUnique.mockResolvedValue(
      staffCon(
        [
          { org: 'org-b', rol: 'MEMBER' },
          { org: 'org-a', rol: 'OWNER' },
        ],
        [{ rol: 'ADMIN', venue: sucursal('b1', 'America/Mexico_City', 'org-b') }],
      ),
    )
    db.venue.findMany.mockResolvedValue([sucursal('a1', 'America/Mexico_City', 'org-a')])
    const payload = await estado()
    expect(roles(payload.user.venues)).toEqual({ b1: 'ADMIN', a1: 'OWNER' })
  })

  it('ADMIN de la organización (no dueña) con fichas ADMIN: igual que antes, ADMIN y sin las demás sucursales', async () => {
    db.staff.findUnique.mockResolvedValue(
      staffCon([{ org: 'org-a', rol: 'ADMIN' }], [{ rol: 'ADMIN', venue: sucursal('a1', 'America/Mexico_City', 'org-a') }]),
    )
    const payload = await estado()
    expect(payload.user.role).toBe('ADMIN')
    expect(roles(payload.user.venues)).toEqual({ a1: 'ADMIN' })
    expect(payload.allVenues).toEqual([])
    expect(db.venue.findMany).not.toHaveBeenCalled()
  })

  it('dueño de sucursal sin ser dueño de la org: igual que antes, OWNER con las sucursales de esa org', async () => {
    db.staff.findUnique.mockResolvedValue(
      staffCon([{ org: 'org-a', rol: 'MEMBER' }], [{ rol: 'OWNER', venue: sucursal('a1', 'America/Mexico_City', 'org-a') }]),
    )
    db.venue.findMany.mockResolvedValue([sucursal('a1', 'America/Mexico_City', 'org-a'), sucursal('a2', 'America/Mexico_City', 'org-a')])
    const payload = await estado()
    expect(payload.user.role).toBe('OWNER')
    expect(roles(payload.user.venues)).toEqual({ a1: 'OWNER', a2: 'OWNER' })
  })
})
