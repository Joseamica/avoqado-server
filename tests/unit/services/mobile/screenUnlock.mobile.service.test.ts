/**
 * Destapar el bloqueo de pantalla con red (`screen-unlock`) y aprender el PIN (`screen-lock/learn`).
 *
 * El contrato del diseño (docs/audit/2026-11-30-kiosco-lo-que-falto/bloqueo-final.md del workspace):
 *  - el PIN de quien tiene la sesión destapa SIN tocar la sesión, y se decide ANTES de cualquier relevo con UNA lectura;
 *  - el de otra persona, con `puedeRelevo`, corre el «Cambiar usuario» de hoy con la titular EXCLUIDA de la búsqueda;
 *  - cualquier otro caso es 422 PIN_INCORRECTO (nunca 401: eso es «tu sesión murió»).
 */
import { StaffRole } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient')
jest.mock('@/services/auth/session.service')
jest.mock('@/services/auth/sessionCache')
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { disconnectBySession: jest.fn() },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '../../../../src/utils/prismaClient'
import * as sessionService from '@/services/auth/session.service'
import { learnScreenLockPin, screenUnlock } from '../../../../src/services/mobile/screenUnlock.mobile.service'

const mockPrisma = prisma as any
const revokeSessionMock = sessionService.revokeSession as jest.Mock
const createSessionMock = sessionService.createSession as jest.Mock

const VENUE = 'venue_1'
const SESION = 'sess_titular'
const APARATO = 'tablet-caja-1'
const TITULAR = 'staff_titular'
const OTRA = 'staff_otra'

/** Las filas de StaffVenue del local; `findFirst` honra `pin`, `venueId` y la exclusión de la titular. */
let filas: Array<Record<string, any>>

function fila(staffId: string, pin: string | null, over: Record<string, unknown> = {}) {
  return {
    id: `sv_${staffId}`,
    staffId,
    venueId: VENUE,
    pin,
    pinVersion: 3,
    role: StaffRole.CASHIER,
    active: true,
    permissionSetId: null,
    permissionSet: null,
    staff: { id: staffId, firstName: 'N', lastName: 'A', email: `${staffId}@example.test`, photoUrl: null, phone: null, active: true },
    venue: {
      id: VENUE,
      name: 'Local',
      slug: 'local',
      logo: null,
      type: 'RESTAURANT',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      organizationId: 'org_1',
      timezone: 'America/Mexico_City',
      organization: { onboardingProgress: null },
    },
    ...over,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  filas = [fila(TITULAR, '1111'), fila(OTRA, '2222', { pinVersion: 7 })]
  createSessionMock.mockResolvedValue({ id: 'sess_nueva' })
  revokeSessionMock.mockResolvedValue(1)
  mockPrisma.session = {
    findUnique: jest.fn().mockResolvedValue({ id: SESION, venueId: VENUE, deviceId: APARATO, revokedAt: null }),
  }
  mockPrisma.staffVenue = {
    findUnique: jest.fn(async ({ where }: any) => filas.find(f => f.staffId === where.staffId_venueId.staffId) ?? null),
    findFirst: jest.fn(
      async ({ where }: any) =>
        filas.find(
          f =>
            f.venueId === where.venueId &&
            f.pin === where.pin &&
            f.active &&
            (where.staffId?.not === undefined || f.staffId !== where.staffId.not),
        ) ?? null,
    ),
  }
  mockPrisma.venueRolePermission = { findFirst: jest.fn().mockResolvedValue(null) }
  mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]) }
  mockPrisma.activityLog = { create: jest.fn().mockResolvedValue({}) }
})

const destapar = (pin: string, puedeRelevo: boolean, over: Record<string, unknown> = {}) =>
  screenUnlock({
    venueId: VENUE,
    pin,
    puedeRelevo,
    sesionActualId: SESION,
    staffId: TITULAR,
    deviceId: APARATO,
    // hz:4e87da3e:D2: la app de antes del corte (cierra a la titular en el PIN, como hoy). El corte se prueba abajo.
    app: { plataforma: 'ANDROID', version: '2.25.23' },
    ...over,
  })

