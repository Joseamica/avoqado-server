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
import { logAction } from '../../../../src/services/dashboard/activity-log.service' // mockeado global en setup.ts

const mockPrisma = prisma as any
const revokeSessionMock = sessionService.revokeSession as jest.Mock
const createSessionMock = sessionService.createSession as jest.Mock

const VENUE = 'venue_1'
const SESION = 'sess_titular'
const APARATO = 'tablet-caja-1'
const TITULAR = 'staff_titular'
const OTRA = 'staff_otra'
const REV = 'crevision000000000000000a'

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
            (where.id === undefined || f.id === where.id) &&
            (where.staffId?.not === undefined || f.staffId !== where.staffId.not),
        ) ?? null,
    ),
  }
  mockPrisma.plantillaDactilar = { findUnique: jest.fn().mockResolvedValue({ venueId: VENUE, revision: REV, quitadaAt: null }) }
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
    expect(r).toEqual({ result: 'UNLOCKED', pinVersion: `sv_${TITULAR}:3`, credencialDeRelevo: expect.any(String) })
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(mockPrisma.staffVenue.findFirst).not.toHaveBeenCalled() // ni siquiera busca a otra persona
  })

  it('PIN de la titular con puedeRelevo=false también destapa', async () => {
    await expect(destapar('1111', false)).resolves.toEqual({
      result: 'UNLOCKED',
      pinVersion: `sv_${TITULAR}:3`,
      credencialDeRelevo: expect.any(String),
    })
  })

  it('hz:3171ad3c:D2 · el relevo desde el candado guarda la dirección que llegó con la petición', async () => {
    await destapar('2222', true, { ipAddress: '203.0.113.19' })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'POS_USER_SWITCHED', ipAddress: '203.0.113.19' }))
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

/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: en el candado el POS reconoce un dedo y manda el PIN guardado de ESA persona
 * con `huella`. Si es la titular, destapa; si es otra y la titular puede soltar el aparato, es el relevo de hoy. Los cortes que
 * van ANTES de buscar el PIN (la titular con operaciones sin enviar, `puedeRelevo: false`) siguen igual, con su respuesta de hoy.
 */
