/**
 * Parte A (sesiones revocables) — Task 6.
 *
 * Hasta esta tarea, las sesiones VIVEN en la base y el middleware SABE comprobarlas
 * (Tasks 3 y 5), pero nadie las crea: el login móvil seguía emitiendo tokens sin `sid`,
 * así que "cerrar sesión desde otro lado" no tenía nada que revocar.
 *
 * Este archivo prueba que los DOS caminos de login móvil —contraseña y passkey— crean
 * su `Session` (con el `authMethod` correcto) ANTES de generar los tokens, y que el `id`
 * de esa sesión viaja como `sid` en AMBOS tokens.
 *
 * 🔴 El caso que más importa probar explícitamente: `generateAccessToken` recibe `opts`
 * como 6º argumento (el 5º es `rememberMe`) y `generateRefreshToken` como 5º. Pasar `opts`
 * en el lugar de `rememberMe` rompería "recordarme" en silencio — ningún tipo lo cacha
 * porque `rememberMe` y `opts` son ambos opcionales.
 */
import * as sessionService from '@/services/auth/session.service'
import * as jwtService from '../../../../src/jwt.service'
import prisma from '../../../../src/utils/prismaClient'
import bcrypt from 'bcryptjs'
import { verifyAuthenticationResponse, generateAuthenticationOptions } from '@simplewebauthn/server'
import type { AuthenticationResponseJSON } from '@simplewebauthn/server'
import { loginWithEmail, verifyPasskeyAssertion, generatePasskeyChallenge } from '../../../../src/services/mobile/auth.mobile.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { googleLogin, login, passkeyVerify } from '../../../../src/controllers/mobile/auth.mobile.controller'

jest.mock('@/services/auth/session.service')
jest.mock('@/services/auth/google/paseDeGoogleDelPos', () => ({ leerPaseDeAndroid: jest.fn().mockResolvedValue({ sub: 'g-1' }) }))
jest.mock('@/services/auth/google/cuentaDeGoogle', () => ({ cuentaDeGoogle: jest.fn() }))
jest.mock('@/services/auth/google/ligarCuentaConGoogle', () => ({ ligarCuentaConGoogle: jest.fn().mockResolvedValue({ aplicada: true }) }))

// El módulo real haría una petición WebAuthn de verdad. Sólo nos importa que
// `verifyPasskeyAssertion` reciba una aserción "válida" — la criptografía de WebAuthn
// ya tiene su propia librería que la prueba; aquí no se re-prueba.
jest.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: jest.fn(),
  generateRegistrationOptions: jest.fn(),
  verifyAuthenticationResponse: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
}))

const prismaMock = prisma as any
const createSessionMock = sessionService.createSession as jest.Mock

const VENUE_ID = 'venue_amaena'

const VENUE = {
  id: VENUE_ID,
  name: 'Amaena',
  slug: 'amaena',
  logo: null,
  type: 'SALON',
  status: 'ACTIVE',
  kycStatus: 'APPROVED',
  organizationId: 'org_1',
  timezone: 'America/Mexico_City',
}

function staffVenue(overrides: Record<string, unknown> = {}) {
  return {
    venueId: VENUE_ID,
    role: 'WAITER',
    permissionSetId: null,
    permissionSet: null,
    venue: VENUE,
    ...overrides,
  }
}

function staffFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'staff_heidi',
    email: 'heidi@amaena.com',
    emailVerified: true,
    firstName: 'Heidi',
    lastName: 'Salmeron',
    password: 'hash',
    active: true,
    photoUrl: null,
    phone: null,
    lockedUntil: null,
    failedLoginAttempts: 0,
    createdAt: new Date(),
    lastLoginAt: null,
    venues: [staffVenue()],
    ...overrides,
  }
}

beforeEach(() => {
  jest.spyOn(bcrypt, 'compare').mockImplementation(() => Promise.resolve(true) as any)
  prismaMock.$queryRaw.mockResolvedValue([{ fallos: 0 }]) // `comprobarContrasena`: entró y la cuenta quedó en cero
  jest.spyOn(jwtService, 'generateAccessToken').mockReturnValue('access-token')
  jest.spyOn(jwtService, 'generateRefreshToken').mockReturnValue('refresh-token')
  prismaMock.staff.update.mockResolvedValue({})
  prismaMock.staff.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.venueRolePermission.findMany.mockResolvedValue([])
  prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
  createSessionMock.mockResolvedValue({ id: 'sess-nueva' })
})

