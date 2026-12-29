/**
 * Parte A (sesiones revocables) — Task 10.
 *
 * Hasta esta tarea `issueGrant`/`rotateGrant` (Tasks 8 y 9) no tenían NINGÚN llamador: el
 * mecanismo de rotación existía, probado en aislamiento, pero nadie lo enchufaba al
 * refresco real. Este archivo prueba que `refreshAccessToken`:
 *
 * 1. Rota el grant de verdad (`rotateGrant`) y usa su sucesor como refresh nuevo.
 * 2. Rechaza el refresco cuando `rotateGrant` detecta reutilización.
 * 3. Conserva el `sid` en los tokens nuevos, para que sigan apuntando a la MISMA sesión.
 * 4. 🔴 Sólo una sesión `PIN` queda anclada a su sucursal — PASSWORD/BIOMETRIC conservan
 *    el comportamiento de hoy (ruling del barrido: el spec pedía rechazar
 *    `requestedVenueId` SIEMPRE, y eso rompería el cambio de sucursal en producción).
 * 5. Un token LEGACY (sin `sid`) sigue funcionando exactamente como hoy: no tiene sesión
 *    ni grant que rotar.
 * 6. El filtro de venue no operativo (Task 7 / `32e44bd9`) sigue vivo — no se re-implementa,
 *    sólo se comprueba que este cambio no lo rompió.
 */
import logger from '@/config/logger'
import { ServiceUnavailableError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import * as jwtService from '@/jwt.service'
import * as grants from '@/services/auth/refreshGrant.service'
import * as sessionService from '@/services/auth/session.service'
import { refreshAccessToken } from '@/services/mobile/auth.mobile.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { DOMINIO_DEMO } from '@/services/demo/candadoDemo'
import { refresh } from '@/controllers/mobile/auth.mobile.controller'

jest.mock('@/services/auth/refreshGrant.service')

const prismaMock = prisma as any

const STAFF_ID = 'staff_1'
const SESSION_ID = 'sess_1'

const venue = (id: string, status = 'ACTIVE') => ({
  venueId: id,
  role: 'WAITER',
  venue: { id, status, organizationId: 'org_1', timezone: 'America/Mexico_City' },
})

// El staff trabaja en dos locales: el que ya trae el refresh token, y otro al que el
// cliente puede pedir cambiarse (POS que cambia de sucursal).
const STAFF = {
  id: STAFF_ID,
  email: 'mesero@local.com',
  active: true,
  venues: [venue('venue_actual'), venue('otro_venue')],
}

function primeStaff(overrides: Partial<typeof STAFF> = {}) {
  prismaMock.staff.findUnique.mockResolvedValue({ ...STAFF, ...overrides })
}

/** Sesión viva por default: PASSWORD, sin revocar, anclada a `venue_actual`. */
function primeSesion(
  overrides: Partial<{
    authMethod: string
    venueId: string
    venuesConLlave: string[]
    revokedAt: Date | null
    revokedReason: string | null
    deviceId: string | null
  }> = {},
) {
  prismaMock.session.findUnique.mockResolvedValue({
    id: SESSION_ID,
    authMethod: 'PASSWORD',
    venueId: 'venue_actual',
    venuesConLlave: [],
    revokedAt: null,
    ...overrides,
  })
}

/** Un refresh token vigente con `sid` — el caso que esta tarea enchufa. */
function verificaComoTokenConSid(venueId = 'venue_actual') {
  jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
    sub: STAFF_ID,
    tokenId: 't1',
    sid: SESSION_ID,
    venueId,
  } as any)
}

/** Un refresh token LEGACY, emitido antes de que existiera `sid`. */
function verificaComoTokenLegacy(venueId = 'venue_actual') {
  jest.spyOn(jwtService, 'verifyRefreshToken').mockReturnValue({
    sub: STAFF_ID,
    tokenId: 't1',
    venueId,
  } as any)
}

/** Dueña de la organización: conserva su puesto en la sucursal aunque no tenga fila propia ahí. */
function duenaDeLaOrg() {
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org_1' })
  prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
}

/** El venueId que quedó sellado en el access token que se acaba de emitir. */
function venueDelTokenEmitido(): string {
  const call = (jwtService.generateAccessToken as jest.Mock).mock.calls.at(-1)!
  return call[2] as string
}

/** El `sid` con el que se llamó a generateAccessToken/generateRefreshToken la última vez. */
function sidDelAccessEmitido(): string | undefined {
  const call = (jwtService.generateAccessToken as jest.Mock).mock.calls.at(-1)!
  return call[5]?.sid
}
function sidDelRefreshEmitido(): string | undefined {
  const call = (jwtService.generateRefreshToken as jest.Mock).mock.calls.at(-1)!
  return call[4]?.sid
}

