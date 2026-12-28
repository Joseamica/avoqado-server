import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import prisma from '@/utils/prismaClient'
import { passkeyRegisterChallenge, passkeyRegisterVerify } from '@/controllers/mobile/auth.mobile.controller'
import { comprobarContrasena } from '@/services/auth/comprobarContrasena'
import {
  generatePasskeyChallenge,
  generatePasskeyRegistrationOptions,
  verifyPasskeyRegistration,
} from '@/services/mobile/auth.mobile.service'

jest.mock('@/services/auth/comprobarContrasena')
jest.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: jest.fn(),
  generateRegistrationOptions: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
}))

const p = prisma as any
const credential = {} as RegistrationResponseJSON
const alta = () => generatePasskeyRegistrationOptions('staff_1', 'actual')

beforeEach(() => {
  jest.clearAllMocks()
  p.staff.findUnique.mockResolvedValue({ id: 'staff_1', email: 'test@example.com', active: true, password: 'hash', lockedUntil: null })
  p.staffPasskey.findMany.mockResolvedValue([])
  p.staffPasskey.create.mockResolvedValue({ id: 'pk', credentialId: 'cred' })
  jest.mocked(comprobarContrasena).mockResolvedValue(true)
  ;(generateRegistrationOptions as jest.Mock).mockResolvedValue({ challenge: 'alta', user: { id: 'user' } })
  ;(generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'entrada' })
  ;(verifyRegistrationResponse as jest.Mock).mockResolvedValue({
    verified: true,
    registrationInfo: { credential: { id: 'cred', publicKey: new Uint8Array([1]), counter: 0 } },
  })
})

it('pide la contraseña actual y respeta el control de intentos', async () => {
  await expect(generatePasskeyRegistrationOptions('staff_1', undefined)).rejects.toThrow('contraseña')
  jest.mocked(comprobarContrasena).mockResolvedValueOnce(false)
  await expect(alta()).rejects.toThrow('contraseña')
  expect(comprobarContrasena).toHaveBeenCalledTimes(1)
  expect(generateRegistrationOptions).not.toHaveBeenCalled()
})

it('el alta corresponde a una persona y se usa una sola vez', async () => {
  const login = await generatePasskeyChallenge()
  const { challengeKey } = await alta()
  await expect(verifyPasskeyRegistration('staff_1', credential, login.challengeKey)).rejects.toThrow()
  await expect(verifyPasskeyRegistration('staff_1', credential)).rejects.toThrow()
  await expect(verifyPasskeyRegistration('staff_2', credential, challengeKey)).rejects.toThrow()
  expect(verifyRegistrationResponse).not.toHaveBeenCalled()
  p.$queryRaw.mockResolvedValueOnce([{ password: 'hash' }])
  await verifyPasskeyRegistration('staff_1', credential, challengeKey)
  await expect(verifyPasskeyRegistration('staff_1', credential, challengeKey)).rejects.toThrow()
  expect(p.staffPasskey.create).toHaveBeenCalledTimes(1)
  expect(p.staffPasskey.create).toHaveBeenCalledWith({ data: expect.objectContaining({ staffId: 'staff_1', credentialId: 'cred' }) })
})

it('si la contraseña cambió durante el alta hay que empezar de nuevo', async () => {
  const { challengeKey } = await alta()
  p.$queryRaw.mockResolvedValueOnce([{ password: 'nuevo' }])
  await expect(verifyPasskeyRegistration('staff_1', credential, challengeKey)).rejects.toThrow('contraseña')
  expect(p.staffPasskey.create).not.toHaveBeenCalled()
})

it.each([true, false])('alta móvil con credencial anidada = %s', async anidada => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const authContext = { userId: 'staff_1', venueId: 'venue' }
  await passkeyRegisterChallenge({ authContext } as never, res as never, next)
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
  next.mockClear()
  await passkeyRegisterChallenge({ authContext, body: { password: 'actual' } } as never, res as never, next)
  expect(comprobarContrasena).toHaveBeenCalledWith(expect.objectContaining({ id: 'staff_1' }), 'actual', 'venue')
  const { challengeKey } = res.json.mock.calls[0][0]
  const datos = { id: 'cred', response: {} }
  const body = { ...(anidada ? { credential: datos } : datos), challengeKey }
  p.$queryRaw.mockResolvedValueOnce([{ password: 'hash' }])
  await passkeyRegisterVerify({ authContext, body } as never, res as never, next)
  expect(next).not.toHaveBeenCalled()
  expect(verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({ response: expect.objectContaining(datos) }))
  expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ success: true, passkey: expect.objectContaining({ id: 'pk' }) }))
})