describe('login por contraseña — crea Session y emite sid', () => {
  it('crea una Session PASSWORD y mete su id como sid del token', async () => {
    prismaMock.staff.findUnique.mockResolvedValue(staffFixture())

    const r = await loginWithEmail('heidi@amaena.com', 'la-contraseña')

    expect(sessionService.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'staff_heidi', venueId: VENUE_ID, authMethod: 'PASSWORD' }),
    )
    expect(r.accessToken).toBeDefined()
  })

  it('crea la sesión DESPUÉS de resolver el venue operativo, no la primera de la lista', async () => {
    // Dos venues: uno suspendido primero, uno operativo después. Si la sesión se creara
    // ANTES de que pickOperationalVenueForLogin filtre, se abriría sobre el venue equivocado.
    prismaMock.staff.findUnique.mockResolvedValue(
      staffFixture({
        venues: [
          staffVenue({ venueId: 'suspendido', venue: { ...VENUE, id: 'suspendido', status: 'SUSPENDED' } }),
          staffVenue({ venueId: 'operativo', venue: { ...VENUE, id: 'operativo', status: 'ACTIVE' } }),
        ],
      }),
    )

    await loginWithEmail('heidi@amaena.com', 'la-contraseña')

    expect(sessionService.createSession).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'operativo' }))
  })

  it('pasa el MISMO sid a access y refresh token, sin desplazar rememberMe de su lugar', async () => {
    prismaMock.staff.findUnique.mockResolvedValue(staffFixture())
    createSessionMock.mockResolvedValue({ id: 'sess-remember-me' })

    await loginWithEmail('heidi@amaena.com', 'la-contraseña', true)

    // rememberMe (5º arg de access, 3º de refresh) sigue en `true`; `opts` va DESPUÉS, no en su lugar.
    // Task 12: `pos: true` viaja en el access (nunca en el refresh) — el login móvil es siempre POS.
    expect(jwtService.generateAccessToken).toHaveBeenCalledWith('staff_heidi', 'org_1', VENUE_ID, 'WAITER', true, {
      sid: 'sess-remember-me',
      pos: true,
    })
    expect(jwtService.generateRefreshToken).toHaveBeenCalledWith('staff_heidi', 'org_1', true, VENUE_ID, { sid: 'sess-remember-me' })
  })
})