beforeEach(() => {
  prismaMock.staff.findUnique.mockReset()
  prismaMock.session.findUnique.mockReset()
  prismaMock.session.updateMany.mockReset()
  prismaMock.session.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.staffVenue.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.terminal.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.venue.findUnique.mockReset().mockResolvedValue({ organizationId: 'org_1' })
  prismaMock.staffOrganization.findUnique.mockReset().mockResolvedValue(null)
  primeStaff()
  primeSesion()
  jest.spyOn(jwtService, 'generateAccessToken').mockReturnValue('access-nuevo')
  jest.spyOn(jwtService, 'generateRefreshToken').mockReturnValue('refresh-nuevo')
  verificaComoTokenConSid()
  ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ sucesor: 'refresh-sucesor', sessionId: SESSION_ID, familyId: 'fam_1' })
})

describe('refresco: rota el grant de verdad', () => {
  it('ROTA el grant: el refresh viejo queda consumido y se emite uno nuevo', async () => {
    const r = await refreshAccessToken('refresh-viejo')

    expect(grants.rotateGrant).toHaveBeenCalledWith('refresh-viejo', 'refresh-nuevo', expect.any(Date))
    expect(r.refreshToken).toBe('refresh-sucesor')
  })

  it('si rotateGrant dice REUTILIZADO, el refresco falla', async () => {
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ reutilizado: true })

    await expect(refreshAccessToken('refresh-robado')).rejects.toThrow()
  })

  it('conserva el sid en los tokens nuevos — siguen apuntando a la MISMA sesión', async () => {
    await refreshAccessToken('refresh-viejo')

    expect(sidDelAccessEmitido()).toBe(SESSION_ID)
    expect(sidDelRefreshEmitido()).toBe(SESSION_ID)
  })
})

describe('refresco: sólo una sesión PIN queda anclada a su sucursal', () => {
  it('🔴 una sesión PIN NO puede cambiar de sucursal', async () => {
    primeSesion({ authMethod: 'PIN' })

    await expect(refreshAccessToken('refresh-viejo', 'otro_venue')).rejects.toThrow(/contraseña/i)
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })

  it('una sesión PASSWORD SÍ puede cambiar de sucursal (comportamiento de hoy)', async () => {
    primeSesion({ authMethod: 'PASSWORD' })

    await expect(refreshAccessToken('refresh-viejo', 'otro_venue')).resolves.toHaveProperty('accessToken')
    expect(venueDelTokenEmitido()).toBe('otro_venue')
  })

  it('una sesión PIN sigue pudiendo refrescar sin pedir cambio de sucursal', async () => {
    primeSesion({ authMethod: 'PIN' })

    await expect(refreshAccessToken('refresh-viejo')).resolves.toHaveProperty('accessToken')
  })
})

// hz:4e87da3e:D14 (Codex r1 #4, 30-nov). El caso: la CAJERA entra por PIN en la sucursal X; tiene acceso también a Y →
// suspenden X → la tablet renueva sola (sin pedir sucursal) → ⚠️ el SERVIDOR caía al primer local operativo y le daba
// llaves de Y sin contraseña. La guarda de arriba sólo miraba la sucursal PEDIDA, no la ELEGIDA.
describe('refresco: una sesión PIN no cae a otra sucursal cuando la suya deja de operar', () => {
  const rechazo = (venueId?: string) =>
    refreshAccessToken('refresh-viejo', venueId).then(
      () => null,
      e => e,
    )

  it('una sesión PIN con su sucursal operativa renueva en ella, igual que hoy', async () => {
    primeSesion({ authMethod: 'PIN', venueId: 'venue_actual' })

    await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'venue_actual' })
    expect(venueDelTokenEmitido()).toBe('venue_actual')
    expect(grants.rotateGrant).toHaveBeenCalledTimes(1)
  })

  it('una sesión PIN que pide SU propia sucursal (operativa) renueva en ella', async () => {
    primeSesion({ authMethod: 'PIN', venueId: 'venue_actual' })

    await expect(refreshAccessToken('refresh-viejo', 'venue_actual')).resolves.toMatchObject({ venueId: 'venue_actual' })
  })

  // Codex D14 r1 #1 y #2: el servidor anterior ya pudo dejarle a una sesión PIN de X una llave que dice Y (la caída de
  // antes, o su retransmisión). Con X operativa de nuevo, esa llave no la saca ni la deja en Y: vuelve a SU sucursal.
  it('🔴 sesión PIN con una llave cruzada (dice otra sucursal) y la suya operativa: renueva en SU sucursal, sin 403', async () => {
    primeSesion({ authMethod: 'PIN', venueId: 'venue_actual' })
    verificaComoTokenConSid('otro_venue')

    await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'venue_actual' })
    expect(venueDelTokenEmitido()).toBe('venue_actual')
    expect((jwtService.generateRefreshToken as jest.Mock).mock.calls.at(-1)![3]).toBe('venue_actual')
  })

  it('sesión PIN con una llave cruzada y la suya suspendida: se corta, nunca la sucursal de la llave', async () => {
    primeSesion({ authMethod: 'PIN', venueId: 'venue_actual' })
    verificaComoTokenConSid('otro_venue')
    primeStaff({ venues: [venue('venue_actual', 'SUSPENDED'), venue('otro_venue')] } as any)

    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_NOT_OPERATIONAL' })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })

  it('una sesión PASSWORD sigue en la sucursal que trae su llave (comportamiento de hoy)', async () => {
    primeSesion({ authMethod: 'PASSWORD', venueId: 'venue_actual' })
    verificaComoTokenConSid('otro_venue')

    await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'otro_venue' })
  })

  // hz:77a30fe8:D8: lo más común es tener UNA sucursal. Leía «Ninguna de tus sucursales está operativa», que no dice qué pasó.
  it.each([
    ['tiene sólo ésa', ['venue_actual']],
    ['tiene otra, que tampoco opera', ['venue_actual', 'otro_venue']],
  ])('la sucursal de la sesión se suspendió y la persona %s: lee el motivo de la suya', async (_caso, ids) => {
    primeStaff({ venues: ids.map(id => venue(id, id === 'venue_actual' ? 'SUSPENDED' : 'CLOSED')) } as any)

    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({
      statusCode: 401,
      code: 'VENUE_NOT_OPERATIONAL',
      message: expect.stringContaining('suspendida temporalmente'),
    })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })

  it('si NINGUNA sucursal opera, una sesión PIN también lee el motivo de la suya', async () => {
    primeSesion({ authMethod: 'PIN', venueId: 'venue_actual' })
    primeStaff({ venues: [venue('venue_actual', 'SUSPENDED'), venue('otro_venue', 'CLOSED')] } as any)

    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_NOT_OPERATIONAL' })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })
})

