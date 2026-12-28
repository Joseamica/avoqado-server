import type { Server } from 'http'
import request from 'supertest'
import * as clientIp from '@/utils/clientIp'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { LEGAL_VERSIONS } from '@/config/legal'
import { esProspectoDeLanding, signupFromLanding } from '@/services/onboarding/signup.service'
import { avisarRegistroDirecto } from '@/services/onboarding/avisoRegistroDirecto'

const send = jest.fn()
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendOtpCodeEmail: (...args: unknown[]) => send(...args) } }))
jest.mock('@/services/onboarding/avisoRegistroDirecto', () => ({ avisarRegistroDirecto: jest.fn() }))

const base = '/api/v1/dashboard/auth/email-code/'
const suffix = Date.now()
const signup = { legalVersion: LEGAL_VERSIONS.current, utm: { utm_campaign: 'mx_registro_giros_t01', utm_content: 'clases_bici_v9' } }
const addresses: string[] = []
function address() {
  const email = `test-code-${suffix}-${addresses.length}@example.com`
  addresses.push(email)
  return email
}
let server: Server
let venueId: string | undefined
beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
})
beforeEach(() => {
  // Un cliente de prueba distinto por caso. Los reintentos de cada caso sí comparten su cuota.
  jest.spyOn(clientIp, 'ipDelCliente').mockReturnValue('192.0.2.' + (addresses.length + 1))
  jest.mocked(avisarRegistroDirecto).mockClear()
  send.mockReset().mockResolvedValue(true)
})
afterEach(() => {
  jest.restoreAllMocks()
})
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  const ids = (await prisma.staff.findMany({ where: { email: { in: addresses } }, select: { id: true }, take: addresses.length })).map(
    s => s.id,
  )
  const staffId = { in: ids }
  await prisma.otpChallenge.deleteMany({ where: { destination: { in: addresses } } })
  await prisma.session.deleteMany({ where: { staffId } })
  if (venueId) {
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
  }
  await prisma.staffOrganization.deleteMany({ where: { staffId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { email: { in: addresses } } })
})
const post = (path: string, body: object) =>
  request(server)
    .post(base + path)
    .send(body)
async function ask(email: string, intent: 'signup' | 'login' = 'signup', resendOf?: string) {
  const res = await post('request', { email, intent, resendOf }).expect(200)
  expect(res.headers['set-cookie']).toBeUndefined()
  const code = send.mock.calls.at(-1)![1] as string
  expect(code).toMatch(/^\d{6}$/)
  expect(res.body).toEqual({ challengeId: expect.any(String) })
  return { email, code, challengeId: res.body.challengeId as string }
}
const allowResend = (id: string) => prisma.otpChallenge.update({ where: { id }, data: { createdAt: new Date(Date.now() - 35000) } })