describe('screenUnlock — con huella', () => {
  const huellaDe = (staffId: string) => ({ paraStaffVenueId: `sv_${staffId}`, huellaRevision: REV })
  const rechazo = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e,
    )

  it('🔑 la titular con su huella vigente ⇒ UNLOCKED, y se revisó SU huella', async () => {
    const r = await destapar('1111', true, { huella: huellaDe(TITULAR) })
    expect(r).toEqual({ result: 'UNLOCKED', pinVersion: `sv_${TITULAR}:3`, credencialDeRelevo: expect.any(String) })
    expect(mockPrisma.plantillaDactilar.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffVenueId: `sv_${TITULAR}` } }),
    )
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it.each([
    ['quitada', { venueId: VENUE, revision: REV, quitadaAt: new Date() }],
    ['con otra revisión', { venueId: VENUE, revision: 'crevision000000000000000b', quitadaAt: null }],
    ['inexistente', null],
  ])('🔴 la titular con su PIN correcto y la huella %s ⇒ HUELLA_PIN_VIEJO (no destapa) y devuelve el intento', async (_caso, fila) => {
    mockPrisma.plantillaDactilar.findUnique.mockResolvedValue(fila)
    const e = await rechazo(destapar('1111', true, { huella: huellaDe(TITULAR) }))
    expect(e).toMatchObject({
      statusCode: 422,
      code: 'HUELLA_PIN_VIEJO',
      message: 'No pude usar tu huella: escribe tu PIN',
      pinAcerto: true,
    })
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('🔑 otra persona con su huella y puedeRelevo ⇒ SWITCHED; la búsqueda lleva SU id y deja fuera a la titular', async () => {
    const r: any = await destapar('2222', true, { huella: huellaDe(OTRA) })
    expect(r.result).toBe('SWITCHED')
    expect(r.user.id).toBe(OTRA)
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).toMatchObject({ id: `sv_${OTRA}`, staffId: { not: TITULAR } })
    expect(mockPrisma.plantillaDactilar.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { staffVenueId: `sv_${OTRA}` } }))
  })

  it('🔴 PIN inexistente o de otra persona con puedeRelevo ⇒ HUELLA_PIN_VIEJO (y no PIN_INCORRECTO), gasta intento', async () => {
    const inventado: any = await rechazo(destapar('9999', true, { huella: huellaDe(OTRA) }))
    const ajeno: any = await rechazo(destapar('2222', true, { huella: huellaDe('staff_tercera') }))
    for (const e of [inventado, ajeno]) {
      expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', pinAcerto: false })
    }
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 el PIN de la titular con la huella de OTRA persona: no destapa como titular (HUELLA_PIN_VIEJO)', async () => {
    const e: any = await rechazo(destapar('1111', true, { huella: huellaDe(OTRA) }))
    expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', pinAcerto: false })
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 el PIN de la titular con la huella de OTRA persona y sin poder soltar el aparato ⇒ el corte de hoy', async () => {
    // puedeRelevo=false: la huella de otra no entra ni se mira; la respuesta es la de hoy.
    const e: any = await rechazo(destapar('1111', false, { huella: huellaDe(OTRA) }))
    expect(e).toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO', message: 'PIN incorrecto' })
  })

  it('🔴 CORTE DEL CANDADO: la titular con operaciones sin enviar (puedeRelevo=false) da el corte de HOY aunque venga `huella`', async () => {
    for (const pin of ['2222', '9999']) {
      mockPrisma.plantillaDactilar.findUnique.mockClear()
      mockPrisma.staffVenue.findFirst.mockClear()
      const e: any = await rechazo(destapar(pin, false, { huella: huellaDe(OTRA) }))
      // Nunca se traduce a HUELLA_PIN_VIEJO (Codex r2 #13): quien espía no distingue «PIN ajeno» de «la titular no puede soltar».
      expect(e).toMatchObject({ statusCode: 422, code: 'PIN_INCORRECTO', message: 'PIN incorrecto' })
      expect(e.pinAcerto).toBeUndefined()
      expect(mockPrisma.staffVenue.findFirst).not.toHaveBeenCalled()
      expect(mockPrisma.plantillaDactilar.findUnique).not.toHaveBeenCalled()
    }
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    '🔴 la huella de la TITULAR con su PIN viejo ⇒ HUELLA_PIN_VIEJO (la caja descarta esa copia), también sin poder soltar el aparato (puedeRelevo=%s)',
    async puedeRelevo => {
      // El DUEÑO le cambió el PIN (1111 → 7777 en la base); la caja manda el que tenía guardado con la huella de ella.
      filas[0].pin = '7777'
      const e: any = await rechazo(destapar('1111', puedeRelevo, { huella: huellaDe(TITULAR) }))
      expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', message: 'No pude usar tu huella: escribe tu PIN' })
      // Un PIN que ya no es el suyo gasta intento, como cualquier PIN equivocado.
      expect(e.pinAcerto).toBe(false)
      // Ni relevo ni búsqueda del PIN de otra persona: ella sólo quiere abrir su propia sesión.
      expect(mockPrisma.staffVenue.findFirst).not.toHaveBeenCalled()
      expect(revokeSessionMock).not.toHaveBeenCalled()
      expect(createSessionMock).not.toHaveBeenCalled()
    },
  )

  it('🔴 la huella de la titular con el PIN de OTRA persona ⇒ HUELLA_PIN_VIEJO aunque no pueda soltar el aparato', async () => {
    const e: any = await rechazo(destapar('2222', false, { huella: huellaDe(TITULAR) }))
    expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', pinAcerto: false })
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it('la titular sigue pudiendo destapar con su huella aunque no pueda soltar el aparato (puedeRelevo=false)', async () => {
    await expect(destapar('1111', false, { huella: huellaDe(TITULAR) })).resolves.toMatchObject({ result: 'UNLOCKED' })
  })

  it('🔴 la sesión viva y el aparato se piden igual (401/403 de hoy) aunque venga `huella`', async () => {
    await expect(destapar('1111', true, { huella: huellaDe(TITULAR), sesionActualId: null })).rejects.toMatchObject({ statusCode: 401 })
    await expect(destapar('1111', true, { huella: huellaDe(TITULAR), deviceId: 'otra-tablet' })).rejects.toMatchObject({ statusCode: 401 })
    expect(mockPrisma.plantillaDactilar.findUnique).not.toHaveBeenCalled()
  })

  it('sin `huella` (o null) todo es lo de hoy: no se consulta ninguna huella', async () => {
    await destapar('1111', true)
    await destapar('2222', true, { huella: null })
    await expect(destapar('9999', true)).rejects.toMatchObject({ code: 'PIN_INCORRECTO' })
    expect(mockPrisma.plantillaDactilar.findUnique).not.toHaveBeenCalled()
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).not.toHaveProperty('id')
  })
})