// hz:77a30fe8:D8 (23-dic). El caso: la GERENTE tiene dos sucursales y cobra en A con su contraseña → suspenden A → la tablet
// renueva sola → ⚠️ el SERVIDOR le daba la llave de B y la tablet seguía pintando y cobrando en A, sin límite.
describe('refresco: con la sucursal de la sesión suspendida no se cae a otra en silencio', () => {
  const MOTIVO = {
    SUSPENDED: 'Esta sucursal está suspendida temporalmente. Contacta al administrador para más información.',
    ADMIN_SUSPENDED: 'Esta sucursal ha sido suspendida por el administrador. Contacta a soporte para más información.',
    CLOSED: 'Esta sucursal ha sido cerrada permanentemente.',
  }

  const espera401 = async (estado: keyof typeof MOTIVO) => {
    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({
      statusCode: 401,
      code: 'VENUE_NOT_OPERATIONAL',
      message: MOTIVO[estado],
    })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
    expect(jwtService.generateAccessToken).not.toHaveBeenCalled()
    expect(jwtService.generateRefreshToken).not.toHaveBeenCalled()
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  }

  describe.each(['PASSWORD', 'BIOMETRIC', 'GOOGLE', 'PIN'])('sesión %s', authMethod => {
    it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'] as const)('🔴 %s: 401 con el motivo, sin rotar ni emitir', async estado => {
      primeSesion({ authMethod, venueId: 'venue_actual' })
      primeStaff({ venues: [venue('venue_actual', estado), venue('otro_venue')] } as any)

      await espera401(estado)
    })
  })

  it('🔴 una llave sin sesión (anterior a las sesiones revocables) también', async () => {
    verificaComoTokenLegacy('venue_actual')
    primeStaff({ venues: [venue('venue_actual', 'SUSPENDED'), venue('otro_venue')] } as any)

    await espera401('SUSPENDED')
  })

  it('quien trabaja en una que SÍ opera no nota que suspendieron otra', async () => {
    primeStaff({ venues: [venue('otro_venue', 'SUSPENDED'), venue('venue_actual')] } as any)

    await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'venue_actual' })
    expect(grants.rotateGrant).toHaveBeenCalledTimes(1)
  })

  it('puede cambiarse a la que opera pidiéndola, aunque la suya esté suspendida', async () => {
    primeStaff({ venues: [venue('venue_actual', 'SUSPENDED'), venue('otro_venue')] } as any)

    await expect(refreshAccessToken('refresh-viejo', 'otro_venue')).resolves.toMatchObject({ venueId: 'otro_venue' })
  })

  it('🔴 la marca: una sucursal suspendida sale como «no vende», y vuelve a vender al reactivarla', async () => {
    const conVentas = (id: string, status?: string) => {
      const v = venue(id, status)
      return { ...v, venue: { ...v.venue, salesEnabled: true, operationalRole: 'SALES' } }
    }
    const marca = async () =>
      (await refreshAccessToken('refresh-viejo')).marcasDeSucursal.find(m => m.venueId === 'otro_venue')?.salesEnabled

    primeStaff({ venues: [conVentas('venue_actual'), conVentas('otro_venue', 'SUSPENDED')] } as any)
    await expect(marca()).resolves.toBe(false)
    primeStaff({ venues: [conVentas('venue_actual'), conVentas('otro_venue')] } as any)
    await expect(marca()).resolves.toBe(true)
  })
})