it('crea una sola cuenta verificada con consentimiento, conserva su atribución y vuelve a entrar tras configurar', async () => {
  const email = address()
  const signupReceipt = 'a'.repeat(32)
  const proof = { ...(await ask(email)), signupReceipt }
  expect(await prisma.staff.count({ where: { email } })).toBe(0)
  for (let i = 0; i < 3; i++)
    await post('request', { email, intent: 'signup' }).expect(200, { challengeId: proof.challengeId, reused: true })
  expect(send).toHaveBeenCalledTimes(1)
  await post('verify', { ...proof, signup: { legalVersion: 'obsolete' } }).expect(400)
  await post('verify', proof).expect(400)
  expect(await prisma.staff.count({ where: { email } })).toBe(0)
  const pair = await Promise.all([post('verify', { ...proof, signup }), post('verify', { ...proof, signup })])
  expect(pair.map(p => p.status).sort()).toEqual([200, 400])
  const res = pair.find(p => p.status === 200)!
  expect(res.body.businessCreated).toBe(true)
  expect(res.headers['set-cookie']).toEqual(
    expect.arrayContaining([expect.stringMatching(/^accessToken=.*HttpOnly/), expect.stringMatching(/^refreshToken=.*HttpOnly/)]),
  )
  expect(res.body.accessToken).toBeUndefined()
  expect(res.body.user.password).toBeUndefined()
  const { id: staffId, organizationId } = res.body.user
  expect(avisarRegistroDirecto).toHaveBeenCalledWith(staffId, 'correo')
  expect(await prisma.staff.findUniqueOrThrow({ where: { email } })).toMatchObject({
    password: null,
    emailVerified: true,
    emailCodeLogin: true,
  })
  expect(await prisma.onboardingProgress.findUniqueOrThrow({ where: { organizationId } })).toMatchObject({
    wizardVersion: 2,
    termsVersion: signup.legalVersion,
    acquisitionUtm: signup.utm,
  })
  expect(await esProspectoDeLanding(staffId)).toBe(false)
  expect(await signupFromLanding({ email, source: 'landing' })).toMatchObject({ yaEsCliente: true, magicLinkToken: null })
  await allowResend(proof.challengeId)
  const retry = await ask(email)
  const back = await post('verify', { ...retry, signup, signupReceipt }).expect(200)
  expect(back.body).toMatchObject({ businessCreated: false, recoveredSignup: true, user: { id: staffId, organizationId } })
  expect(avisarRegistroDirecto).toHaveBeenCalledTimes(1)
  await allowResend(retry.challengeId)
  await prisma.organization.update({ where: { id: organizationId }, data: { onboardingCompletedAt: new Date() } })
  venueId = (await prisma.venue.create({ data: { organizationId, name: 'Test', slug: 'code-' + suffix, status: 'ACTIVE' } })).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'OWNER', active: true, startDate: new Date() } })
  const login = await post('verify', await ask(email, 'login')).expect(200)
  expect(login.body.businessCreated).toBe(false)
  expect(login.body.recoveredSignup).toBeFalsy()
  expect(login.body.user.venues[0].id).toBe(venueId)
  expect(await prisma.session.findFirstOrThrow({ where: { staffId, venueId } })).toMatchObject({
    authMethod: 'EMAIL_CODE',
    strongAuthAt: null,
  })
})

it('dos reenvíos y una respuesta perdida conservan la creación del mismo formulario', async () => {
  const email = address()
  const signupReceipt = 'a'.repeat(32)
  const first = await ask(email)
  await post('verify', { ...first, signup, signupReceipt }).expect(200)
  await allowResend(first.challengeId)
  const second = await ask(email)
  await allowResend(second.challengeId)
  const third = await ask(email, 'signup', second.challengeId)
  await allowResend(third.challengeId)
  await post('request', { email, intent: 'signup', resendOf: second.challengeId }).expect(200, {
    challengeId: third.challengeId,
    reused: true,
  })
  expect(send).toHaveBeenCalledTimes(3)
  const back = await post('verify', { ...second, code: third.code, signup, signupReceipt }).expect(200)
  expect(back.body).toMatchObject({ businessCreated: false, recoveredSignup: true })
  expect(avisarRegistroDirecto).toHaveBeenCalledTimes(1)
})

it('pedir un acceso no invalida el registro en otra pantalla', async () => {
  const email = address()
  const first = await ask(email)
  await allowResend(first.challengeId)
  const login = await ask(email, 'login')
  await post('verify', login)
    .expect(400)
    .expect(res => expect(res.body.code).toBe('SIGN_UP_FIRST'))
  await post('request', { email, intent: 'signup' }).expect(200, { challengeId: first.challengeId, reused: true })
  await post('verify', { ...first, signup }).expect(200)
})

it('un acceso pedido antes del registro no se recupera como válido después de crear la cuenta', async () => {
  const email = address()
  const early = await ask(email, 'login')
  await allowResend(early.challengeId)
  const registration = await ask(email)
  await post('verify', { ...registration, signup }).expect(200)
  await allowResend(registration.challengeId)
  const current = await ask(email, 'login')
  expect(current.challengeId).not.toBe(early.challengeId)
  await post('verify', current)
    .expect(200)
    .expect(res => expect(res.body.businessCreated).toBe(false))
})

it('un reenvío en tránsito reconoce el alta que terminó durante el envío', async () => {
  const email = address()
  const first = await ask(email)
  await allowResend(first.challengeId)
  const signupReceipt = 'c'.repeat(32)
  send.mockImplementationOnce(async () => {
    await post('verify', { ...first, signup, signupReceipt }).expect(200)
    return true
  })
  const second = await ask(email, 'signup', first.challengeId)
  const retry = await post('verify', { ...second, signup, signupReceipt }).expect(200)
  expect(retry.body).toMatchObject({ businessCreated: false, recoveredSignup: true })
  expect(avisarRegistroDirecto).toHaveBeenCalledTimes(1)
})

