/**
 * «Entrar con Google en el POS» (hz:6bfcd3a1:D1) — una sola forma de armar la sesión del POS.
 * `emitirSesionDelPos` es lo que hacen los pasos 5–9 del login por contraseña; el método
 * ('password' | 'google') decide el AuthMethod, qué se limpia y qué se anota en la bitácora.
 */
import * as sessionService from '@/services/auth/session.service'
import * as jwtService from '../../../../src/jwt.service'
import logger from '@/config/logger'
import prisma from '../../../../src/utils/prismaClient'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { emitirSesionDelPos, STAFF_DEL_LOGIN_POS } from '../../../../src/services/mobile/auth.mobile.service'

jest.mock('@/services/auth/session.service')
jest.mock('@/services/auth/refreshGrant.service', () => ({ issueGrant: jest.fn(), rotateGrant: jest.fn() }))
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const prismaMock = prisma as any
const createSessionMock = sessionService.createSession as jest.Mock

const VENUE = {
  id: 'venue_1',
  name: 'Negocio',
  slug: 'negocio',
  logo: null,
  type: 'SALON',
  status: 'ACTIVE',
  kycStatus: 'APPROVED',
  organizationId: 'org_1',
  timezone: 'America/Mexico_City',
}

const staff: any = {
  id: 'staff_1',
  email: 'a@b.com',
  emailVerified: true,
  firstName: 'A',
  lastName: 'B',
  password: 'hash',
  googleId: 'g-1',
  active: true,
  photoUrl: null,
  phone: null,
  lockedUntil: null,
  failedLoginAttempts: 3,
  createdAt: new Date(),
  lastLoginAt: null,
  venues: [{ venueId: 'venue_1', role: 'WAITER', permissionSetId: null, permissionSet: null, venue: VENUE }],
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(jwtService, 'generateAccessToken').mockReturnValue('access-token')
  jest.spyOn(jwtService, 'generateRefreshToken').mockReturnValue('refresh-token')
  prismaMock.staff.update.mockResolvedValue({})
  prismaMock.venueRolePermission.findMany.mockResolvedValue([])
  prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
  createSessionMock.mockResolvedValue({ id: 'sess-1' })
})

describe('emitirSesionDelPos', () => {
  it('google: sesión GOOGLE y STAFF_LOGIN method google', async () => {
    const r = await emitirSesionDelPos(staff, 'google', undefined, undefined)

    expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ staffId: 'staff_1', authMethod: 'GOOGLE' }))
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'STAFF_LOGIN', data: expect.objectContaining({ method: 'google' }) }),
    )
    expect(r.selectedVenueId).toBe('venue_1')
  })

  // La cuenta de fallos sólo la escribe `comprobarContrasena` (hz:99e19f75:D13): limpiarla aquí borraría un bloqueo que llegó en medio.
  it.each(['password', 'google'] as const)('%s no toca failedLoginAttempts ni lockedUntil', async metodo => {
    await emitirSesionDelPos(staff, metodo, undefined, undefined)
    const data = prismaMock.staff.update.mock.calls[0][0].data
    expect(data).toHaveProperty('lastLoginAt')
    expect(data).not.toHaveProperty('failedLoginAttempts')
    expect(data).not.toHaveProperty('lockedUntil')
  })

  it('password: sesión PASSWORD y STAFF_LOGIN method password', async () => {
    await emitirSesionDelPos(staff, 'password', undefined, undefined)
    expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ authMethod: 'PASSWORD' }))
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ method: 'password' }) }))
  })

  it.each(['password', 'google'] as const)('%s: rememberMe y deviceId llegan a createSession y a los tokens', async metodo => {
    await emitirSesionDelPos(staff, metodo, true, 'dev-1')
    expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-1' }))
    expect(jwtService.generateAccessToken).toHaveBeenCalledWith('staff_1', 'org_1', 'venue_1', 'WAITER', true, { sid: 'sess-1', pos: true })
    expect(jwtService.generateRefreshToken).toHaveBeenCalledWith('staff_1', 'org_1', true, 'venue_1', { sid: 'sess-1' })
  })

  it.each(['password', 'google'] as const)('%s: el log de éxito lleva el id, nunca el correo', async metodo => {
    ;(logger.info as jest.Mock).mockClear()
    await emitirSesionDelPos(staff, metodo, undefined, undefined)
    const logged = JSON.stringify((logger.info as jest.Mock).mock.calls)
    expect(logged).toContain('staff_1')
    expect(logged).not.toContain('a@b.com')
  })
})

// hz:ddfcd1d0:D5 · CEDIS fase 0 (S11): contraseña y Google traen, por sucursal, si es almacén y si vende. Campos nuevos: los
// demás no cambian, y una app vieja los ignora.
describe('emitirSesionDelPos · la marca de almacén viaja en la sesión', () => {
  it('🔴 la consulta del login pide las dos marcas', () => {
    expect(STAFF_DEL_LOGIN_POS.venues.include.venue.select).toMatchObject({ operationalRole: true, salesEnabled: true })
  })

  it.each(['password', 'google'] as const)('🔴 %s: cada sucursal trae operationalRole y salesEnabled', async metodo => {
    const almacen = { ...staff, venues: [{ ...staff.venues[0], venue: { ...VENUE, operationalRole: 'CEDIS', salesEnabled: false } }] }

    const r = await emitirSesionDelPos(almacen, metodo, undefined, undefined)

    expect(r.staff.venues[0]).toMatchObject({ id: 'venue_1', operationalRole: 'CEDIS', salesEnabled: false })
  })

  // hz:77a30fe8:D8: la lista trae también la suspendida, y la app se puede cambiar a ella: ahí tiene que ver «no vende».
  it.each(['password', 'google'] as const)('🔴 %s: una sucursal suspendida llega como «no vende»', async metodo => {
    const con = (id: string, status: string) => ({
      ...staff.venues[0],
      venueId: id,
      venue: { ...VENUE, id, status, operationalRole: 'STORE', salesEnabled: true },
    })
    const dos = { ...staff, venues: [con('venue_1', 'ACTIVE'), con('venue_2', 'SUSPENDED')] } as typeof staff

    const r = await emitirSesionDelPos(dos, metodo, undefined, undefined)

    expect(Object.fromEntries(r.staff.venues.map(v => [v.id, v.salesEnabled]))).toEqual({ venue_1: true, venue_2: false })
  })
})
