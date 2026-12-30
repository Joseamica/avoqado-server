/**
 * Parte A (sesiones revocables) — el carril WEB.
 *
 * La Parte A dejó el POS móvil con sesiones revocables, pero el dashboard siguió emitiendo
 * tokens SIN `sid`: el acceso de dueños y gerentes no se puede cancelar. "Cerrar sesión en
 * todos mis dispositivos" no tiene nada que revocar del lado web, y el corte de tokens
 * legacy no puede cerrarse mientras exista un cliente que no sabe emitir `sid`.
 *
 * Este archivo cubre los TRES caminos por los que una persona real entra a un negocio real
 * desde la web: contraseña, Google, y cambiar de sucursal ya estando dentro.
 *
 * 🔴 Dos trampas que ningún tipo cacha, porque todos los parámetros son opcionales:
 *
 * 1. `opts` es el **6º** argumento de `generateAccessToken` (el 5º es `rememberMe`) y el
 *    **5º** de `generateRefreshToken` (el 4º es `venueId`). Ponerlo en el lugar equivocado
 *    rompe "recordarme" en silencio, o manda el `sid` como si fuera un venue.
 * 2. `pos: true` **NO** va aquí. Ese flag baja el access token a 10 minutos porque un POS
 *    tiene su carril de refresco; el dashboard NO refresca (ante un 401 manda al login),
 *    así que marcarlo echaría a los dueños de su panel cada 10 minutos.
 */
import { StaffRole, OrgRole, AuthMethod } from '@prisma/client'
import bcrypt from 'bcryptjs'

