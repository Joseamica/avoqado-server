/**
 * D4 (30-oct): `/auth/status` no mandaba `Venue.timezone`, y el DASHBOARD arma sus sucursales sólo de esta respuesta: todo el panel
 * usaba la hora de CDMX en cualquier sucursal (`activeVenue?.timezone || 'America/Mexico_City'`), también en Tijuana o Cancún.
 * Cada sucursal sale ahora con su zona; una inválida (un legado como «GMT-6») sale como CDMX, porque formatear con una zona
 * inválida truena (`RangeError`) y el panel no puede caerse por eso.
 */
import type { Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'

jest.mock('jsonwebtoken')
jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayNamesForVenues: jest.fn(async () => new Map()),
  DEFAULT_ROLE_DISPLAY_NAMES: {},
}))
jest.mock('@/services/master-catalog/masterCatalogAccess.service', () => ({
  resolveMasterCatalogAccess: jest.fn(async () => ({ canRead: false })),
}))
// «Ver como» pregunta si quien actúa sigue siendo superadmin: aquí sí lo es (el caso contrario lo fija authStatus.verComo.rolVigente).
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminReal: jest.fn(async () => true),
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
  venue: { findMany: jest.Mock }
  organizationModule: { findMany: jest.Mock }
}

function sucursal(id: string, timezone: string) {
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
    organizationId: 'org-1',
    organization: { id: 'org-1', name: 'Org', slug: 'org' },
    features: [],
    venueModules: [],
    settings: null,
  }
}

function staffCon(rol: 'OWNER' | 'SUPERADMIN' | 'MANAGER', venues: ReturnType<typeof sucursal>[]) {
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
        role: rol === 'OWNER' ? 'OWNER' : 'MEMBER',
        isActive: true,
        leftAt: null,
        isPrimary: true,
        organization: { id: 'org-1', name: 'Org', email: 'otro@example.com', onboardingCompletedAt: new Date('2026-01-01') },
      },
    ],
    venues: venues.map(venue => ({ role: rol, pin: null, venue })),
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

const zonas = (venues: Array<{ id: string; timezone?: string }>) => Object.fromEntries(venues.map(v => [v.id, v.timezone]))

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

describe('/auth/status manda la zona horaria de cada sucursal (D4)', () => {
  it('sucursales del usuario: cada una con su zona; una inválida sale como CDMX', async () => {
    db.staff.findUnique.mockResolvedValue(
      staffCon('MANAGER', [sucursal('cancun', 'America/Cancun'), sucursal('legado', 'GMT-6'), sucursal('cdmx', 'America/Mexico_City')]),
    )
    const payload = await estado()
    expect(zonas(payload.user.venues)).toEqual({ cancun: 'America/Cancun', legado: 'America/Mexico_City', cdmx: 'America/Mexico_City' })
    expect(db.staff.findUnique.mock.calls[0][0].select.venues.select.venue.select.timezone).toBe(true)
  })

  it('dueño: las sucursales de su organización también traen su zona (en venues y en allVenues)', async () => {
    db.staff.findUnique.mockResolvedValue(staffCon('OWNER', [sucursal('cdmx', 'America/Mexico_City')]))
    db.venue.findMany.mockResolvedValue([sucursal('cdmx', 'America/Mexico_City'), sucursal('tijuana', 'America/Tijuana')])
    const payload = await estado()
    expect(zonas(payload.user.venues)).toEqual({ cdmx: 'America/Mexico_City', tijuana: 'America/Tijuana' })
    expect(zonas(payload.allVenues)).toEqual({ cdmx: 'America/Mexico_City', tijuana: 'America/Tijuana' })
    expect(db.venue.findMany.mock.calls[0][0].select.timezone).toBe(true)
  })

  it('superadministrador: todas las sucursales del sistema traen su zona', async () => {
    db.staff.findUnique.mockResolvedValue(staffCon('SUPERADMIN', [sucursal('cdmx', 'America/Mexico_City')]))
    db.venue.findMany.mockResolvedValue([sucursal('cdmx', 'America/Mexico_City'), sucursal('cancun', 'America/Cancun')])
    const payload = await estado()
    expect(zonas(payload.allVenues)).toEqual({ cdmx: 'America/Mexico_City', cancun: 'America/Cancun' })
    expect(db.venue.findMany.mock.calls[0][0].select.timezone).toBe(true)
  })

  it('administrador maestro: todas las sucursales traen su zona', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: MASTER_ADMIN_PRINCIPAL_ID })
    db.staff.findUnique.mockResolvedValue(null)
    db.venue.findMany.mockResolvedValue([sucursal('cancun', 'America/Cancun'), sucursal('vacia', '')])
    const payload = await estado()
    expect(zonas(payload.allVenues)).toEqual({ cancun: 'America/Cancun', vacia: 'America/Mexico_City' })
    expect(zonas(payload.user.venues)).toEqual({ cancun: 'America/Cancun', vacia: 'America/Mexico_City' })
  })
})