describe('login por passkey — crea Session BIOMETRIC y emite sid', () => {
  const CREDENTIAL = {
    id: 'cred-1',
    rawId: 'cred-1',
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: 'clientData',
      authenticatorData: 'authData',
      signature: 'sig',
    },
  } as unknown as AuthenticationResponseJSON

  beforeEach(() => {
    ;(generateAuthenticationOptions as jest.Mock).mockResolvedValue({
      challenge: 'challenge-abc',
      timeout: 300000,
      userVerification: 'preferred',
    })
    ;(verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 1 },
    })
    prismaMock.staffPasskey.update.mockResolvedValue({})
  })

  async function conUnaAsercionValida(staff: ReturnType<typeof staffFixture>, deviceId?: string) {
    prismaMock.staffPasskey.findUnique.mockResolvedValue({
      id: 'pk_1',
      credentialId: 'cred-1',
      publicKey: Buffer.from('llave-publica-de-prueba').toString('base64'),
      counter: 0,
      deviceType: 'platform',
      staff,
    })
    // El challenge vive en un Map privado del módulo — sembrarlo es la única forma de
    // llegar a verifyPasskeyAssertion sin repetir la criptografía real de WebAuthn.
    const { challengeKey } = await generatePasskeyChallenge()
    return verifyPasskeyAssertion(CREDENTIAL, challengeKey, undefined, deviceId)
  }

  it('descarta la sesión si la llave dejó de estar registrada mientras se completaba la entrada', async () => {
    prismaMock.staff.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(conUnaAsercionValida(staffFixture())).rejects.toThrow('Passkey no registrado')
    expect(sessionService.revokeSession).toHaveBeenCalledWith('sess-nueva', 'passkey_revoked')
  })

  it('crea una Session BIOMETRIC y mete su id como sid del token', async () => {
    const r = await conUnaAsercionValida(staffFixture())

    expect(sessionService.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'staff_heidi', venueId: VENUE_ID, authMethod: 'BIOMETRIC' }),
    )
    expect(r.accessToken).toBeDefined()
  })

  it('🔴 hz:ddfcd1d0:D5 · cada sucursal de la sesión trae si es almacén y si vende (el POS lo guarda para no vender ahí sin red)', async () => {
    const almacen = { ...VENUE, operationalRole: 'CEDIS', salesEnabled: false }

    const r = await conUnaAsercionValida(staffFixture({ venues: [staffVenue({ venue: almacen })] }))

    expect(r.staff.venues[0]).toMatchObject({ operationalRole: 'CEDIS', salesEnabled: false })
    const consulta = prismaMock.staffPasskey.findUnique.mock.calls.at(-1)[0]
    expect(consulta.include.staff.select.venues.include.venue.select).toMatchObject({ operationalRole: true, salesEnabled: true })
  })

  it('🔴 hz:77a30fe8:D8 · una sucursal suspendida llega como «no vende»', async () => {
    const abierta = { ...VENUE, salesEnabled: true }
    const suspendida = { ...VENUE, id: 'venue_otra', status: 'SUSPENDED', salesEnabled: true }

    const r = await conUnaAsercionValida(
      staffFixture({ venues: [staffVenue({ venue: abierta }), staffVenue({ venueId: 'venue_otra', venue: suspendida })] }),
    )

    expect(Object.fromEntries(r.staff.venues.map(v => [v.id, v.salesEnabled]))).toEqual({ [VENUE_ID]: true, venue_otra: false })
  })

  it('hz:23ae0a89:D1 · con dos sucursales, la huella también entra a la última que usó ese aparato y la manda primero', async () => {
    const otra = staffVenue({ venueId: 'venue_otra', venue: { ...VENUE, id: 'venue_otra' }, startDate: new Date('2026-02-01') })
    prismaMock.terminal.findFirst.mockResolvedValueOnce({ venueId: 'venue_otra' })

    const r = await conUnaAsercionValida(staffFixture({ venues: [staffVenue({ startDate: new Date('2026-01-01') }), otra] }), 'tablet-1')

    expect(prismaMock.terminal.findFirst.mock.calls.at(-1)[0].where).toMatchObject({ deviceUid: 'tablet-1' })
    expect(r.selectedVenueId).toBe('venue_otra')
    expect(r.staff.venues.map((v: { id: string }) => v.id)).toEqual(['venue_otra', VENUE_ID])
    expect(sessionService.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ venueId: 'venue_otra', deviceId: 'tablet-1' }))
  })

  it('pasa el sid de la sesión a access y refresh token', async () => {
    createSessionMock.mockResolvedValue({ id: 'sess-passkey' })

    await conUnaAsercionValida(staffFixture())

    expect(jwtService.generateAccessToken).toHaveBeenCalledWith('staff_heidi', 'org_1', VENUE_ID, 'WAITER', undefined, {
      sid: 'sess-passkey',
      pos: true,
    })
    expect(jwtService.generateRefreshToken).toHaveBeenCalledWith('staff_heidi', 'org_1', undefined, VENUE_ID, { sid: 'sess-passkey' })
  })
})

// hz:3171ad3c:D2 · detrás de Cloudflare `req.ip` es el borde; la persona viaja en CF-Connecting-IP.
const IP_DE_LA_PERSONA = '203.0.113.13'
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

describe('app · la bitácora guarda la dirección de la persona', () => {
  it('contraseña', async () => {
    prismaMock.staff.findUnique.mockResolvedValue(staffFixture())
    await login(peticion({ body: { email: 'heidi@amaena.com', password: 'la-contraseña' } }), respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAFF_LOGIN',
        ipAddress: IP_DE_LA_PERSONA,
        data: expect.objectContaining({ method: 'password' }),
      }),
    )
  })

  it('passkey', async () => {
    ;(generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'challenge-ip', timeout: 300000 })
    ;(verifyAuthenticationResponse as jest.Mock).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 1 } })
    prismaMock.staffPasskey.findUnique.mockResolvedValue({ id: 'pk_1', publicKey: 'bGxhdmU=', counter: 0, staff: staffFixture() })
    prismaMock.staffPasskey.update.mockResolvedValue({})
    const { challengeKey } = await generatePasskeyChallenge()
    const body = { credential: { id: 'cred-1', response: {} }, challengeKey }
    await passkeyVerify(peticion({ body }), respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'STAFF_LOGIN', ipAddress: IP_DE_LA_PERSONA, data: expect.objectContaining({ method: 'passkey' }) }),
    )
  })

  it('Google', async () => {
    ;(jest.requireMock('@/services/auth/google/cuentaDeGoogle').cuentaDeGoogle as jest.Mock).mockResolvedValue(staffFixture())
    await googleLogin(peticion({ body: { state: 's', codeVerifier: 'v' } }), respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'STAFF_LOGIN', ipAddress: IP_DE_LA_PERSONA, data: expect.objectContaining({ method: 'google' }) }),
    )
  })
})