jest.mock('../../../../src/utils/prismaClient')
jest.mock('../../../../src/jwt.service')
jest.mock('@/services/auth/session.service')
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}))
jest.mock('../../../../src/services/staffOrganization.service', () => ({
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
  hasOrganizationAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('../../../../src/services/email.service', () => ({
  default: { sendPasswordResetEmail: jest.fn().mockResolvedValue(true), sendEmailVerification: jest.fn().mockResolvedValue(true) },
}))
const GOOGLE_PAYLOAD = {
  sub: 'google-uid-1',
  email: 'duena@negocio.com',
  name: 'Ana Ruiz',
  given_name: 'Ana',
  family_name: 'Ruiz',
  picture: null,
  email_verified: true,
}
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    generateAuthUrl: jest.fn(),
    getToken: jest.fn().mockResolvedValue({ tokens: { id_token: 'id-token' } }),
    verifyIdToken: jest.fn().mockResolvedValue({ getPayload: () => GOOGLE_PAYLOAD }),
  })),
}))
jest.mock('@/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk: jest.fn().mockResolvedValue(undefined),
  lockSeatCap: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('otplib', () => ({
  TOTP: jest.fn().mockImplementation(() => ({ verify: jest.fn().mockResolvedValue({ valid: false }) })),
  NobleCryptoPlugin: jest.fn(),
  ScureBase32Plugin: jest.fn(),
}))

import prisma from '../../../../src/utils/prismaClient'
import * as jwtService from '../../../../src/jwt.service'
import * as sessionService from '@/services/auth/session.service'
import { loginStaff, switchVenueForStaff } from '../../../../src/services/dashboard/auth.service'
import { loginWithGoogle } from '../../../../src/services/dashboard/googleOAuth.service'

// Un servidor con Google configurado: sin GOOGLE_CLIENT_ID el panel rechaza todo token (hz:6bfcd3a1:D1).
process.env.GOOGLE_CLIENT_ID = 'cliente-del-panel'

const mockPrisma = prisma as any
const mockJwt = jwtService as jest.Mocked<typeof jwtService>
const createSessionMock = sessionService.createSession as jest.Mock

const SESSION_ID = 'sess_web_1'
const VENUE_ID = 'venue-1'
const ORG_ID = 'org-1'

describe('Parte A — el dashboard web emite sesiones revocables', () => {
  const validPassword = 'password123'
  let hashedPassword: string

  beforeAll(async () => {
    hashedPassword = await bcrypt.hash(validPassword, 10)
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockJwt.generateAccessToken = jest.fn().mockReturnValue('access')
    mockJwt.generateRefreshToken = jest.fn().mockReturnValue('refresh')
    createSessionMock.mockResolvedValue({ id: SESSION_ID })
    mockPrisma.staff.update = jest.fn().mockResolvedValue({})
    mockPrisma.staff.updateMany = jest.fn().mockResolvedValue({ count: 1 })
    mockPrisma.$queryRaw = jest.fn().mockResolvedValue([{ fallos: 0 }]) // la cuenta de fallos (comprobarContrasena)
    mockPrisma.invitation = { findMany: jest.fn().mockResolvedValue([]) }
    mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) }
    mockPrisma.venueRolePermission = { findMany: jest.fn().mockResolvedValue([]) }
  })

  const staffConVenue = () => ({
    id: 'staff-1',
    email: 'duena@negocio.com',
    password: hashedPassword,
    firstName: 'Ana',
    lastName: 'Ruiz',
    active: true,
    emailVerified: true,
    failedLoginAttempts: 0,
    lockedUntil: null,
    photoUrl: null,
    phone: null,
    createdAt: new Date(),
    lastLoginAt: null,
    venues: [
      {
        venueId: VENUE_ID,
        role: StaffRole.ADMIN,
        venue: {
          id: VENUE_ID,
          name: 'Amaena',
          slug: 'amaena',
          logo: null,
          status: 'ACTIVE',
          kycStatus: 'APPROVED',
          organizationId: ORG_ID,
        },
      },
    ],
    organizations: [
      {
        organizationId: ORG_ID,
        role: OrgRole.MEMBER,
        organization: { id: ORG_ID, name: 'Org', email: 'o@o.com', onboardingCompletedAt: new Date() },
      },
    ],
  })

  describe('personal support after losing the last venue', () => {
    beforeEach(() => {
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue({ ...staffConVenue(), venues: [], organizations: [] })
    })
    it.each(['PASSWORD', 'GOOGLE'])(
      'issues an accredited but venue-less VIEWER session only for explicit support intent through %s',
      async method => {
        if (method === 'PASSWORD')
          await loginStaff({ email: 'duena@negocio.com', password: validPassword, purpose: 'support-whatsapp' } as any)
        else await loginWithGoogle('id-token', false, undefined, 'support-whatsapp')
        expect(createSessionMock).toHaveBeenCalledWith(
          expect.objectContaining({ staffId: 'staff-1', venueId: 'support-personal', strongAuthAt: expect.any(Date) }),
        )
        expect(mockJwt.generateAccessToken).toHaveBeenCalledWith(
          'staff-1',
          'support-personal',
          'support-personal',
          StaffRole.VIEWER,
          undefined,
          { sid: SESSION_ID },
        )
      },
    )
    it('keeps ordinary login without venue access rejected', async () => {
      await expect(loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)).rejects.toMatchObject({
        code: 'NO_VENUE_ACCESS',
      })
      expect(createSessionMock).not.toHaveBeenCalled()
    })
  })
  describe('login con contraseña', () => {
    beforeEach(() => {
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue(staffConVenue())
    })

    it('crea una Session del venue elegido, con authMethod PASSWORD', async () => {
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)

      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(createSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ staffId: 'staff-1', venueId: VENUE_ID, authMethod: AuthMethod.PASSWORD }),
      )
    })

    it('sólo después de comprobar la contraseña acredita el login personal', async () => {
      await expect(loginStaff({ email: 'duena@negocio.com', password: 'incorrecta' } as any)).rejects.toThrow()
      expect(createSessionMock).not.toHaveBeenCalled()
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)
      expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ strongAuthAt: expect.any(Date) }))
    })

    it('🔴 mete el sid como 6º argumento del access token — el 5º sigue siendo rememberMe', async () => {
      await loginStaff({ email: 'duena@negocio.com', password: validPassword, rememberMe: true } as any)

      const args = mockJwt.generateAccessToken.mock.calls[0]
      expect(args[4]).toBe(true) // rememberMe intacto en su posición
      expect(args[5]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
    })

    it('🔴 NO marca pos:true — el dashboard no refresca, y un access de 10 min echaría al dueño de su panel', async () => {
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)

      expect(mockJwt.generateAccessToken.mock.calls[0][5]).not.toHaveProperty('pos', true)
    })

    it('🔴 mete el sid como 5º argumento del refresh token, con el venueId en el 4º', async () => {
      await loginStaff({ email: 'duena@negocio.com', password: validPassword, rememberMe: true } as any)

      const args = mockJwt.generateRefreshToken.mock.calls[0]
      expect(args[2]).toBe(true) // rememberMe
      expect(args[3]).toBe(VENUE_ID) // venueId, que antes iba vacío
      expect(args[4]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
    })

    // hz:627e2d60:D8: al suspender su única sucursal, el dueño ya no podía volver a entrar con contraseña ni a reactivarla.
    it('busca también las suspendidas, sólo donde es dueño o administrador, y nunca las cerradas', async () => {
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)
      const { where } = mockPrisma.staff.findUnique.mock.calls.map((c: any) => c[0].include?.venues).find((v: any) => v?.where?.OR)
      expect(where.OR[1]).toEqual({
        role: { in: [StaffRole.OWNER, StaffRole.ADMIN] },
        venue: { status: { in: ['SUSPENDED', 'ADMIN_SUSPENDED'] } },
      })
      expect(where.OR[0].venue.status.in).not.toContain('SUSPENDED')
    })

    it('con una suspendida y una que opera entra a la que opera; con sólo la suspendida, a ésa', async () => {
      mockPrisma.staffVenue.findMany = jest.fn().mockResolvedValue([]) // con dos sucursales se pregunta a cuál panel entra
      mockPrisma.venue = { ...mockPrisma.venue, findMany: jest.fn().mockResolvedValue([]) }
      const base = staffConVenue()
      const suspendida = { ...base.venues[0], venueId: 'venue-s', venue: { ...base.venues[0].venue, id: 'venue-s', status: 'SUSPENDED' } }
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue({ ...base, venues: [suspendida, base.venues[0]] })
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)
      expect(createSessionMock).toHaveBeenLastCalledWith(expect.objectContaining({ venueId: VENUE_ID }))
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue({ ...base, venues: [suspendida] })
      await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)
      expect(createSessionMock).toHaveBeenLastCalledWith(expect.objectContaining({ venueId: 'venue-s' }))
    })

    it('regresión: sigue devolviendo los dos tokens', async () => {
      const res: any = await loginStaff({ email: 'duena@negocio.com', password: validPassword } as any)

      expect(res.accessToken).toBe('access')
      expect(res.refreshToken).toBe('refresh')
    })
  })

  describe('cambiar de sucursal', () => {
    beforeEach(() => {
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue({
        id: 'staff-1',
        venues: [{ role: StaffRole.ADMIN, venue: { id: 'venue-2' } }],
      })
      mockPrisma.venue = {
        findUnique: jest.fn().mockResolvedValue({ id: 'venue-2', organizationId: ORG_ID, name: 'Sucursal 2', status: 'ACTIVE' }),
      }
      mockPrisma.staffVenue = { findFirst: jest.fn().mockResolvedValue({ role: StaffRole.ADMIN }) }
    })

    it('crea una Session NUEVA, atada al venue DESTINO', async () => {
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2')

      expect(createSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ staffId: 'staff-1', venueId: 'venue-2', authMethod: AuthMethod.PASSWORD }),
      )
    })

    it('🔴 rellena rememberMe (5º) antes de opts (6º) — aquí sólo se pasaban 4 argumentos', async () => {
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2')

      const args = mockJwt.generateAccessToken.mock.calls[0]
      expect(args[3]).toBe(StaffRole.ADMIN) // el rol sigue en su sitio
      expect(args[5]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
    })

    it('el refresh del cambio de sucursal también lleva sid y el venue destino', async () => {
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2')

      const args = mockJwt.generateRefreshToken.mock.calls[0]
      expect(args[3]).toBe('venue-2')
      expect(args[4]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
    })

    it.each([
      ['SUSPENDED', StaffRole.OWNER, true],
      ['SUSPENDED', StaffRole.ADMIN, true],
      ['ADMIN_SUSPENDED', StaffRole.OWNER, true],
      ['SUSPENDED', StaffRole.MANAGER, false],
      ['CLOSED', StaffRole.OWNER, false],
    ])('a una sucursal %s como %s: entra=%s (hz:627e2d60:D8)', async (status, role, entra) => {
      mockPrisma.venue.findUnique.mockResolvedValue({ id: 'venue-2', organizationId: ORG_ID, name: 'Sucursal 2', status })
      mockPrisma.staffVenue.findFirst.mockResolvedValue({ role })
      const cambio = switchVenueForStaff('staff-1', ORG_ID, 'venue-2')
      if (entra) await expect(cambio).resolves.toMatchObject({ accessToken: 'access' })
      else await expect(cambio).rejects.toThrow('La sucursal no está operacional')
      expect(createSessionMock).toHaveBeenCalledTimes(entra ? 1 : 0)
    })

    it('una sesión PIN/POS conserva su origen y no se convierte en un login personal', async () => {
      mockPrisma.session = {
        findUnique: jest.fn().mockResolvedValue({
          id: 'source',
          staffId: 'staff-1',
          authMethod: 'PIN',
          deviceId: 'device',
          revokedAt: null,
          strongAuthAt: null,
        }),
      }
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2', { sid: 'source', origen: 'POS' })
      expect(createSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ authMethod: 'PIN', deviceId: 'device', parentSessionId: 'source', strongAuthAt: null }),
      )
      expect(mockJwt.generateAccessToken.mock.calls[0][5]).toMatchObject({ pos: true })
    })

    it('hereda la fecha personal sin renovarla; una fuente ajena o revocada no emite sesión', async () => {
      const strongAuthAt = new Date(Date.now() - 60_000)
      mockPrisma.session = {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'source', staffId: 'staff-1', authMethod: 'PASSWORD', deviceId: null, revokedAt: null, strongAuthAt }),
      }
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2', { sid: 'source' })
      expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ strongAuthAt, parentSessionId: 'source' }))
      createSessionMock.mockClear()
      mockPrisma.session.findUnique.mockResolvedValueOnce({ id: 'source', staffId: 'other', revokedAt: null })
      await expect(switchVenueForStaff('staff-1', ORG_ID, 'venue-2', { sid: 'source' })).rejects.toThrow()
      mockPrisma.session.findUnique.mockResolvedValueOnce({ id: 'source', staffId: 'staff-1', revokedAt: new Date() })
      await expect(switchVenueForStaff('staff-1', ORG_ID, 'venue-2', { sid: 'source' })).rejects.toThrow()
      expect(createSessionMock).not.toHaveBeenCalled()
    })

    it('una sesión histórica sin fuente no adquiere prueba de contraseña', async () => {
      await switchVenueForStaff('staff-1', ORG_ID, 'venue-2')
      expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ strongAuthAt: null }))
    })
  })

  describe('login con Google', () => {
    // Es el login que muchos duenos usan de verdad, y el relevo de la Parte A ni lo
    // mencionaba: se listaban solo los dos sitios de auth.service.ts. Sin esto, entrar
    // con Google seguiria siendo una puerta con llave que no se puede cancelar.
    beforeEach(() => {
      mockPrisma.staff.findUnique = jest.fn().mockResolvedValue(staffConVenue())
      mockPrisma.staff.findUniqueOrThrow = jest.fn().mockResolvedValue(staffConVenue())
      mockPrisma.invitation = { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) }
      mockPrisma.venue = { findMany: jest.fn().mockResolvedValue([]) }
    })

    it('crea una Session del venue elegido y mete su sid en los dos tokens', async () => {
      await loginWithGoogle('codigo-de-google')

      expect(createSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ staffId: 'staff-1', venueId: VENUE_ID, authMethod: AuthMethod.PASSWORD, strongAuthAt: expect.any(Date) }),
      )
      expect(mockJwt.generateAccessToken.mock.calls[0][5]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
      expect(mockJwt.generateRefreshToken.mock.calls[0][4]).toEqual(expect.objectContaining({ sid: SESSION_ID }))
    })

    it('🔴 tampoco marca pos:true, y conserva el rol en su posicion', async () => {
      await loginWithGoogle('codigo-de-google')

      const args = mockJwt.generateAccessToken.mock.calls[0]
      expect(args[3]).toBe(StaffRole.ADMIN)
      expect(args[5]).not.toHaveProperty('pos', true)
    })
  })
})