describe('screenUnlock', () => {
  it('🔑 PIN de la titular ⇒ UNLOCKED con su versión, SIN tocar la sesión', async () => {
    const r = await destapar('1111', true)
    expect(r).toEqual({ result: 'UNLOCKED', pinVersion: `sv_${TITULAR}:3` })
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(mockPrisma.staffVenue.findFirst).not.toHaveBeenCalled() // ni siquiera busca a otra persona
  })

  it('PIN de la titular con puedeRelevo=false también destapa', async () => {
    await expect(destapar('1111', false)).resolves.toEqual({ result: 'UNLOCKED', pinVersion: `sv_${TITULAR}:3` })
  })

  it('🔑 PIN de otra persona con puedeRelevo ⇒ SWITCHED con la forma de switch-user y la versión de quien entra', async () => {
    const r: any = await destapar('2222', true)
    expect(r.result).toBe('SWITCHED')
    expect(r.pinVersion).toBe(`sv_${OTRA}:7`)
    expect(r).toHaveProperty('accessToken')
    expect(r).toHaveProperty('refreshToken')
    expect(r.user.id).toBe(OTRA)
    expect(revokeSessionMock).toHaveBeenCalledWith(SESION, expect.stringContaining('switch'), expect.anything())
    // 🔴 La búsqueda del relevo EXCLUYE a la titular.
    expect(mockPrisma.staffVenue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: { not: TITULAR } }) }),
    )
  })

  it('🔴 PIN de otra persona SIN puedeRelevo ⇒ 422 PIN_INCORRECTO y nada se toca', async () => {
    await expect(destapar('2222', false)).rejects.toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO', message: 'PIN incorrecto' })
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('PIN que no es de nadie ⇒ 422 PIN_INCORRECTO (no 401: la sesión sigue viva)', async () => {
    await expect(destapar('9999', true)).rejects.toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO' })
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 el PIN de la titular cambió a la mitad (se leyó el viejo y teclea el nuevo): NUNCA releva a la titular', async () => {
    // La lectura de la titular (para decidir UNLOCKED) ve el PIN viejo; la búsqueda del relevo ya vería el nuevo.
    mockPrisma.staffVenue.findUnique.mockResolvedValueOnce(fila(TITULAR, '1111'))
    filas = [fila(TITULAR, '5555'), fila(OTRA, '2222')]
    await expect(destapar('5555', true)).rejects.toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO' })
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('titular dada de baja en la sucursal: su PIN no destapa', async () => {
    filas = [fila(TITULAR, '1111', { active: false }), fila(OTRA, '2222')]
    await expect(destapar('1111', false)).rejects.toMatchObject({ statusCode: 422 })
  })

  it('🔴 pide la MISMA sesión viva y el MISMO aparato que switch-user', async () => {
    await expect(destapar('1111', true, { sesionActualId: null })).rejects.toMatchObject({ statusCode: 401 })
    await expect(destapar('1111', true, { deviceId: 'otra-tablet' })).rejects.toMatchObject({ statusCode: 401 })
    mockPrisma.session.findUnique.mockResolvedValueOnce({ id: SESION, venueId: VENUE, deviceId: null, revokedAt: null })
    await expect(destapar('1111', true)).rejects.toMatchObject({ statusCode: 403, code: 'SESSION_WITHOUT_DEVICE' })
    // Una sesión de PIN es de su sucursal; la de contraseña puede cambiarse de sucursal (develop, 30-nov) y ésa sí pasa.
    mockPrisma.session.findUnique.mockResolvedValueOnce({
      id: SESION,
      venueId: 'otro',
      deviceId: APARATO,
      revokedAt: null,
      authMethod: 'PIN',
    })
    await expect(destapar('1111', true)).rejects.toMatchObject({ statusCode: 401 })
  })
})

describe('learnScreenLockPin', () => {
  it('PIN de quien tiene la sesión ⇒ su versión', async () => {
    await expect(learnScreenLockPin({ venueId: VENUE, staffId: TITULAR, pin: '1111' })).resolves.toEqual({ pinVersion: `sv_${TITULAR}:3` })
  })

  it.each(['2222', '9999'])('otro PIN (%s) ⇒ 422', async pin => {
    await expect(learnScreenLockPin({ venueId: VENUE, staffId: TITULAR, pin })).rejects.toMatchObject({
      statusCode: 422,
      code: 'PIN_INCORRECTO',
    })
  })

  it('sin PIN asignado ⇒ 422', async () => {
    filas = [fila(TITULAR, null)]
    await expect(learnScreenLockPin({ venueId: VENUE, staffId: TITULAR, pin: '1111' })).rejects.toMatchObject({ statusCode: 422 })
  })
})

describe('screenUnlock — relevo al primer uso (hz:4e87da3e:D2)', () => {
  it('🔴 SWITCHED con la app 2.25.24: la titular NO se cierra en el PIN; la sesión de quien entra nace pendiente', async () => {
    // La titular opera en ESTA sucursal; su lista de sucursales con llave es una columna que siempre trae lista (`[]` por omisión).
    mockPrisma.session.findFirst = jest.fn().mockResolvedValue({ id: SESION, venueId: VENUE, venuesConLlave: [] })
    const r: any = await destapar('2222', true, { app: { plataforma: 'ANDROID', version: '2.25.24' } })

    expect(r.result).toBe('SWITCHED')
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ pendienteDeUso: true, parentSessionId: SESION }),
      expect.anything(),
    )
  })

  it('SWITCHED con la app 2.25.23: la titular se cierra en el PIN, como hoy', async () => {
    await destapar('2222', true)

    expect(revokeSessionMock).toHaveBeenCalledWith(SESION, 'switch_user', expect.anything())
    expect(createSessionMock.mock.calls[0][0].pendienteDeUso).toBeFalsy()
  })
})