// hz:4c6cc82a:D19 (28-dic). El caso: la CAJERA cobra en A y el DUEÑO le quita el acceso a A. Si trabajaba también en B, el SERVIDOR le daba
// en silencio la llave de B: la caja seguía pintando A y negándole todo, sin sacarla nunca.
describe('refresco: a quien le quitaron el acceso a la sucursal de su sesión se le cierra, con el motivo', () => {
  const espera401 = async () => {
    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({
      statusCode: 401,
      code: 'VENUE_NOT_OPERATIONAL', // con este código las cajas publicadas enseñan el texto (D8)
      message: 'Ya no tienes acceso a esta sucursal. Pide a tu gerente que te active o entra con otra cuenta.',
    })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
    expect(jwtService.generateAccessToken).not.toHaveBeenCalled()
    expect(jwtService.generateRefreshToken).not.toHaveBeenCalled()
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  }

  describe.each(['PASSWORD', 'BIOMETRIC', 'GOOGLE', 'PIN'])('sesión %s', authMethod => {
    it.each([
      ['sigue activa en otra sucursal', { venues: [venue('otro_venue')] }],
      ['no le queda ninguna', { venues: [] }],
      ['le apagaron la cuenta entera', { active: false }],
    ])('🔴 %s', async (_caso, staff) => {
      primeSesion({ authMethod })
      primeStaff(staff as any)

      await espera401()
    })
  })

  it('🔴 una llave sin sesión (anterior a las sesiones revocables) también', async () => {
    verificaComoTokenLegacy('venue_actual')
    primeStaff({ venues: [venue('otro_venue')] } as any)

    await espera401()
  })

  it.each([
    ['la dueña de la organización, sin fila propia ahí', () => duenaDeLaOrg(), [venue('otro_venue')]],
    ['un SUPERADMIN de visita', () => undefined, [{ ...venue('otro_venue'), role: 'SUPERADMIN' }]],
    [
      'el usuario del demo, cuyo negocio se recrea cada noche',
      () => primeStaff({ email: `cafe@${DOMINIO_DEMO}`, venues: [venue('otro_venue')] } as any),
      null,
    ],
  ])('NO corta a %s: conserva su puesto', async (_caso, preparar, venues) => {
    if (venues) primeStaff({ venues } as any)
    preparar()

    await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'otro_venue' })
  })

  it('🔴 si la base no contesta al comprobarlo, no la saca: el error sube tal cual', async () => {
    primeStaff({ venues: [venue('otro_venue')] } as any)
    prismaMock.staffVenue.findUnique.mockRejectedValue(new Error('conexión caída'))

    await expect(refreshAccessToken('refresh-viejo')).rejects.toThrow('conexión caída')
  })

  // Se perdió la respuesta de una renovación y, antes de 60 s, la caja se cambió de sucursal: el eco le dio el acceso de la nueva con la llave
  // de renovar de la anterior (Codex r2 #3). Dónde está la caja lo dice su aparato, que anota cada entrada y cada cambio.
  describe('la llave viene atrasada', () => {
    const cajaEn = (venueId: string | null) => prismaMock.terminal.findFirst.mockResolvedValue(venueId && { venueId })

    it('🔴 la caja ya estaba en otra sucursal suya: renueva en ésa, no en la primera de su lista', async () => {
      primeSesion({ deviceId: 'caja-1' })
      primeStaff({ venues: [venue('un_tercero'), venue('otro_venue')] } as any)
      cajaEn('otro_venue')

      await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'otro_venue' })
      // Se le pregunta también por la que perdió: si la última es ésa, ahí está la caja y se cierra.
      expect(prismaMock.terminal.findFirst.mock.calls[0][0].where).toMatchObject({
        deviceUid: 'caja-1',
        venueId: { in: ['venue_actual', 'un_tercero', 'otro_venue'] },
      })
    })

    it.each([
      ['la caja sigue en la que perdió', 'caja-1', 'venue_actual'],
      ['el aparato no tiene nada anotado', 'caja-1', null],
      ['la sesión no sabe su aparato', null, 'otro_venue'],
    ])('🔴 %s: se le cierra', async (_caso, deviceId, donde) => {
      primeSesion({ deviceId })
      primeStaff({ venues: [venue('otro_venue')] } as any)
      cajaEn(donde)

      await espera401()
    })

    it('🔴 una sesión por PIN nunca salta a otra sucursal, diga lo que diga el aparato', async () => {
      primeSesion({ authMethod: 'PIN', deviceId: 'caja-1' })
      primeStaff({ venues: [venue('otro_venue')] } as any)
      cajaEn('otro_venue')

      await espera401()
    })

    it('la dueña sin fila en la de su llave conserva su puesto: ni se le pregunta al aparato (Codex r3 #3)', async () => {
      duenaDeLaOrg()
      primeSesion({ deviceId: 'caja-1' })
      primeStaff({ venues: [venue('suspendida', 'SUSPENDED'), venue('otro_venue')] } as any)
      cajaEn('suspendida')

      await expect(refreshAccessToken('refresh-viejo')).resolves.toMatchObject({ venueId: 'otro_venue' })
      expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
    })
  })

  // Dos cajas que al SERVIDOR le llegan iguales (llave de A, última entrada en A, acceso sólo en B): sólo ella sabe en cuál está.
  describe('la caja dice en qué sucursal está', () => {
    const renovarEn = (caja: string, pedida?: string) => refreshAccessToken('refresh-viejo', pedida, false, undefined, caja)
    const registroEn = (venueId: string) => prismaMock.terminal.findFirst.mockResolvedValue({ venueId })

    beforeEach(() => {
      primeSesion({ deviceId: 'caja-1' })
      primeStaff({ venues: [venue('un_tercero'), venue('otro_venue')] } as any)
    })

    it('🔴 se cambió sin internet a una suya: renueva ahí aunque la llave y el registro digan la que perdió', async () => {
      registroEn('venue_actual')

      await expect(renovarEn('otro_venue')).resolves.toMatchObject({ venueId: 'otro_venue' })
      expect(venueDelTokenEmitido()).toBe('otro_venue')
      // «Sacar aparato» desde esa sucursal tiene que encontrarla (D13).
      expect(prismaMock.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { venuesConLlave: { push: 'otro_venue' } } }),
      )
    })

    it('🔴 sigue en la que perdió: se le cierra aunque el registro diga otra', async () => {
      registroEn('otro_venue')

      await expect(renovarEn('venue_actual')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_ACCESS_REVOKED' })
      expect(grants.rotateGrant).not.toHaveBeenCalled()
    })

    it('🔴 le quitaron ésa y conserva la de su llave: también se le cierra, no se le da la llave de otra', async () => {
      primeStaff({ venues: [venue('venue_actual')] } as any)

      await expect(renovarEn('otro_venue')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_ACCESS_REVOKED' })
    })

    // La caja abre con esta sesión la de quien entró sin internet: si leyera «la sucursal no opera», le diría a esa persona que perdió su acceso.
    it('🔴 sin ninguna sucursal o con la cuenta apagada, el código también dice que es de la persona', async () => {
      primeStaff({ venues: [] } as any)
      await expect(renovarEn('venue_actual')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_ACCESS_REVOKED' })
      primeStaff({ active: false } as any)
      await expect(renovarEn('venue_actual')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_ACCESS_REVOKED' })
    })

    it('la sucursal suspendida conserva su código: ésa sí es de todos los de la caja', async () => {
      primeStaff({ venues: [venue('venue_actual', 'SUSPENDED')] } as any)
      await expect(renovarEn('venue_actual')).rejects.toMatchObject({ statusCode: 401, code: 'VENUE_NOT_OPERATIONAL' })
    })

    it('una sesión por PIN sigue en la suya, diga lo que diga la caja', async () => {
      primeSesion({ authMethod: 'PIN' })
      primeStaff({ venues: [venue('venue_actual'), venue('otro_venue')] } as any)

      await expect(renovarEn('otro_venue')).resolves.toMatchObject({ venueId: 'venue_actual' })
    })

    it('la que se PIDE (cambiar de sucursal) manda sobre ésta', async () => {
      await expect(renovarEn('un_tercero', 'otro_venue')).resolves.toMatchObject({ venueId: 'otro_venue' })
    })
  })

  it('pidiendo otra sucursal suya, cambia: es la salida de siempre', async () => {
    primeStaff({ venues: [venue('otro_venue')] } as any)

    await expect(refreshAccessToken('refresh-viejo', 'otro_venue')).resolves.toMatchObject({ venueId: 'otro_venue' })
  })
})

