/**
 * Google sign-in that accepts an invitation must land the SAME data as the password path.
 *
 * There are two implementations of "accept this invitation": `invitation.service.acceptInvitation`
 * (the /invite/:token form) and the branch inside `googleOAuth.service.loginWithGoogle` that
 * creates a Staff row when an invited person signs in with Google for the first time. They drifted:
 * the Google branch hardcoded OrgRole.MEMBER, ignored `inviteToAllVenues` and `requirePin`, never
 * set `acceptedById`, and wrote no ActivityLog. Same invitation, different account — depending only
 * on which button the person happened to click.
 *
 * These tests pin the parity. They also cover the plain WAITER case that already worked, so the
 * parity fixes can't quietly break the common path.
 */
import { InvitationStatus, OrgRole, StaffRole } from '@prisma/client'

// --- Google ---------------------------------------------------------------------------------
const GOOGLE_PAYLOAD = {
  sub: 'google-uid-1',
  email: 'Invited@Test.com', // deliberately mixed case — everything downstream must lowercase it
  name: 'Invited Person',
  given_name: 'Invited',
  family_name: 'Person',
  picture: 'https://example.test/pic.png',
  email_verified: true,
}

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    generateAuthUrl: jest.fn().mockReturnValue('https://accounts.google.test/auth'),
    getToken: jest.fn().mockResolvedValue({ tokens: { id_token: 'id-token' } }),
    verifyIdToken: jest.fn().mockResolvedValue({ getPayload: () => GOOGLE_PAYLOAD }),
  })),
}))

// --- Mutable fixture state, reset per test --------------------------------------------------
interface MockState {
  invitation: any
  existingStaff: any
  orgVenues: { id: string }[]
  staffAfterCreate: any
  pendingInvitations: any[]
}

const state: MockState = {
  invitation: null,
  existingStaff: null,
  orgVenues: [],
  staffAfterCreate: null,
  pendingInvitations: [],
}

// Writes we assert on
const txStaffCreate = jest.fn()
const txStaffOrganizationCreate = jest.fn()
const txStaffVenueCreateMany = jest.fn()
const txInvitationUpdate = jest.fn()
const transactionRuns = jest.fn()
// Dos lecturas con candado: la invitación viva y vigente (hz:77148fd2:D2; vacío = la cancelaron o venció en medio) y, con «a todas», las
// sucursales de su organización en ese momento: cada intento las vuelve a leer (hz:be88a847:D1).
const txQueryRaw = jest.fn()
const leerConCandado = (sql: readonly string[]) =>
  Promise.resolve(sql.join('?').includes('"Invitation"') ? [{ organizationId: 'org-1' }] : state.orgVenues)
const txStaffVenueFindFirst = jest.fn().mockResolvedValue(null)

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: {
      findUnique: jest.fn(() => Promise.resolve(state.existingStaff)),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invitation: {
      findFirst: jest.fn(() => Promise.resolve(state.invitation)),
      findMany: jest.fn(() => Promise.resolve(state.pendingInvitations)),
    },
    $transaction: jest.fn(async (cb: any, opciones?: any) => {
      // La relectura tras aceptar (`releerCuenta`) va en su propia foto: no es otra alta.
      if (!opciones?.isolationLevel) transactionRuns()
      const tx = {
        staff: { create: txStaffCreate, findUnique: () => Promise.resolve(state.staffAfterCreate) },
        staffOrganization: { create: txStaffOrganizationCreate },
        staffVenue: { createMany: txStaffVenueCreateMany, findFirst: txStaffVenueFindFirst },
        invitation: { updateMany: txInvitationUpdate },
        $queryRaw: txQueryRaw,
      }
      return cb(tx)
    }),
  },
}))

// Entra al panel de todas las que le dieron: eso lo prueba su propio archivo (hz:e255fb63:D1).
jest.mock('@/services/access/accesoAlPanel', () => ({
  ...jest.requireActual('@/services/access/accesoAlPanel'),
  primeraConPanel: jest.fn(async (_staffId: string, fichas: unknown[]) => fichas[0]),
}))

