/**
 * El callback de Google pasa el sobre de ALTA al servicio sólo cuando es válido, con la IP real
 * del visitante (no la del borde de Cloudflare), y descarta en silencio lo que no valida.
 */
jest.mock('@/services/dashboard/googleOAuth.service', () => ({ loginWithGoogle: jest.fn() }))

import { googleOAuthCallback, GOOGLE_OAUTH_STATE_COOKIE } from '@/controllers/dashboard/googleOAuth.controller'
import { loginWithGoogle } from '@/services/dashboard/googleOAuth.service'

const login = loginWithGoogle as jest.Mock

// Todas estas peticiones vienen de un navegador que SÍ empezó el login (el state coincide con su cookie):
// lo que se prueba aquí es el sobre del alta. El state tiene su propia prueba (googleOAuth.state.test.ts).
const STATE = 'state-de-este-navegador'

function llamar(body: Record<string, unknown>) {
  const res = { cookie: jest.fn(), clearCookie: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const req = {
    body: { state: STATE, ...body },
    cookies: { [GOOGLE_OAUTH_STATE_COOKIE]: STATE },
    headers: { 'cf-connecting-ip': '201.1.2.3' },
    ip: '172.70.0.1',
    get: () => undefined,
  } as never
  return googleOAuthCallback(req, res as never, next).then(() => ({ res, next }))
}

beforeEach(() => {
  jest.clearAllMocks()
  login.mockResolvedValue({ accessToken: 'a', refreshToken: 'r', staff: { id: 's' }, isNewUser: true })
})

it('🔴 el sobre del alta viaja al servicio con la campaña, los UTM limpios y la versión legal', async () => {
  await llamar({
    code: 'c-1',
    signup: { legalVersion: 'v1-2026-09-17', launchCampaignCode: 'pos-22-mx', utm: { utm_source: 'google', basura: 'x' } },
  })
  expect(login).toHaveBeenCalledWith(
    'c-1',
    true,
    // el schema compartido lo sube a forma de código; `findClaimableByCodeOrSlug` lo vuelve a probar como slug
    expect.objectContaining({ legalVersion: 'v1-2026-09-17', launchCampaignCode: 'POS-22-MX', utm: { utm_source: 'google' } }),
    undefined,
    undefined,
    '201.1.2.3',
  )
})

it('🔴 sin sobre, es un inicio de sesión normal (el servicio conserva el 403 para correos desconocidos)', async () => {
  await llamar({ code: 'c-1' })
  expect(login).toHaveBeenCalledWith('c-1', true, undefined, undefined, undefined, '201.1.2.3')
})

it('un sobre que no es un objeto se trata como ausente, nunca como alta', async () => {
  await llamar({ code: 'c-1', signup: 'crea-un-negocio' })
  expect(login).toHaveBeenCalledWith('c-1', true, undefined, undefined, undefined, '201.1.2.3')
})

it('un código de campaña basura se descarta sin tumbar el alta', async () => {
  await llamar({ code: 'c-1', signup: { launchCampaignCode: '<script>' } })
  expect(login.mock.calls[0][2]).toMatchObject({ launchCampaignCode: undefined })
})

it('🔴 la liga de un plan oculto viaja en el sobre; una mal escrita se descarta sin tumbar el alta', async () => {
  await llamar({ code: 'c-1', signup: { ligaDelPlan: 'Zx_9-aQ4bT7kLm2NpR5sWd' } })
  await llamar({ code: 'c-2', signup: { legalVersion: 'v1-2026-09-17', ligaDelPlan: 'con espacio' } })
  expect(login.mock.calls[0][2].ligaDelPlan).toBe('Zx_9-aQ4bT7kLm2NpR5sWd')
  expect(login.mock.calls[1][2]).toMatchObject({ legalVersion: 'v1-2026-09-17' })
  expect(login.mock.calls[1][2].ligaDelPlan).toBeUndefined()
})

it('🔴 la IP del consentimiento es la del visitante, no la del borde de Cloudflare', async () => {
  await llamar({ code: 'c-1', signup: { legalVersion: 'v1-2026-09-17' } })
  expect(login.mock.calls[0][2]).toMatchObject({ ipAddress: '201.1.2.3' })
})

// ── Lo que la pantalla necesita para NO adivinar ──
// 🔴 La pantalla decidía «alta nueva» con `isNewUser`, que también es true cuando la cuenta nace de
// una INVITACIÓN: un empleado invitado que entraba con Google desde /signup contaba como conversión
// del anuncio y lo mandaban a configurar un negocio que no tiene.
it('🔴 responde `businessCreated` tal cual lo decide el servicio (una invitación NO es un negocio)', async () => {
  login.mockResolvedValue({ accessToken: 'a', refreshToken: 'r', staff: { id: 's' }, isNewUser: true, businessCreated: false })
  const { res } = await llamar({ code: 'c-1' })
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ isNewUser: true, businessCreated: false }))
})

it('un servicio que no dice nada se lee como «no se creó negocio», nunca como alta', async () => {
  const { res } = await llamar({ code: 'c-1' })
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ businessCreated: false }))
})

it('las invitaciones pendientes llegan a la pantalla (antes el controlador las tiraba)', async () => {
  const pendientes = [{ id: 'inv-1', token: 't-1', role: 'WAITER', venueName: 'Café', venueId: 'v-1' }]
  login.mockResolvedValue({ accessToken: 'a', refreshToken: 'r', staff: { id: 's' }, isNewUser: false, pendingInvitations: pendientes })
  const { res } = await llamar({ code: 'c-1' })
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ pendingInvitations: pendientes }))
})