// La fila de la Session NO se mueve de sucursal (Codex r1, 30-nov: moverla abría carreras con retransmisiones y relevos a
// medias, y la sucursal de entrada dejaba de poder sacarla). hz:4e87da3e:D13: pero «Sacar aparato» en la sucursal a la
// que se cambió tiene que encontrarla, así que se ANOTA en la fila (lista que sólo crece) la sucursal que la tablet PIDIÓ
// o cuya llave PRESENTA, ANTES de guardar la llave nueva. La que el SERVIDOR elige solo no se anota: puede no llegar
// nunca (Codex r2 y r3).
describe('refresco: cambiar de sucursal anota la sucursal nueva sin mover la sesión', () => {
  it('🔴 D13 · una sesión PASSWORD que pide otra sucursal la deja anotada ANTES de guardar la llave nueva; la fila no se mueve', async () => {
    primeSesion({ authMethod: 'PASSWORD', venueId: 'venue_actual' })

    await refreshAccessToken('refresh-viejo', 'otro_venue')

    expect(venueDelTokenEmitido()).toBe('otro_venue')
    expect(prismaMock.session.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith({
      where: { id: SESSION_ID, revokedAt: null },
      data: { venuesConLlave: { push: 'otro_venue' } },
    })
    expect(prismaMock.session.update).not.toHaveBeenCalled()
    // Antes de rotar: una retransmisión sólo puede entregar la llave de esa sucursal si ya quedó anotada (Codex r3 #1).
    const anotada = prismaMock.session.updateMany.mock.invocationCallOrder[0]
    expect(anotada).toBeLessThan((grants.rotateGrant as jest.Mock).mock.invocationCallOrder[0])
  })

  it('la sucursal PEDIDA queda anotada aunque la rotación falle (503): la tablet la pidió y tiene acceso ahí', async () => {
    ;(grants.rotateGrant as jest.Mock).mockRejectedValue(
      new ServiceUnavailableError('No pudimos renovar tu sesión.', 'SESSION_REFRESH_RETRY'),
    )

    const error = await refreshAccessToken('refresh-viejo', 'otro_venue').then(
      () => null,
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 503 })
    expect(prismaMock.session.updateMany).toHaveBeenCalledTimes(1)
  })

  it('🔴 D13 Codex r2 y r3 · la sucursal que el SERVIDOR elige solo (el dueño de la org, sin fila en la de su llave) NO se anota', async () => {
    duenaDeLaOrg()
    primeStaff({ venues: [venue('otro_venue')] } as any)

    await refreshAccessToken('refresh-viejo')

    expect(venueDelTokenEmitido()).toBe('otro_venue')
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 D13 Codex r2 · elegida sola y la rotación falla (503): tampoco se anota', async () => {
    duenaDeLaOrg()
    primeStaff({ venues: [venue('otro_venue')] } as any)
    ;(grants.rotateGrant as jest.Mock).mockRejectedValue(
      new ServiceUnavailableError('No pudimos renovar tu sesión.', 'SESSION_REFRESH_RETRY'),
    )

    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({ statusCode: 503 })
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 D13 · la que se eligió sola se anota en cuanto la tablet presenta su llave (la siguiente renovación)', async () => {
    verificaComoTokenConSid('otro_venue')

    await refreshAccessToken('refresh-de-otro')

    expect(prismaMock.session.updateMany).toHaveBeenCalledWith({
      where: { id: SESSION_ID, revokedAt: null },
      data: { venuesConLlave: { push: 'otro_venue' } },
    })
  })

  it('🔴 D13 · una retransmisión (respuesta perdida) que pide la sucursal también la anota antes de entregar', async () => {
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ sucesor: 'refresh-S', retransmision: true })

    const r = await refreshAccessToken('refresh-viejo', 'otro_venue')

    expect(r.refreshToken).toBe('refresh-S')
    expect(prismaMock.session.updateMany).toHaveBeenCalledWith({
      where: { id: SESSION_ID, revokedAt: null },
      data: { venuesConLlave: { push: 'otro_venue' } },
    })
  })

  it('renovar en la sucursal donde nació no escribe nada', async () => {
    await refreshAccessToken('refresh-viejo')

    expect(venueDelTokenEmitido()).toBe('venue_actual')
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  })

  it('si la sucursal ya estaba anotada, no la vuelve a escribir', async () => {
    primeSesion({ venueId: 'venue_actual', venuesConLlave: ['otro_venue'] })

    await refreshAccessToken('refresh-viejo', 'otro_venue')

    expect(venueDelTokenEmitido()).toBe('otro_venue')
    expect(prismaMock.session.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 si la sacaron antes de anotar: el 401 de siempre, sin rotar ni entregar llaves', async () => {
    prismaMock.session.updateMany.mockResolvedValue({ count: 0 })

    const error = await refreshAccessToken('refresh-viejo', 'otro_venue').then(
      () => null,
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 401, message: 'Tu sesión ya no es válida. Vuelve a iniciar sesión.' })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })
})