const assertCanAddSeatsBulk = jest.fn().mockResolvedValue(undefined)
const lockSeatCap = jest.fn().mockResolvedValue(undefined)
jest.mock('../../../src/services/access/seatCap.service', () => ({ assertCanAddSeatsBulk, lockSeatCap }))

// Parte A (sesiones revocables): loginWithGoogle ahora crea una `Session` antes de emitir
// los tokens. El mock de prisma de este archivo enumera sus modelos a mano y no incluye
// `session`, asi que el servicio real reventaria aqui por una razon que no tiene nada que
// ver con lo que este archivo prueba (la paridad al aceptar una invitacion).
jest.mock('@/services/auth/session.service', () => ({
  createSession: jest.fn().mockResolvedValue({ id: 'sess_google_test' }),
}))

// Y por la MISMA razon, un piso mas abajo: al cerrar el P2 de la auditoria del 2026-08-30, este
// carril tambien emite su `RefreshGrant` — sin el, el refresh token lleva `sid` pero no tiene
// familia, y `rotateGrant` lo lee como reutilizado y REVOCA la sesion en su primer uso. El mock
// de prisma de arriba enumera sus modelos a mano y `refreshGrant` no esta, asi que se mockea el
// servicio, igual que la linea de arriba. Es la trampa del mock con lista fija: el error que sale
// (`Cannot read properties of undefined`) no menciona por ningun lado lo que se agrego.
jest.mock('@/services/auth/refreshGrant.service', () => ({
  issueGrant: jest.fn().mockResolvedValue(undefined),
}))

const logAction = jest.fn()
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction }))

jest.mock('../../../src/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('access-token'),
  generateRefreshToken: jest.fn().mockReturnValue('refresh-token'),
}))
jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/services/staffOrganization.service', () => ({
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
}))

import { loginWithGoogle } from '../../../src/services/dashboard/googleOAuth.service'
import {
  GOOGLE_OAUTH_STATE_COOKIE,
  googleOAuthCallback,
  googleOneTapLogin,
} from '../../../src/controllers/dashboard/googleOAuth.controller'

// Un servidor con Google configurado: sin GOOGLE_CLIENT_ID el panel rechaza todo token (hz:6bfcd3a1:D1).
process.env.GOOGLE_CLIENT_ID = 'cliente-del-panel'

// --- Fixture builders -----------------------------------------------------------------------
const ORG_VENUE = {
  id: 'venue-1',
  name: 'Main Venue',
  slug: 'main-venue',
  logo: null,
  status: 'ACTIVE',
  organizationId: 'org-1',
  organization: { id: 'org-1', name: 'Test Org', email: 'owner@org.test', onboardingCompletedAt: new Date() },
}

function buildInvitation(overrides: Record<string, any> = {}) {
  return {
    id: 'inv-1',
    token: 'invite-token',
    email: 'invited@test.com',
    role: StaffRole.WAITER,
    status: InvitationStatus.PENDING,
    expiresAt: new Date(Date.now() + 86_400_000),
    organizationId: 'org-1',
    venueId: 'venue-1',
    invitedById: 'inviter-1',
    permissions: null,
    requirePin: false,
    venue: ORG_VENUE,
    ...overrides,
  }
}

/** The refetched staff the service returns once the transaction committed. */
function buildStaffAfterCreate(venueIds: string[], role: StaffRole = StaffRole.WAITER) {
  return {
    id: 'new-staff-1',
    email: 'invited@test.com',
    firstName: 'Invited',
    lastName: 'Person',
    photoUrl: GOOGLE_PAYLOAD.picture,
    active: true,
    googleId: GOOGLE_PAYLOAD.sub,
    organizations: [{ organizationId: 'org-1', organization: ORG_VENUE.organization }],
    venues: venueIds.map(id => ({
      staffId: 'new-staff-1',
      venueId: id,
      role,
      active: true,
      venue: { id, name: `Venue ${id}`, slug: id, logo: null, status: 'ACTIVE', organizationId: 'org-1' },
    })),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  txStaffCreate.mockResolvedValue({ id: 'new-staff-1' })
  txStaffOrganizationCreate.mockResolvedValue({})
  txStaffVenueCreateMany.mockResolvedValue({ count: 1 })
  txInvitationUpdate.mockResolvedValue({ count: 1 })
  txQueryRaw.mockImplementation(leerConCandado)

  state.invitation = buildInvitation()
  state.existingStaff = null
  state.orgVenues = [{ id: 'venue-1' }]
  state.staffAfterCreate = buildStaffAfterCreate(['venue-1'])
  state.pendingInvitations = []
})