it('otro navegador que recibió el mismo reto no hereda la conversión', async () => {
  const email = address()
  const first = await ask(email)
  await post('request', { email, intent: 'signup' }).expect(200, { challengeId: first.challengeId, reused: true })
  await post('verify', { ...first, signup, signupReceipt: 'a'.repeat(32) }).expect(200)
  await allowResend(first.challengeId)
  const second = await ask(email)
  const res = await post('verify', { ...second, signup, signupReceipt: 'b'.repeat(32) }).expect(200)
  expect(res.body).toMatchObject({ businessCreated: false, recoveredSignup: false })
})

it('no autoriza cuentas anteriores ni crea cuentas al iniciar sesión', async () => {
  const email = address()
  const first = await ask(email, 'login')
  await post('verify', first)
    .expect(400)
    .expect(r => expect(r.body.code).toBe('SIGN_UP_FIRST'))
  expect(await prisma.staff.count({ where: { email } })).toBe(0)
  await prisma.staff.create({ data: { email, firstName: 'Test', lastName: '', emailVerified: true } })
  await allowResend(first.challengeId)
  const proof = await ask(email)
  await post('verify', { ...proof, signup })
    .expect(400)
    .expect(r => expect(r.body.code).toBe('USE_SIGN_IN'))
})

it('límites, vencimiento, propósito y reenvío', async () => {
  const email = address()
  const proof = await ask(email)
  const where = { id: proof.challengeId }
  await post('request', { email, intent: 'login' }).expect(429)
  await post('verify', { ...proof, email: address(), signup }).expect(400)
  const bad = proof.code === '000000' ? '000001' : '000000'
  for (let n = 0; n < 5; n++) await post('verify', { ...proof, signup, code: bad }).expect(400)
  await post('verify', { ...proof, signup }).expect(400)
  expect((await prisma.otpChallenge.findUniqueOrThrow({ where })).attempts).toBe(5)
  await allowResend(proof.challengeId)
  const next = await ask(email)
  await allowResend(next.challengeId)
  const last = await ask(email, 'signup', next.challengeId)
  const stale = next.code === last.code ? (Number(last.code) + 1).toString().slice(-6).padStart(6, '0') : next.code
  await post('verify', { ...next, signup, code: stale }).expect(400)
  expect((await prisma.otpChallenge.findUniqueOrThrow({ where: { id: last.challengeId } })).attempts).toBe(1)
  await prisma.otpChallenge.update({ where: { id: last.challengeId }, data: { expiresAt: new Date(0) } })
  await post('verify', { ...last, signup }).expect(400)
  expect(await prisma.staff.count({ where: { email } })).toBe(0)
})

it('el envío fallido permite reintentar y exige JSON', async () => {
  const email = address()
  await request(server)
    .post(base + 'request')
    .type('form')
    .send({ email, intent: 'signup' })
    .expect(415)
  send.mockResolvedValueOnce(false)
  await post('request', { email, intent: 'signup' }).expect(503)
  expect(await prisma.otpChallenge.count({ where: { destination: email } })).toBe(0)
  await ask(email)
})

it('un reenvío fallido deja válido el código que sí llegó y no gasta el cupo', async () => {
  const email = address()
  const first = await ask(email, 'login')
  await allowResend(first.challengeId)
  send.mockResolvedValueOnce(false)
  await post('request', { email, intent: 'login', resendOf: first.challengeId }).expect(503)
  await post('verify', first)
    .expect(400)
    .expect(res => expect(res.body.code).toBe('SIGN_UP_FIRST'))
  await ask(email)
})

it('si ya puso una contraseña, indica entrar con ella', async () => {
  const email = address()
  await prisma.staff.create({
    data: { email, firstName: 'Test', lastName: '', emailVerified: true, password: 'test-hash', emailCodeLogin: true },
  })
  await post('verify', await ask(email, 'login'))
    .expect(400)
    .expect(res => expect(res.body.code).toBe('USE_PASSWORD'))
})
