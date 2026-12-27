/**
 * hz:89b928ef:D1 — `/auth/status` no pasa por `authenticateTokenMiddleware`: si dijera «autenticado» a un token SUPERADMIN
 * que la API ya rechaza (401), el panel iría del login al inicio y de regreso, en ciclo (la lección de hz:f26b3afc:D2).
 * Confirma al superadmin del token con el mismo ayudante que el middleware; MASTER_ADMIN queda exento.
 */
const staffMock = { findUnique: jest.fn() }
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { staff: staffMock } }))
jest.mock('@/utils/passwordChangeGuard', () => ({
  motivoDeSesionInvalidada: jest.fn(async () => null),
  mensajeDeCorte: jest.requireActual('@/utils/passwordChangeGuard').mensajeDeCorte,
}))
jest.mock('@/services/auth/sessionCache', () => ({ isSessionAliveCached: jest.fn(async () => true) }))
jest.mock('@/utils/tokenRevocation', () => ({ isJtiRevoked: jest.fn(async () => false) }))
jest.mock('@/services/access/rolVigente', () => ({
  esSuperadminDeLaSesion: jest.fn(),
  esSuperadminReal: jest.fn(),
  rolVigente: jest.fn(),
  superadminPorConfirmar: jest.requireActual('@/services/access/rolVigente').superadminPorConfirmar,
}))
jest.mock('@/services/access/sesionDeSuperadmin', () => ({ superadminSinSesion: jest.fn(async () => false) }))

import { StaffRole } from '@prisma/client'
import { generateAccessToken } from '@/jwt.service'
import { isSessionAliveCached } from '@/services/auth/sessionCache'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { superadminSinSesion } from '@/services/access/sesionDeSuperadmin'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'

function fakeResponse() {
  const res: any = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  res.clearCookie = jest.fn().mockReturnValue(res)
  res.cookie = jest.fn().mockReturnValue(res)
  return res
}

const request = (t: string) => ({ cookies: { accessToken: t } }) as never

beforeEach(() => {
  jest.clearAllMocks()
  staffMock.findUnique.mockResolvedValue({ id: 'staff-super', organizations: [], venues: [] })
})

it('🔴 token SUPERADMIN de alguien que ya no lo es: no autenticado, cookie borrada y no se busca su perfil', async () => {
  jest.mocked(esSuperadminReal).mockResolvedValue(false)
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-super', 'org-1', 'venue-1', StaffRole.SUPERADMIN)), res)

  expect(esSuperadminReal).toHaveBeenCalledWith('staff-super')
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, user: null }))
  expect(res.clearCookie).toHaveBeenCalledWith('accessToken')
  expect(staffMock.findUnique).not.toHaveBeenCalled()
})

it('regresión: superadmin de verdad sigue a buscar su perfil', async () => {
  jest.mocked(esSuperadminReal).mockResolvedValue(true)
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-super', 'org-1', 'venue-1', StaffRole.SUPERADMIN)), res)

  expect(staffMock.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'staff-super', active: true } }))
  // Codex r1: la rama de D1 no contestó (el resto del flujo con este perfil mínimo no importa aquí).
  expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Ya no eres SUPERADMIN. Inicia sesión de nuevo.' }))
})

it('🔴 la base no contesta al confirmar al superadmin: 503 SIN borrar la cookie y sin buscar el perfil', async () => {
  jest.mocked(esSuperadminReal).mockRejectedValue(new Error('db down'))
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-super', 'org-1', 'venue-1', StaffRole.SUPERADMIN)), res)

  expect(res.status).toHaveBeenCalledWith(503)
  expect(res.clearCookie).not.toHaveBeenCalled()
  expect(staffMock.findUnique).not.toHaveBeenCalled()
})

it('🔴 Codex r1 #2: el perfil sólo se busca de una persona ACTIVA (dada de baja ⇒ «no autenticado»)', async () => {
  staffMock.findUnique.mockResolvedValue(null) // lo que devuelve la base para `{ id, active: true }` de alguien dado de baja
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-dueno', 'org-1', 'venue-1', StaffRole.OWNER)), res)

  expect(staffMock.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'staff-dueno', active: true } }))
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, user: null }))
  expect(res.clearCookie).toHaveBeenCalledWith('accessToken')
})

it('regresión: un token de dueño no consulta el superadmin', async () => {
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-dueno', 'org-1', 'venue-1', StaffRole.OWNER)), res)

  expect(esSuperadminReal).not.toHaveBeenCalled()
})

it('regresión: MASTER_ADMIN no consulta el superadmin', async () => {
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('MASTER_ADMIN', 'org-1', 'venue-1', StaffRole.SUPERADMIN)), res)

  expect(esSuperadminReal).not.toHaveBeenCalled()
})

it('🔴 hz:4c6cc82a:D1: la cuenta de un SUPERADMIN sin su sesión guardada: no autenticado, cookie borrada y sin perfil', async () => {
  jest.mocked(superadminSinSesion).mockResolvedValueOnce(true)
  const res = fakeResponse()
  const req = request(generateAccessToken('staff-super', 'org-1', 'venue-1', StaffRole.OWNER))

  await getAuthStatus(req, res)

  expect(superadminSinSesion).toHaveBeenCalledWith(expect.objectContaining({ sub: 'staff-super' }), req)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, user: null }))
  expect(res.clearCookie).toHaveBeenCalledWith('accessToken')
  expect(staffMock.findUnique).not.toHaveBeenCalled()
})

it('hz:4c6cc82a:D1: no se pudo saber quién es superadmin: 503 SIN borrar la cookie', async () => {
  jest.mocked(superadminSinSesion).mockRejectedValueOnce(new Error('db down'))
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-dueno', 'org-1', 'venue-1', StaffRole.OWNER)), res)

  expect(res.status).toHaveBeenCalledWith(503)
  expect(res.clearCookie).not.toHaveBeenCalled()
})

it('🔴 Codex plan r1 #3: la base falla al preguntar por la sesión: 503 SIN borrar la cookie', async () => {
  jest.mocked(isSessionAliveCached).mockRejectedValueOnce(new Error('db down'))
  const res = fakeResponse()

  await getAuthStatus(request(generateAccessToken('staff-dueno', 'org-1', 'venue-1', StaffRole.OWNER, false, { sid: 's-1' })), res)

  expect(res.status).toHaveBeenCalledWith(503)
  expect(res.clearCookie).not.toHaveBeenCalled()
})