// hz:c2c36bfb:D3: el PIN de cada sucursal sale en la sesión porque «Mi cuenta» lo enseña a su dueña. En «Ver como» la sesión es
// de OTRA persona: su PIN no debe llegar al navegador de soporte (lo identifica en la terminal) y nada lo registraba.
describe('/auth/status y el PIN (hz:c2c36bfb:D3)', () => {
  const conPin = () => {
    const staff = staffCon('MANAGER', [sucursal('v1', 'America/Mexico_City')])
    staff.venues[0].pin = '4321' as never
    return staff
  }

  it('sesión propia: cada sucursal trae su PIN (regresión: «Mi cuenta» lo usa)', async () => {
    db.staff.findUnique.mockResolvedValue(conPin())
    const r = await estado()
    expect(r.user.venues.find((v: any) => v.id === 'v1').pin).toBe('4321')
  })

  it('🔴 en «Ver como» el PIN de la persona suplantada NO sale (null)', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({
      sub: 'staff-1',
      act: { sub: 'staff-super', role: 'SUPERADMIN', mode: 'user', expiresAt: Math.floor(Date.now() / 1000) + 600, extensionsUsed: 0 },
    })
    db.staff.findUnique.mockResolvedValue(conPin())
    const r = await estado()
    expect(r.user.venues.find((v: any) => v.id === 'v1').pin).toBeNull()
    expect(JSON.stringify(r)).not.toContain('4321')
  })
})

describe('/auth/status le deja al dueño de la organización su sucursal suspendida (hz:627e2d60:D8)', () => {
  it('una heredada (sin puesto propio) sigue en su lista al suspenderla; una cerrada no', async () => {
    const deLaOrganizacion = [
      { ...sucursal('abierta', 'America/Mexico_City'), active: true },
      { ...sucursal('suspendida', 'America/Mexico_City'), active: false, status: 'SUSPENDED' },
      { ...sucursal('suspendida-por-avoqado', 'America/Mexico_City'), active: false, status: 'ADMIN_SUSPENDED' },
      { ...sucursal('cerrada', 'America/Mexico_City'), active: false, status: 'CLOSED' },
    ]
    db.staff.findUnique.mockResolvedValue(staffCon('OWNER', [sucursal('abierta', 'America/Mexico_City')]))
    // Filtra como la base: suspender deja `active: false`.
    db.venue.findMany.mockImplementation(async ({ where }: any) =>
      deLaOrganizacion.filter(v =>
        (where.OR ?? [where]).some(
          (c: any) => (c.active === undefined || c.active === v.active) && (!c.status || c.status.in.includes(v.status)),
        ),
      ),
    )
    const payload = await estado()
    expect(payload.user.venues.map((v: any) => [v.id, v.status, v.role])).toEqual([
      ['abierta', 'ACTIVE', 'OWNER'],
      ['suspendida', 'SUSPENDED', 'OWNER'],
      ['suspendida-por-avoqado', 'ADMIN_SUSPENDED', 'OWNER'],
    ])
  })
})