describe('refresco: compatibilidad con tokens legacy (sin sid)', () => {
  it('un token LEGACY sin sid se comporta como hoy (puede cambiar de sucursal)', async () => {
    verificaComoTokenLegacy()

    await expect(refreshAccessToken('refresh-legacy', 'otro_venue')).resolves.toHaveProperty('accessToken')
    expect(prismaMock.session.findUnique).not.toHaveBeenCalled()
    expect(grants.rotateGrant).not.toHaveBeenCalled()
    expect(sidDelAccessEmitido()).toBeUndefined()
  })
})

describe('refresco: el filtro de venue no operativo sigue vivo (no se re-implementa aquí)', () => {
  it('sigue rechazando un venue NO operativo', async () => {
    primeStaff({ venues: [venue('venue_actual'), venue('venue_suspendido', 'SUSPENDED')] } as any)

    await expect(refreshAccessToken('refresh-viejo', 'venue_suspendido')).rejects.toThrow(/operativ[oa]/i)
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })
})

describe('D19 · eco tardío: la respuesta de la renovación se perdió minutos u horas antes', () => {
  it('devuelve el N que acuñó el eco tardío y deja la línea de medición, sin tokens', async () => {
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({
      sucesor: 'refresh-N',
      sessionId: SESSION_ID,
      familyId: 'fam_1',
      ecoTardio: { minutosDesdeElConsumo: 29 },
    })

    const r = await refreshAccessToken('refresh-R0')

    // Misma forma de respuesta de siempre: las apps no se enteran de que fue un eco tardío.
    // (`marcasDeSucursal` es el campo nuevo y opcional de hz:ddfcd1d0:D5.)
    expect(r).toEqual({
      accessToken: 'access-nuevo',
      refreshToken: 'refresh-N',
      staffId: STAFF_ID,
      venueId: 'venue_actual',
      marcasDeSucursal: expect.any(Array),
    })
    expect(logger.info).toHaveBeenCalledWith('🔐 [MOBILE AUTH] Refresh tardío tras respuesta perdida', {
      sessionId: SESSION_ID,
      minutosDesdeElConsumo: 29,
    })
    const todoLoLogueado = JSON.stringify([
      ...(logger.info as jest.Mock).mock.calls,
      ...(logger.warn as jest.Mock).mock.calls,
      ...(logger.error as jest.Mock).mock.calls,
    ])
    for (const token of ['refresh-R0', 'refresh-N', 'refresh-nuevo', 'access-nuevo']) {
      expect(todoLoLogueado).not.toContain(token)
    }
  })

  it('una renovación normal NO deja la línea del eco tardío', async () => {
    await refreshAccessToken('refresh-viejo')

    expect(logger.info).not.toHaveBeenCalledWith('🔐 [MOBILE AUTH] Refresh tardío tras respuesta perdida', expect.anything())
  })

  it('🔴 una falla operativa de la rotación (503) sale como 5xx, nunca como «tu sesión ya no es válida» (401)', async () => {
    ;(grants.rotateGrant as jest.Mock).mockRejectedValue(
      new ServiceUnavailableError('No pudimos renovar tu sesión.', 'SESSION_REFRESH_RETRY'),
    )

    const error = await refreshAccessToken('refresh-viejo').then(
      () => null,
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 503, code: 'SESSION_REFRESH_RETRY' })
  })
})