describe('loginWithGoogle — invitation acceptance parity with the password path', () => {
  // hz:4f44541a:D1 (y hz:d37ead4e:D1): una invitación SUPERADMIN vieja de quien ya no es superadmin no da acceso de plataforma,
  // tampoco al entrar por primera vez con Google (este camino no pasa por acceptInvitation).
  describe('invitación SUPERADMIN', () => {
    it('no crea la cuenta si quien invitó ya no es superadmin de verdad', async () => {
      state.invitation = buildInvitation({ role: StaffRole.SUPERADMIN })
      txStaffVenueFindFirst.mockResolvedValue(null)

      await expect(loginWithGoogle('id-token', false)).rejects.toMatchObject({
        statusCode: 403,
        message: 'Esta invitación ya no es válida. Pide una nueva a quien te invitó.',
      })
      expect(txStaffVenueFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { staffId: 'inviter-1', role: StaffRole.SUPERADMIN, active: true, staff: { active: true } },
        }),
      )
      expect(txStaffCreate).not.toHaveBeenCalled()
      expect(txStaffVenueCreateMany).not.toHaveBeenCalled()
    })

    it('sí la crea si quien invitó sigue siendo superadmin', async () => {
      state.invitation = buildInvitation({ role: StaffRole.SUPERADMIN })
      state.staffAfterCreate = buildStaffAfterCreate(['venue-1'], StaffRole.SUPERADMIN)
      txStaffVenueFindFirst.mockResolvedValue({ id: 'sv-inviter' })

      await loginWithGoogle('id-token', false)

      expect(txStaffVenueCreateMany.mock.calls[0][0].data[0]).toEqual(expect.objectContaining({ role: StaffRole.SUPERADMIN }))
    })

    it('a una invitación normal no le busca a quien invitó', async () => {
      await loginWithGoogle('id-token', false)

      expect(txStaffVenueFindFirst).not.toHaveBeenCalled()
    })
  })

  describe('organization role', () => {
    it('makes an OWNER invitation an OWNER at the organization level', async () => {
      state.invitation = buildInvitation({ role: StaffRole.OWNER })
      state.staffAfterCreate = buildStaffAfterCreate(['venue-1'], StaffRole.OWNER)

      await loginWithGoogle('id-token', false)

      expect(txStaffOrganizationCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ role: OrgRole.OWNER }) }),
      )
    })

    it('still makes a non-OWNER invitation a MEMBER (regression)', async () => {
      await loginWithGoogle('id-token', false)

      expect(txStaffOrganizationCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ role: OrgRole.MEMBER }) }),
      )
    })

    it('hz:f5c19a81:D1: la membresía va a la organización de la fila YA bloqueada (el traslado se llevó la invitación)', async () => {
      txQueryRaw.mockResolvedValueOnce([{ organizationId: 'org-nueva' }])

      await loginWithGoogle('id-token', false)

      expect(txStaffOrganizationCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ organizationId: 'org-nueva' }) }),
      )
    })

    it('records who invited them on the org membership', async () => {
      await loginWithGoogle('id-token', false)

      expect(txStaffOrganizationCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ joinedById: 'inviter-1' }) }),
      )
    })
  })

  describe('inviteToAllVenues', () => {
    it('grants every venue in the org when the invitation carries the flag', async () => {
      state.invitation = buildInvitation({ role: StaffRole.OWNER, permissions: { inviteToAllVenues: true } })
      state.orgVenues = [{ id: 'venue-1' }, { id: 'venue-2' }, { id: 'venue-3' }]
      state.staffAfterCreate = buildStaffAfterCreate(['venue-1', 'venue-2', 'venue-3'], StaffRole.OWNER)

      await loginWithGoogle('id-token', false)

      const created = txStaffVenueCreateMany.mock.calls[0][0].data
      expect(created.map((r: any) => r.venueId).sort()).toEqual(['venue-1', 'venue-2', 'venue-3'])
      // Seat cap is checked for the whole set, excluding this invite's own pending row.
      expect(assertCanAddSeatsBulk).toHaveBeenCalledWith(['venue-1', 'venue-2', 'venue-3'], {
        primaryVenueId: 'venue-1',
        excludeInvitationId: 'inv-1',
        db: lockSeatCap.mock.calls[0][0], // la misma conexión que el candado (hz:fcd47470:D2)
      })
    })

    it('🔴 counts the seats inside the accept tx: its invitation row, then the venue seat-cap lock (final review #8)', async () => {
      state.invitation = buildInvitation({ role: StaffRole.OWNER, permissions: { inviteToAllVenues: true } })
      state.orgVenues = [{ id: 'venue-1' }, { id: 'venue-2' }]
      state.staffAfterCreate = buildStaffAfterCreate(['venue-1', 'venue-2'], StaffRole.OWNER)

      await loginWithGoogle('id-token', false)

      expect((txQueryRaw.mock.calls[0][0] as string[]).join('?')).toContain('FOR UPDATE')
      expect(lockSeatCap).toHaveBeenCalledWith(expect.objectContaining({ $queryRaw: txQueryRaw }), ['venue-1', 'venue-2'])
      expect(txQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(lockSeatCap.mock.invocationCallOrder[0])
      expect(lockSeatCap.mock.invocationCallOrder[0]).toBeLessThan(assertCanAddSeatsBulk.mock.invocationCallOrder[0])
      expect(assertCanAddSeatsBulk.mock.invocationCallOrder[0]).toBeLessThan(txStaffVenueCreateMany.mock.invocationCallOrder[0])
    })

    it('hz:be88a847:D1: tras un 40P01 vuelve a leer las sucursales; la que borraron en medio ya no entra', async () => {
      state.invitation = buildInvitation({ role: StaffRole.OWNER, permissions: { inviteToAllVenues: true } })
      state.orgVenues = [{ id: 'venue-1' }, { id: 'venue-borrada' }]
      state.staffAfterCreate = buildStaffAfterCreate(['venue-1'], StaffRole.OWNER)
      txStaffVenueCreateMany.mockImplementationOnce(async () => {
        state.orgVenues = [{ id: 'venue-1' }]
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      })

      await loginWithGoogle('id-token', false)

      expect(transactionRuns).toHaveBeenCalledTimes(2)
      expect(txStaffVenueCreateMany.mock.calls.map(([{ data }]) => data.map((r: any) => r.venueId))).toEqual([
        ['venue-1', 'venue-borrada'],
        ['venue-1'],
      ])
    })

    it('grants only the invitation venue without the flag (regression)', async () => {
      await loginWithGoogle('id-token', false)

      const created = txStaffVenueCreateMany.mock.calls[0][0].data
      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({ venueId: 'venue-1', role: StaffRole.WAITER, active: true })
    })
  })

  describe('requirePin', () => {
    it('does NOT auto-accept — a PIN cannot be captured in an OAuth redirect', async () => {
      state.invitation = buildInvitation({ requirePin: true })
      state.staffAfterCreate = buildStaffAfterCreate([]) // no venue granted
      state.pendingInvitations = [
        {
          id: 'inv-1',
          token: 'invite-token',
          role: StaffRole.WAITER,
          venue: { id: 'venue-1', name: 'Main Venue' },
          organization: { id: 'org-1', name: 'Test Org' },
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ]

      const result = await loginWithGoogle('id-token', false)

      // Account created so the person can get in...
      expect(txStaffCreate).toHaveBeenCalled()
      // ...but the invitation is untouched and no venue was granted.
      expect(txInvitationUpdate).not.toHaveBeenCalled()
      expect(txStaffVenueCreateMany).not.toHaveBeenCalled()
      expect(assertCanAddSeatsBulk).not.toHaveBeenCalled()

      // It comes back as pending so the frontend routes them to /invite/:token to enter the PIN.
      expect(result.pendingInvitations).toHaveLength(1)
      expect(result.pendingInvitations?.[0].token).toBe('invite-token')
      expect(logAction).not.toHaveBeenCalled()
    })

    it('🔴 con PIN, si la cancelaron o venció entre leerla y crear la cuenta, no crea cuenta ni membresía (hz:77148fd2:D2)', async () => {
      state.invitation = buildInvitation({ requirePin: true })
      txQueryRaw.mockResolvedValueOnce([])

      await expect(loginWithGoogle('id-token', false)).rejects.toMatchObject({ code: 'INVITATION_NOT_PENDING' })
      expect(txStaffCreate).not.toHaveBeenCalled()
      expect(txStaffOrganizationCreate).not.toHaveBeenCalled()
      // La revisión exige vigencia, no sólo PENDING.
      expect((txQueryRaw.mock.calls[0][0] as string[]).join('?')).toContain('"expiresAt" > NOW()')
    })

    it('auto-accepts when no PIN is required (regression)', async () => {
      await loginWithGoogle('id-token', false)

      expect(txInvitationUpdate).toHaveBeenCalled()
      expect(txStaffVenueCreateMany).toHaveBeenCalled()
    })
  })

  // hz:99e19f75:D15: se registró sola, no terminó su alta y otro negocio la invitó.
  describe('quien no tiene una sucursal abierta se entera de su invitación', () => {
    const viva = {
      id: 'inv-9',
      token: 'token-9',
      role: StaffRole.WAITER,
      venue: { id: 'venue-9', name: 'Otro negocio' },
      organization: { id: 'org-9', name: 'Otra organización' },
      expiresAt: new Date(Date.now() + 86_400_000),
    }
    const conSuAltaAMedias = (venueIds: string[], role: StaffRole = StaffRole.OWNER) => {
      const staff: any = buildStaffAfterCreate(venueIds, role)
      staff.organizations[0].organization = { ...ORG_VENUE.organization, email: staff.email, onboardingCompletedAt: null }
      staff.venues.forEach((sv: any) => (sv.venue.status = 'ONBOARDING'))
      return staff
    }

    it.each([
      ['sin sucursal todavía', []],
      ['con la sucursal provisional de su alta', ['provisional']],
    ])('dueña con su alta a medias, %s', async (_caso, venueIds) => {
      state.existingStaff = conSuAltaAMedias(venueIds)
      state.pendingInvitations = [viva]

      const result = await loginWithGoogle('id-token', false)

      expect(result.pendingInvitations).toEqual([expect.objectContaining({ token: 'token-9', venueName: 'Otro negocio' })])
    })

    it('mesera cuya única sucursal cerró: también se entera (la contraseña ya la avisaba)', async () => {
      const staff = buildStaffAfterCreate(['cerrada'])
      staff.venues[0].venue.status = 'CLOSED'
      state.existingStaff = staff
      state.pendingInvitations = [viva]

      expect((await loginWithGoogle('id-token', false)).pendingInvitations?.[0].token).toBe('token-9')
    })

    it.each([
      ['ya tiene una sucursal abierta', () => buildStaffAfterCreate(['venue-1'], StaffRole.OWNER)],
      ['es empleada de una sucursal que apenas se está dando de alta', () => conSuAltaAMedias(['venue-1'], StaffRole.WAITER)],
    ])('no la desvía si %s', async (_caso, staff) => {
      state.existingStaff = staff()
      state.pendingInvitations = [viva]

      expect((await loginWithGoogle('id-token', false)).pendingInvitations).toBeUndefined()
    })
  })

  describe('audit trail', () => {
    it('stamps acceptedById on the invitation', async () => {
      await loginWithGoogle('id-token', false)

      expect(txInvitationUpdate).toHaveBeenCalledWith({
        where: { id: 'inv-1', status: InvitationStatus.PENDING },
        data: expect.objectContaining({
          status: InvitationStatus.ACCEPTED,
          acceptedById: 'new-staff-1',
        }),
      })
    })

    // 🔴 Same race as the password path (Codex, 28-sep): this path reads the invitation even BEFORE the transaction, so a
    // revocation in between (Free seat cap, or an admin) was overwritten by the ACCEPTED write. Now the accept aborts.
    it('🔴 an invitation revoked in the meantime is not overwritten: the accept aborts', async () => {
      txInvitationUpdate.mockResolvedValueOnce({ count: 0 })

      await expect(loginWithGoogle('id-token', false)).rejects.toThrow('ya no está disponible')
      expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'INVITATION_ACCEPTED' }))
    })

    it('writes an ActivityLog row so the owner audit screen can see the accept', async () => {
      await loginWithGoogle('id-token', false)

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'INVITATION_ACCEPTED',
          entity: 'Invitation',
          entityId: 'inv-1',
          staffId: 'new-staff-1',
          venueId: 'venue-1',
          data: expect.objectContaining({ via: 'GOOGLE_OAUTH', role: StaffRole.WAITER }),
        }),
      )
    })
  })

  describe('atomicity', () => {
    it('creates staff, org membership, venues and the accept inside ONE transaction', async () => {
      await loginWithGoogle('id-token', false)

      expect(transactionRuns).toHaveBeenCalledTimes(1)
      // All four writes went through the tx client, not the global one.
      expect(txStaffCreate).toHaveBeenCalledTimes(1)
      expect(txStaffOrganizationCreate).toHaveBeenCalledTimes(1)
      expect(txStaffVenueCreateMany).toHaveBeenCalledTimes(1)
      expect(txInvitationUpdate).toHaveBeenCalledTimes(1)
    })

    it('normalizes the Google email to lowercase before creating the account', async () => {
      await loginWithGoogle('id-token', false)

      expect(txStaffCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ email: 'invited@test.com' }) }))
    })
  })

  describe('regressions on the non-invitation paths', () => {
    it('rejects a Google sign-in with no account and no invitation', async () => {
      state.invitation = null

      await expect(loginWithGoogle('id-token', false)).rejects.toThrow(/No invitation found/i)
      expect(txStaffCreate).not.toHaveBeenCalled()
    })

    it('logs an existing staff member in without touching any invitation', async () => {
      state.existingStaff = buildStaffAfterCreate(['venue-1'])

      const result = await loginWithGoogle('id-token', false)

      expect(result.isNewUser).toBe(false)
      expect(result.accessToken).toBe('access-token')
      expect(transactionRuns).not.toHaveBeenCalled()
      expect(txInvitationUpdate).not.toHaveBeenCalled()
      // This used to assert `logAction` was never called, which only meant "no invitation
      // was touched" for as long as a plain login wrote nothing. A sign-in now DOES leave a
      // row (the access log), so the assertion has to say what it actually means: that no
      // invitation acceptance was recorded.
      expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'INVITATION_ACCEPTED' }))
      expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_LOGIN', staffId: 'new-staff-1' }))
    })
  })
})

