/**
 * hz:4c6cc82a:D1 · en la terminal, el PIN de un SUPERADMIN abre una sesión guardada y sus entradas la llevan; renovar la exige, la
 * conserva y NUNCA crea una. A los demás puestos no les cambia nada.
 */
jest.mock('@/services/access/sesionDeSuperadmin', () => ({
  superadminSinSesion: jest.fn(async () => false),
  esPersonaSuperadmin: jest.fn(),
}))
jest.mock('@/services/auth/session.service', () => ({ createSession: jest.fn(async () => ({ id: 's-nueva' })), revokeSession: jest.fn() }))
jest.mock('@/services/auth/sessionCache', () => ({ invalidateSession: jest.fn() }))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, default: { disconnectBySession: jest.fn() } }))
jest.mock('@/utils/passwordChangeGuard', () => ({ motivoDeSesionInvalidada: jest.fn(async () => null), mensajeDeCorte: jest.fn() }))

import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { esPersonaSuperadmin, superadminSinSesion } from '@/services/access/sesionDeSuperadmin'
import { createSession, revokeSession } from '@/services/auth/session.service'
import { invalidateSession } from '@/services/auth/sessionCache'
import { refreshAccessToken, staffLogout, staffSignIn } from '@/services/tpv/auth.tpv.service'
import { generateAccessToken, generateRefreshToken } from '@/security'

const db = prisma as any
const fila = (role: string) => ({
  id: 'sv-1',
  staffId: 'st-1',
  venueId: 'v-1',
  role,
  permissions: null,
  staff: { id: 'st-1', firstName: 'A', lastName: 'B', active: true },
  venue: { id: 'v-1', name: 'V', status: 'ACTIVE', organizationId: 'o-1', salesEnabled: true },
})
const base = { userId: 'st-1', staffId: 'st-1', venueId: 'v-1', orgId: 'o-1', terminalSerialNumber: 'AVQD-1' }
const leer = (t: string) => jwt.decode(t) as Record<string, unknown>

beforeEach(() => {
  jest.clearAllMocks()
  db.staffVenue.findFirst.mockResolvedValue(fila('SUPERADMIN'))
  db.staffVenue.update.mockResolvedValue({})
  db.terminal.findUnique.mockResolvedValue({ id: 't-1', status: 'ACTIVE', activatedAt: new Date(), venueId: 'v-1' })
  db.loyaltyConfig.findUnique.mockResolvedValue(null)
  db.venueRoleConfig.findMany.mockResolvedValue([])
  db.venue.findMany.mockResolvedValue([])
  jest.mocked(superadminSinSesion).mockResolvedValue(false)
  jest.mocked(esPersonaSuperadmin).mockResolvedValue(true)
})

describe('PIN', () => {
  it('SUPERADMIN: guarda su sesión y las dos entradas la llevan', async () => {
    const r = await staffSignIn('v-1', '1234', 'AVQD-1')
    expect(createSession).toHaveBeenCalledWith({ staffId: 'st-1', venueId: 'v-1', authMethod: 'PIN' })
    expect(leer(r.accessToken)).toMatchObject({ sub: 'st-1', sid: 's-nueva', terminalSerialNumber: 'AVQD-1' })
    expect(leer(r.refreshToken)).toMatchObject({ type: 'refresh', sid: 's-nueva' })
  })

  it('lo acaban de ascender y la lista de 60 s todavía no lo trae: también', async () => {
    jest.mocked(esPersonaSuperadmin).mockResolvedValue(false)
    expect(leer((await staffSignIn('v-1', '1234', 'AVQD-1')).accessToken).sid).toBe('s-nueva')
  })

  it('es SUPERADMIN en otra sucursal y aquí tiene otro puesto: también', async () => {
    db.staffVenue.findFirst.mockResolvedValue(fila('WAITER'))
    expect(leer((await staffSignIn('v-1', '1234', 'AVQD-1')).accessToken).sid).toBe('s-nueva')
  })

  it('regresión: un mesero entra igual que siempre, sin sesión', async () => {
    db.staffVenue.findFirst.mockResolvedValue(fila('WAITER'))
    jest.mocked(esPersonaSuperadmin).mockResolvedValue(false)
    const r = await staffSignIn('v-1', '1234', 'AVQD-1')
    expect(createSession).not.toHaveBeenCalled()
    expect(leer(r.accessToken)).not.toHaveProperty('sid')
    expect(leer(r.refreshToken)).not.toHaveProperty('sid')
  })
})

describe('renovar', () => {
  it('conserva la sesión con que entró, sin crear otra', async () => {
    const r = await refreshAccessToken(generateRefreshToken({ ...base, role: 'SUPERADMIN', sid: 's-1' }))
    expect(superadminSinSesion).toHaveBeenCalledWith({ sub: 'st-1', role: 'SUPERADMIN', sid: 's-1' })
    expect(leer(r.accessToken).sid).toBe('s-1')
    expect(createSession).not.toHaveBeenCalled()
  })

  it('🔴 SUPERADMIN sin sesión: no renueva y no nace ninguna', async () => {
    jest.mocked(superadminSinSesion).mockResolvedValue(true)
    await expect(refreshAccessToken(generateRefreshToken({ ...base, role: 'SUPERADMIN' }))).rejects.toMatchObject({ statusCode: 401 })
    expect(createSession).not.toHaveBeenCalled()
  })

  it('regresión: un mesero sin sesión renueva igual', async () => {
    db.staffVenue.findFirst.mockResolvedValue(fila('WAITER'))
    const r = await refreshAccessToken(generateRefreshToken({ ...base, role: 'WAITER' }))
    expect(leer(r.accessToken)).not.toHaveProperty('sid')
  })
})

describe('salir', () => {
  it('cierra la sesión que trae', async () => {
    await staffLogout(generateAccessToken({ ...base, role: 'SUPERADMIN', sid: 's-1' }))
    expect(revokeSession).toHaveBeenCalledWith('s-1', 'logout')
    expect(invalidateSession).toHaveBeenCalledWith('s-1', 'logout')
    expect(socketManager.disconnectBySession).toHaveBeenCalledWith('s-1')
  })

  it('que falle cerrarla no impide salir', async () => {
    jest.mocked(revokeSession).mockRejectedValueOnce(new Error('db down'))
    await expect(staffLogout(generateAccessToken({ ...base, role: 'SUPERADMIN', sid: 's-1' }))).resolves.toMatchObject({
      message: 'Logout successful',
    })
  })

  it('regresión: sin sesión no toca nada', async () => {
    await staffLogout(generateAccessToken({ ...base, role: 'WAITER' }))
    expect(revokeSession).not.toHaveBeenCalled()
  })
})