// hz:5e806e4b:D7 (B′): la renovación de una sesión cerrada dice si la cerró un relevo. Mismo 401 y mismo `message` que
// hoy; sólo un `code` más, y sólo con `switch_user`. La fila ya está leída: cero consultas nuevas.
describe('refresco: sesión cerrada por un relevo', () => {
  const MENSAJE_DE_HOY = 'Tu sesión ya no es válida. Vuelve a iniciar sesión.'
  const rechazo = () =>
    refreshAccessToken('refresh-de-A').then(
      () => null,
      e => e,
    )

  it('🔴 cerrada por `switch_user`: 401, mismo mensaje y `code: SESSION_SWITCHED_USER`; no rota nada', async () => {
    primeSesion({ authMethod: 'PIN', revokedAt: new Date(), revokedReason: 'switch_user' })

    const error = await rechazo()

    expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY, code: 'SESSION_SWITCHED_USER' })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
    expect(prismaMock.session.findUnique).toHaveBeenCalledTimes(1)
  })

  it.each(['device_removed_from_dashboard', 'logout', 'refresh_reuse_detected', 'password_changed', null])(
    'hz:4e87da3e:D5 · cerrada por «%s»: el 401 de hoy con `code: SESSION_CLOSED`',
    async motivo => {
      primeSesion({ revokedAt: new Date(), revokedReason: motivo })

      const error = await rechazo()

      expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY, code: 'SESSION_CLOSED' })
    },
  )

  it('una sesión que ya no existe: el 401 de hoy con `code: SESSION_CLOSED`', async () => {
    prismaMock.session.findUnique.mockResolvedValue(null)

    const error = await rechazo()

    expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY, code: 'SESSION_CLOSED' })
  })
})