// hz:3171ad3c:D2 · detrás de Cloudflare `req.ip` es el borde; la persona viaja en CF-Connecting-IP.
const IP_DE_LA_PERSONA = '203.0.113.12'
const peticion = (over: Record<string, unknown> = {}, cabeceras: Record<string, string> = {}) =>
  ({
    body: {},
    params: {},
    cookies: {},
    ip: '172.70.0.1',
    get: () => undefined,
    ...over,
    headers: { 'cf-connecting-ip': IP_DE_LA_PERSONA, ...cabeceras },
  }) as any
const respuesta = () => {
  const res: any = {}
  for (const k of ['status', 'json', 'cookie', 'clearCookie']) res[k] = jest.fn(() => res)
  return res
}

describe('panel con Google · la bitácora guarda la dirección de la persona', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    state.existingStaff = buildStaffAfterCreate(['venue-1'])
  })

  it('botón de Google', async () => {
    const req = peticion({ cookies: { [GOOGLE_OAUTH_STATE_COOKIE]: 'estado' }, body: { token: 'id-token', state: 'estado' } })
    await googleOAuthCallback(req, respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_LOGIN', ipAddress: IP_DE_LA_PERSONA }))
  })

  it('One Tap', async () => {
    await googleOneTapLogin(peticion({ body: { credential: 'id-token' } }), respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_LOGIN', ipAddress: IP_DE_LA_PERSONA }))
  })
})