// hz:5e806e4b:D7 · Codex código r1 #3 y r2 #3. El caso: la llave de la CAJERA A está por vencer → una consulta tardía de A
// pide renovar y el SERVIDOR lee su sesión VIVA → en ese instante la CAJERA B teclea su PIN y el relevo cierra a A →
// ⚠️ la rotación rechaza la llave de A («reutilizado»). Sin la marca, la tablet cerraba y tiraba la entrada de B.
describe('refresco: el relevo cierra la sesión entre la lectura y la rotación', () => {
  const MENSAJE_DE_HOY = 'Tu sesión ya no es válida. Vuelve a iniciar sesión.'
  const rechazo = () =>
    refreshAccessToken('refresh-de-A').then(
      () => null,
      e => e,
    )

  it('🔴 la rotación dice que la cerró un relevo: el 401 lleva `code: SESSION_SWITCHED_USER`, sin otra consulta', async () => {
    primeSesion({ authMethod: 'PIN' })
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ reutilizado: true, motivoDelCierre: 'switch_user' })

    const error = await rechazo()

    expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY, code: 'SESSION_SWITCHED_USER' })
    expect(prismaMock.session.findUnique).toHaveBeenCalledTimes(1)
  })

  it('rechazo sin motivo (esta renovación la cerró, o una carrera perdida con la sesión viva): el 401 de hoy, SIN `code`', async () => {
    primeSesion({ authMethod: 'PIN' })
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ reutilizado: true })

    const error = await rechazo()

    expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY })
    expect(error.code).toBeUndefined()
  })

  it('hz:4e87da3e:D5 · rechazo con la sesión cerrada por otro motivo (sacar el aparato): `code: SESSION_CLOSED`', async () => {
    primeSesion({ authMethod: 'PIN' })
    ;(grants.rotateGrant as jest.Mock).mockResolvedValue({ reutilizado: true, motivoDelCierre: 'device_removed_from_dashboard' })

    const error = await rechazo()

    expect(error).toMatchObject({ statusCode: 401, message: MENSAJE_DE_HOY, code: 'SESSION_CLOSED' })
  })
})

// hz:4e87da3e:D2 (dirección F) · la renovación es uno de los «primeros usos» de la llave de B: si B está pendiente, se activa
// (cierra a A) antes de rotar nada; si perdió (A ya estaba cerrada), el 401 de siempre con su código.
describe('refresco: la primera renovación de una sesión de relevo pendiente la activa', () => {
  afterEach(() => jest.restoreAllMocks())

  it('🔴 B pendiente y A viva: se activa y la renovación sigue igual', async () => {
    primeSesion({ authMethod: 'PIN', pendienteDeUso: true } as any)
    const activar = jest.spyOn(sessionService, 'activarSiPendiente').mockResolvedValue({ viva: true, motivo: null })

    await refreshAccessToken('refresh-viejo')

    expect(activar).toHaveBeenCalledWith(SESSION_ID)
    expect(activar.mock.invocationCallOrder[0]).toBeLessThan((grants.rotateGrant as jest.Mock).mock.invocationCallOrder[0])
    expect(grants.rotateGrant).toHaveBeenCalled()
  })

  it('🔴 B pendiente y A ya cerrada: 401 «Tu sesión ya no es válida», sin rotar', async () => {
    primeSesion({ authMethod: 'PIN', pendienteDeUso: true } as any)
    jest.spyOn(sessionService, 'activarSiPendiente').mockResolvedValue({ viva: false, motivo: 'relevo_no_usado' })

    await expect(refreshAccessToken('refresh-viejo')).rejects.toMatchObject({
      statusCode: 401,
      message: 'Tu sesión ya no es válida. Vuelve a iniciar sesión.',
      code: 'SESSION_CLOSED',
    })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })

  it('🔴 Codex código r1 #5 · si la activación tropieza (la base falla), la renovación NO contesta 401: el error sigue y no rota', async () => {
    // La petición normal contesta 401 si no pudo comprobar la sesión (decisión de D10: un 503 mandaba Mesas a la cola sin red). La
    // tablet renueva; aquí la activación vuelve a intentarse y, si la base sigue fallando, sale un 5xx: la tablet NO sale a «Iniciar
    // sesión» y reintenta después.
    primeSesion({ authMethod: 'PIN', pendienteDeUso: true } as any)
    jest.spyOn(sessionService, 'activarSiPendiente').mockRejectedValue(new Error('Transaction already closed'))

    const r = refreshAccessToken('refresh-viejo')
    await expect(r).rejects.toThrow('Transaction already closed')
    await expect(r).rejects.not.toMatchObject({ statusCode: 401 })
    expect(grants.rotateGrant).not.toHaveBeenCalled()
  })

  it('una sesión que no está pendiente (todas las de hoy) no pasa por la activación', async () => {
    const activar = jest.spyOn(sessionService, 'activarSiPendiente')

    await refreshAccessToken('refresh-viejo')

    expect(activar).not.toHaveBeenCalled()
  })
})

// hz:3171ad3c:D2 · detrás de Cloudflare `req.ip` es el borde; la persona viaja en CF-Connecting-IP.
const IP_DE_LA_PERSONA = '203.0.113.14'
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

describe('app · quien elige sucursal al entrar queda con su dirección', () => {
  it('refresco con la sucursal elegida', async () => {
    const req = peticion({ body: { refreshToken: 'refresh-viejo', venueId: 'otro_venue' } }, { 'x-puede-elegir-sucursal': '1' })
    await refresh(req, respuesta(), jest.fn())
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_LOGIN', ipAddress: IP_DE_LA_PERSONA }))
  })
})
