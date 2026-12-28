/**
 * Cambiar de usuario por PIN en el POS móvil.
 *
 * El flujo que pidió el founder (2026-08-29): «en lugar de que tenga que cerrar sesión, poner su
 * mail y contraseña otra vez, que esté un apartado Cambiar usuario, salga el pinpad, y así cambie
 * el usuario». Cerrar sesión con contraseña se queda como está.
 *
 * 🔴 Lo que hace segura esta operación NO es el PIN — son 4 dígitos. Es que el PIN sólo se acepta
 * ENCIMA de una sesión ya abierta en ese aparato, y esa sesión nació de un login con contraseña.
 * En una tablet donde nadie entró nunca, este endpoint no tiene sesión sobre la cual operar.
 *
 * 🔑 Y el matiz que define el riesgo real: esto YA SE PUEDE HACER HOY cerrando sesión y entrando
 * con contraseña. No abre una puerta nueva — cambia la llave de esa puerta.
 */
import { StaffRole, AuthMethod } from '@prisma/client'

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
import { invalidateSession } from '@/services/auth/sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'
import { PinIncorrectoError, relevoAlPrimerUso, switchUserByPin } from '../../../../src/services/mobile/switch-user.mobile.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service' // mockeado global en setup.ts
import { switchUser } from '../../../../src/controllers/mobile/switch-user.mobile.controller'

const mockPrisma = prisma as any
const createSessionMock = sessionService.createSession as jest.Mock
const revokeSessionMock = sessionService.revokeSession as jest.Mock

const VENUE = 'venue_1'
const SESION_ACTUAL = 'sess_saliente'
const SESION_NUEVA = 'sess_entrante'
const APARATO = 'tablet-caja-1'

function staffVenueEncontrado(over: Record<string, unknown> = {}) {
  return {
    staffId: 'staff_ana',
    venueId: VENUE,
    role: StaffRole.WAITER,
    permissionSetId: null,
    permissionSet: null,
    staff: { id: 'staff_ana', firstName: 'Ana', lastName: 'Ruiz', email: 'ana@x.com', photoUrl: null, active: true },
    venue: {
      id: VENUE,
      name: 'Amaena',
      slug: 'amaena',
      logo: null,
      type: 'SALON',
      status: 'ACTIVE',
      kycStatus: 'APPROVED',
      organizationId: 'org_1',
      timezone: 'America/Mexico_City',
    },
    ...over,
  }
}

describe('switchUserByPin', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createSessionMock.mockResolvedValue({ id: SESION_NUEVA })
    revokeSessionMock.mockResolvedValue(1)
    // La sesión saliente ES el modelo de seguridad: el servicio la lee para comprobar que está
    // viva, que es de ESTE venue y que corre en el MISMO aparato que dice el header.
    mockPrisma.session = {
      findUnique: jest.fn().mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: APARATO, revokedAt: null }),
    }
    mockPrisma.staffVenue = { findFirst: jest.fn().mockResolvedValue(staffVenueEncontrado()) }
    mockPrisma.venueRolePermission = { findFirst: jest.fn().mockResolvedValue(null) }
    // El nombre visible del rol sale de aquí (getRoleDisplayNamesForVenues); sin este mock el
    // servicio revienta por una razón ajena a lo que cada prueba mira.
    mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]) }
    mockPrisma.activityLog = { create: jest.fn().mockResolvedValue({}) }
    mockPrisma.$transaction = jest.fn(async (fn: any) => (typeof fn === 'function' ? fn(mockPrisma) : Promise.all(fn)))
  })

  const llamar = (over: Record<string, unknown> = {}) =>
    switchUserByPin({ venueId: VENUE, pin: '1234', sesionActualId: SESION_ACTUAL, deviceId: APARATO, ...over } as any)

  it('🔑 devuelve LA MISMA FORMA que el login — es un logout/login con PIN, y el cliente reusa su mismo camino', async () => {
    const r: any = await llamar()

    // El founder lo definió así: "es como un logout login pero con pin". Si la forma
    // difiere, el cliente tiene que escribir un SEGUNDO camino de guardado y refresco, y
    // ahí es donde aparecen los defectos: una pantalla que se queda con los permisos viejos.
    // 🔴 `user`, NO `staff`: verificado llamando al login real. La primera version usaba `staff`
    // y la app habria leido undefined sin un solo error de por medio.
    expect(r).toHaveProperty('accessToken')
    expect(r).toHaveProperty('refreshToken')
    expect(r).toHaveProperty('user')
    expect(r).not.toHaveProperty('staff')
    expect(r.user.venues[0]).toHaveProperty('roleDisplayName')
    expect(r.user.id).toBe('staff_ana')
    expect(r.user.venues[0].role).toBe(StaffRole.WAITER)
    expect(Array.isArray(r.user.venues[0].permissions)).toBe(true)
    expect((r.user.venues[0] as any).permisosVigentes).toBe(true) // H3: la lista es la efectiva de este servidor
  })

  it('crea la sesión entrante con authMethod PIN y colgada de la saliente', async () => {
    await llamar()

    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'staff_ana', venueId: VENUE, authMethod: AuthMethod.PIN, parentSessionId: SESION_ACTUAL }),
      expect.anything(),
    )
  })

  it('🔴 hz:4e87da3e:D6 · reclama y crea en UNA transacción, con el candado del aparato tomado antes', async () => {
    // El caso: la CAJERA B teclea su PIN → el relevo cierra a A → ⚠️ justo ahí el DUEÑO toca «Sacar aparato» → antes no
    // encontraba nada vivo y la sesión de B nacía viva. Con el mismo candado que «Sacar aparato», uno espera al otro.
    const candado = (sessionService as any).tomarCandadoDelAparato as jest.Mock
    await llamar()

    expect(candado).toHaveBeenCalledWith(expect.anything(), APARATO)
    const tx = candado.mock.calls[0][0]
    expect(revokeSessionMock).toHaveBeenCalledWith(SESION_ACTUAL, expect.any(String), tx)
    expect(createSessionMock).toHaveBeenCalledWith(expect.anything(), tx)
    expect(candado.mock.invocationCallOrder[0]).toBeLessThan(revokeSessionMock.mock.invocationCallOrder[0])
  })

  it('🔴 REVOCA la sesión saliente — si no, el token del anterior sigue sirviendo', async () => {
    await llamar()

    expect(revokeSessionMock).toHaveBeenCalledWith(SESION_ACTUAL, expect.stringContaining('switch'), expect.anything())
  })

  it('🔴 INVALIDA la caché de la sesión saliente — revocar sin invalidar la deja viva hasta 60 s', async () => {
    // Encontrado EN VIVO, no con mocks: tras cambiar de usuario, el token del anterior seguía
    // devolviendo 200. `revokeSession` escribe en la base, pero el middleware pregunta a una
    // caché de 60 s (`isSessionAliveCached`). En un mostrador, 60 segundos con el token del
    // dueño todavía sirviendo es exactamente el hueco que esta feature venía a cerrar.
    await llamar()

    expect(invalidateSession).toHaveBeenCalledWith(SESION_ACTUAL, 'switch_user')
  })

  it('🔴 CIERRA el socket del anterior — si no, sigue recibiendo avisos en tiempo real como él', async () => {
    // Revocar la sesión y vaciar la caché corta el acceso HTTP, pero el socket ya abierto vive
    // aparte: sin cerrarlo, el aparato sigue recibiendo eventos bajo la identidad de quien acaba
    // de salir hasta que la revalidación periódica lo cace, y eso son hasta 10 minutos.
    await llamar()

    expect(socketManager.disconnectBySession).toHaveBeenCalledWith(SESION_ACTUAL)
  })

  it('🔴 sólo busca en ESTE venue, con la persona y su acceso activos', async () => {
    await llamar()

    expect(mockPrisma.staffVenue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ venueId: VENUE, pin: '1234', active: true, staff: { active: true } }),
      }),
    )
  })

  it('🔴 un PIN que no existe da el MISMO error genérico que una persona inactiva', async () => {
    mockPrisma.staffVenue.findFirst.mockResolvedValue(null)
    const e1 = await llamar().catch(e => e.message)

    mockPrisma.staffVenue.findFirst.mockResolvedValue(null) // el filtro staff.active ya lo excluyó
    const e2 = await llamar({ pin: '9999' }).catch(e => e.message)

    // Si los mensajes distinguen, el aparato se vuelve un buscador de PINes válidos.
    expect(e1).toBe(e2)
    expect(e1).not.toMatch(/inactiv|baja|existe/i)
  })

  it('🔴 sin sesión actual NO se puede cambiar de usuario — el PIN no abre una tablet fría', async () => {
    await expect(llamar({ sesionActualId: undefined })).rejects.toThrow()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('bloqueo de pantalla: agrega `pinVersion` («<id de StaffVenue>:<versión>») de quien entra, sin tocar lo demás', async () => {
    mockPrisma.staffVenue.findFirst.mockResolvedValue(staffVenueEncontrado({ id: 'sv_ana', pinVersion: 4 }))
    const r: any = await llamar()

    expect(r.pinVersion).toBe('sv_ana:4')
    expect(r.user.id).toBe('staff_ana') // la forma del login sigue igual
  })

  it('bloqueo de pantalla: con `excluirStaffId`, la búsqueda deja fuera a esa persona', async () => {
    await llamar({ excluirStaffId: 'staff_titular' })

    expect(mockPrisma.staffVenue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: { not: 'staff_titular' } }) }),
    )
  })

  it('sin `excluirStaffId` la búsqueda es la de siempre (sin filtro de persona)', async () => {
    await llamar()

    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).not.toHaveProperty('staffId')
  })

  it('🔴 aunque la forma sea la del login, trae SÓLO este negocio — no las otras sucursales', async () => {
    const r: any = await llamar()

    expect(r.user.venues).toHaveLength(1)
    expect(r.user.venues[0].id).toBe(VENUE)
  })

  it('🔴 hz:ddfcd1d0:D5 · la sucursal trae si es almacén y si vende: quien entra por PIN en un almacén tampoco vende sin red', async () => {
    const sv = staffVenueEncontrado()
    mockPrisma.staffVenue.findFirst.mockResolvedValue({ ...sv, venue: { ...sv.venue, operationalRole: 'CEDIS', salesEnabled: false } })

    const r: any = await llamar()

    expect(r.user.venues[0]).toMatchObject({ operationalRole: 'CEDIS', salesEnabled: false })
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].include.venue.select).toMatchObject({
      operationalRole: true,
      salesEnabled: true,
    })
  })

  it('deja rastro en la bitácora: quién entró, a quién relevó y en qué sesión', async () => {
    // `logAction` está mockeado GLOBALMENTE en tests/__helpers__/setup.ts (trampa documentada del
    // repo): mirar prisma.activityLog.create aquí no vería nada aunque el código sí registre.
    await llamar()

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'POS_USER_SWITCHED',
        venueId: VENUE,
        staffId: 'staff_ana',
        data: expect.objectContaining({ sesionSaliente: SESION_ACTUAL }),
      }),
    )
  })

  it('hz:3171ad3c:D2 · la bitácora guarda la dirección de la persona, no la del borde', async () => {
    const req: any = {
      params: { venueId: VENUE },
      body: { pin: '1234' },
      headers: { 'x-device-id': APARATO, 'cf-connecting-ip': '203.0.113.18' },
      ip: '172.70.0.1',
      authContext: { sid: SESION_ACTUAL, userId: 'staff_saliente' },
    }
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }

    await switchUser(req, res, jest.fn())

    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'POS_USER_SWITCHED', ipAddress: '203.0.113.18' }))
  })
})

/**
 * Hallazgos de la auditoría de Codex del 2026-08-30 sobre este mismo diff (6 P1).
 *
 * Los cuatro que tocan este servicio tienen una raíz común y vale nombrarla: yo escribí el
 * modelo de seguridad en el docstring —«el PIN sólo se acepta ENCIMA de una sesión viva de ESTE
 * aparato»— y después NO lo hice cumplir en el código. El `sid` se exigía, pero la sesión que
 * nombra nunca se leía; el `X-Device-Id` se guardaba sin compararlo con nada. Una comprobación
 * que vive sólo en un comentario no es una comprobación.
 */
describe('switchUserByPin — cierres de la auditoría (2026-08-30)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createSessionMock.mockResolvedValue({ id: SESION_NUEVA })
    revokeSessionMock.mockResolvedValue(1)
    mockPrisma.session = {
      findUnique: jest.fn().mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: APARATO, revokedAt: null }),
    }
    mockPrisma.staffVenue = { findFirst: jest.fn().mockResolvedValue(staffVenueEncontrado()) }
    mockPrisma.venueRolePermission = { findFirst: jest.fn().mockResolvedValue(null) }
    mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]) }
    mockPrisma.activityLog = { create: jest.fn().mockResolvedValue({}) }
    mockPrisma.$transaction = jest.fn(async (fn: any) => (typeof fn === 'function' ? fn(mockPrisma) : Promise.all(fn)))
  })

  const llamar = (over: Record<string, unknown> = {}) =>
    switchUserByPin({ venueId: VENUE, pin: '1234', sesionActualId: SESION_ACTUAL, deviceId: APARATO, ...over } as any)

  it('🔴 [P1] dos relevos a la vez: el que PIERDE el reclamo no crea sesión', async () => {
    // El orden original era crear-y-luego-revocar, sin mirar el resultado. Dos peticiones
    // concurrentes pasaban ambas la autenticación, ambas creaban su sesión y ambas revocaban
    // la misma saliente: quedaban DOS sesiones válidas nacidas de un solo relevo, es decir dos
    // personas cobrando con identidades distintas desde una tablet que sólo cambió de manos una
    // vez. `revokeSession` es ahora el reclamo atómico (`updateMany` con `revokedAt: null`) y
    // quien recibe 0 filas es quien llegó segundo.
    revokeSessionMock.mockResolvedValue(0)

    await expect(llamar()).rejects.toThrow()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 [P1] un PIN equivocado NO revoca la sesión de quien estaba operando', async () => {
    // La contracara del arreglo de arriba, y la razón de que el reclamo vaya DESPUÉS de validar
    // el PIN y no antes: revocar primero convertiría cada dedazo del pinpad en un cierre de
    // sesión, y el cajero tendría que buscar su contraseña a media fila.
    mockPrisma.staffVenue.findFirst.mockResolvedValue(null)

    await expect(llamar()).rejects.toThrow()
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 [P1] una sesión SIN aparato (la del dashboard web) no puede relevar', async () => {
    // Éste es el hueco que más lejos llegaba: la ruta sólo exige token válido + membresía del
    // venue, así que una sesión del dashboard —que nunca manda `X-Device-Id`— podía inventarse
    // el header y acuñar una sesión de POS por PIN. Exigir que la saliente TENGA aparato cierra
    // la puerta por construcción, sin listas de qué carril puede y qué carril no.
    mockPrisma.session.findUnique.mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: null, revokedAt: null })

    // Y el mensaje NO es «PIN incorrecto»: quien teclea bien y lee eso lo repite convencido de
    // que la máquina se equivoca. Se le dice el camino de salida — entrar con su contraseña.
    await expect(llamar()).rejects.toThrow(/contraseña/i)
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 [P1] el aparato del header tiene que ser EL MISMO de la sesión saliente', async () => {
    // Sin esto el `X-Device-Id` era decoración: se heredaba a la sesión entrante sin comprobar
    // nada, así que la tablet A podía declararse tablet B — y entonces «sacar la tablet B» desde
    // el dashboard mataba una sesión que estaba corriendo en otro mostrador.
    await expect(llamar({ deviceId: 'otra-tablet' })).rejects.toThrow()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 una sesión que entró por PIN sólo releva en SU venue, y la saliente tiene que estar viva', async () => {
    // Una sesión PIN está anclada a su sucursal (no puede renovarse hacia otra): tampoco releva en otra.
    mockPrisma.session.findUnique.mockResolvedValue({
      id: SESION_ACTUAL,
      venueId: 'otro_venue',
      deviceId: APARATO,
      revokedAt: null,
      authMethod: AuthMethod.PIN,
    })
    await expect(llamar()).rejects.toThrow()

    mockPrisma.session.findUnique.mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: APARATO, revokedAt: new Date() })
    await expect(llamar()).rejects.toThrow()

    mockPrisma.session.findUnique.mockResolvedValue(null)
    await expect(llamar()).rejects.toThrow()

    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔑 quien entró con contraseña en otra sucursal y se cambió a ésta SÍ releva aquí (dueño con varias sucursales, 30-nov)', async () => {
    // Producción, 30-nov: el dueño entró en una sucursal, se cambió a otra en el POS (la renovación lo permite a una
    // sesión de contraseña) y «Cambiar usuario» con el PIN correcto del gerente de ESTA decía «PIN incorrecto»,
    // porque la sesión seguía anotada en la de entrada. La ruta ya exige que quien llama pertenezca a esta sucursal.
    mockPrisma.session.findUnique.mockResolvedValue({
      id: SESION_ACTUAL,
      venueId: 'otro_venue',
      deviceId: APARATO,
      revokedAt: null,
      authMethod: AuthMethod.PASSWORD,
    })

    await expect(llamar()).resolves.toHaveProperty('accessToken')
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: VENUE, authMethod: AuthMethod.PIN, parentSessionId: SESION_ACTUAL, deviceId: APARATO }),
      expect.anything(),
    )
  })

  it('🔴 al cruzar de sucursal, quien entrega la tablet tiene que estar dado de alta y activo AQUÍ (lo mismo que pide la renovación)', async () => {
    // Codex r2 (30-nov): un dueño sólo por organización, o con su acceso a esta sucursal desactivado, no podía renovar
    // hacia aquí, pero sí entregar la tablet aquí. Ahora se le pide la misma membresía directa y activa.
    mockPrisma.session.findUnique.mockResolvedValue({
      id: SESION_ACTUAL,
      staffId: 'staff_dueno',
      venueId: 'otro_venue',
      deviceId: APARATO,
      revokedAt: null,
      authMethod: AuthMethod.PASSWORD,
    })
    mockPrisma.staffVenue.findFirst.mockResolvedValueOnce(null) // la membresía del saliente aquí: no hay

    await expect(llamar()).rejects.toThrow()
    expect(mockPrisma.staffVenue.findFirst).toHaveBeenNthCalledWith(1, {
      where: { staffId: 'staff_dueno', venueId: VENUE, active: true, staff: { active: true } },
      select: { id: true },
    })
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])('🔴 [P1] un venue %s no puede acuñar tokens nuevos por PIN', async estado => {
    // Yo leía `venue.status` en el `select` y no lo comparaba con nada. El login móvil sí lo
    // aplica (`pickOperationalVenueForLogin`), así que un local cortado por falta de pago no
    // puede entrar por la puerta principal — pero sí por ésta, que es la misma puerta con otra
    // llave. Se reusa `OPERATIONAL_VENUE_STATUSES`, no una segunda lista que pueda divergir.
    mockPrisma.staffVenue.findFirst.mockResolvedValue(staffVenueEncontrado({ venue: { ...staffVenueEncontrado().venue, status: estado } }))

    await expect(llamar()).rejects.toThrow()
    expect(createSessionMock).not.toHaveBeenCalled()
  })
  it('🔴 [D7] un negocio a medio alta del asistente no acuña tokens nuevos por PIN', async () => {
    // Una tablet con sesión de ANTES del arreglo podía seguir operando el negocio sin plan cambiando de usuario.
    const venue = {
      ...staffVenueEncontrado().venue,
      status: 'ONBOARDING',
      organization: { onboardingProgress: { completedAt: null, wizardVersion: 2 } },
    }
    mockPrisma.staffVenue.findFirst.mockResolvedValue(staffVenueEncontrado({ venue }))

    await expect(llamar()).rejects.toMatchObject({ code: 'ALTA_SIN_TERMINAR' })
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].include.venue.select.organization).toBeDefined()
  })

  it('un ONBOARDING del SUPERADMIN (KYC, sin alta del asistente) sigue cambiando de usuario', async () => {
    const venue = { ...staffVenueEncontrado().venue, status: 'ONBOARDING', organization: { onboardingProgress: null } }
    mockPrisma.staffVenue.findFirst.mockResolvedValue(staffVenueEncontrado({ venue }))

    await expect(llamar()).resolves.toBeDefined()
  })
})

/**
 * hz:4e87da3e:D2 (dirección F) · con la app nueva, el relevo NO cierra a quien sale: prepara a quien entra («pendiente») y
 * A se cierra cuando B usa su llave por primera vez (`activarSiPendiente`). Si la respuesta del PIN se pierde, A sigue viva
 * y la tablet no sale a «Iniciar sesión».
 *
 * 🔴 Sólo ANDROID/WINDOWS ≥ 2.25.24: antes de esa versión la app guardaba una renovación tardía de A encima de la llave de B
 * (revisor F r1). Las viejas, iOS y lo ilegible siguen el camino de hoy.
 */
describe('relevoAlPrimerUso — el corte por versión', () => {
  it.each([
    ['ANDROID', '2.25.24', true],
    ['android', '2.25.30', true],
    ['ANDROID', '2.25.24-93', true],
    ['ANDROID', '2.25.24-escritorio', true], // WINDOWS manda ANDROID
    ['ANDROID', '2.26.0', true],
    ['ANDROID', '2.25.23', false],
    ['ANDROID', '2.25.23-92', false],
    ['ANDROID', 'abc', false],
    ['ANDROID', undefined, false],
    ['ANDROID', ['2.25.24', '2.25.24'], false], // cabecera repetida: Express da arreglo
    ['IOS', '1.20.0', false],
    [undefined, '2.25.24', false],
  ])('%p %p ⇒ %p', (plataforma, version, esperado) => {
    expect(relevoAlPrimerUso(plataforma, version)).toBe(esperado)
  })
})

describe('switchUserByPin — relevo al primer uso (hz:4e87da3e:D2)', () => {
  const NUEVA = { plataforma: 'ANDROID', version: '2.25.24' }
  const VIEJA = { plataforma: 'ANDROID', version: '2.25.23' }

  beforeEach(() => {
    jest.clearAllMocks()
    createSessionMock.mockResolvedValue({ id: SESION_NUEVA })
    revokeSessionMock.mockResolvedValue(1)
    mockPrisma.session = {
      findUnique: jest.fn().mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: APARATO, revokedAt: null }),
      findFirst: jest.fn().mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, venuesConLlave: [] }),
      update: jest.fn().mockResolvedValue({}),
    }
    mockPrisma.staffVenue = { findFirst: jest.fn().mockResolvedValue(staffVenueEncontrado()) }
    mockPrisma.venueRolePermission = { findFirst: jest.fn().mockResolvedValue(null) }
    mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]) }
    mockPrisma.$transaction = jest.fn(async (fn: any) => fn(mockPrisma))
  })

  const llamar = (app: unknown) =>
    switchUserByPin({ venueId: VENUE, pin: '1234', sesionActualId: SESION_ACTUAL, deviceId: APARATO, app } as any)

  it('🔴 app 2.25.24: NO cierra a A; crea a B pendiente, colgada de A, bajo el candado y con A comprobada viva', async () => {
    const candado = (sessionService as any).tomarCandadoDelAparato as jest.Mock
    const r: any = await llamar(NUEVA)

    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: VENUE, parentSessionId: SESION_ACTUAL, deviceId: APARATO, pendienteDeUso: true }),
      expect.anything(),
    )
    const tx = candado.mock.calls[0][0]
    expect(mockPrisma.session.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: SESION_ACTUAL, revokedAt: null } }))
    expect(candado.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.session.findFirst.mock.invocationCallOrder[0])
    expect(createSessionMock.mock.calls[0][1]).toBe(tx)
    // La respuesta es la misma de siempre (la app no cambia).
    expect(r).toHaveProperty('accessToken')
    expect(r.user.id).toBe('staff_ana')
  })

  it('🔴 app 2.25.24: A sigue sirviendo hasta el primer uso de B — ni lápida, ni socket cortado, ni bitácora (va en la activación, N6)', async () => {
    await llamar(NUEVA)

    expect(invalidateSession).not.toHaveBeenCalled()
    expect(socketManager.disconnectBySession).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 app 2.25.24: si A ya no está viva bajo el candado («Sacar aparato» justo antes), B no nace', async () => {
    mockPrisma.session.findFirst.mockResolvedValue(null)

    await expect(llamar(NUEVA)).rejects.toThrow('PIN incorrecto')
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 Codex código r3 #1 · A nació en otra sucursal y no la trae anotada: el PIN la anota aquí, bajo el candado', async () => {
    // ANA se cambió a ESTA sucursal antes de D13 (su lista quedó vacía) → BETO teclea su PIN aquí y la respuesta se pierde →
    // BETO cierra todas sus sesiones → el DUEÑO saca el aparato aquí: sin la anotación no encontraba a ANA.
    const candado = (sessionService as any).tomarCandadoDelAparato as jest.Mock
    mockPrisma.session.findFirst.mockResolvedValue({ id: SESION_ACTUAL, venueId: 'venue_de_entrada', venuesConLlave: [] })

    await llamar(NUEVA)

    expect(mockPrisma.session.update).toHaveBeenCalledWith({
      where: { id: SESION_ACTUAL },
      data: { venuesConLlave: { push: VENUE } },
    })
    expect(candado.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.session.update.mock.invocationCallOrder[0])
    expect(mockPrisma.session.update.mock.invocationCallOrder[0]).toBeLessThan(createSessionMock.mock.invocationCallOrder[0])
  })

  it.each([
    ['nació aquí', { venueId: VENUE, venuesConLlave: [] }],
    ['ya la trae anotada', { venueId: 'venue_de_entrada', venuesConLlave: [VENUE] }],
  ])('Codex código r3 #1 · A %s: no se escribe nada', async (_caso, fila) => {
    mockPrisma.session.findFirst.mockResolvedValue({ id: SESION_ACTUAL, ...fila })

    await llamar(NUEVA)

    expect(mockPrisma.session.update).not.toHaveBeenCalled()
  })

  it('🔴 N5 · app 2.25.23 (guarda la renovación tardía de A sin revisar): el camino de hoy, A se cierra en el PIN', async () => {
    await llamar(VIEJA)

    expect(revokeSessionMock).toHaveBeenCalledWith(SESION_ACTUAL, 'switch_user', expect.anything())
    expect(createSessionMock.mock.calls[0][0].pendienteDeUso).toBeFalsy()
    expect(invalidateSession).toHaveBeenCalledWith(SESION_ACTUAL, 'switch_user')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'POS_USER_SWITCHED' }))
  })

  it('iOS: el camino de hoy', async () => {
    await llamar({ plataforma: 'IOS', version: '1.20.0' })

    expect(revokeSessionMock).toHaveBeenCalled()
    expect(createSessionMock.mock.calls[0][0].pendienteDeUso).toBeFalsy()
  })
})

/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: el POS reconoce un dedo y manda el PIN guardado de ESA persona con
 * `huella: { paraStaffVenueId, huellaRevision }`. El servidor lo acepta sólo como esa persona y sólo con su huella vigente.
 * Sin `huella` (apps viejas, o `null`) todo es exactamente lo de hoy.
 */
describe('switchUserByPin — «este PIN debe ser de esta persona» (huella)', () => {
  const ANA_SV = 'csvana0000000000000000000'
  const REV = 'crevision000000000000000a'
  const huella = { paraStaffVenueId: ANA_SV, huellaRevision: REV }
  const DE_HOY = {
    venueId: VENUE,
    pin: '1234',
    active: true,
    staff: { active: true },
  }

  beforeEach(() => {
    jest.clearAllMocks()
    createSessionMock.mockResolvedValue({ id: SESION_NUEVA })
    revokeSessionMock.mockResolvedValue(1)
    mockPrisma.session = {
      findUnique: jest.fn().mockResolvedValue({ id: SESION_ACTUAL, venueId: VENUE, deviceId: APARATO, revokedAt: null }),
    }
    mockPrisma.staffVenue = { findFirst: jest.fn().mockResolvedValue(staffVenueEncontrado({ id: ANA_SV })) }
    mockPrisma.plantillaDactilar = {
      findUnique: jest.fn().mockResolvedValue({ venueId: VENUE, revision: REV, quitadaAt: null }),
    }
    mockPrisma.venueRolePermission = { findFirst: jest.fn().mockResolvedValue(null) }
    mockPrisma.venueRoleConfig = { findMany: jest.fn().mockResolvedValue([]) }
    mockPrisma.activityLog = { create: jest.fn().mockResolvedValue({}) }
    mockPrisma.$transaction = jest.fn(async (fn: any) => (typeof fn === 'function' ? fn(mockPrisma) : Promise.all(fn)))
  })

  const llamar = (over: Record<string, unknown> = {}) =>
    switchUserByPin({ venueId: VENUE, pin: '1234', sesionActualId: SESION_ACTUAL, deviceId: APARATO, ...over } as any)
  const rechazo = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e,
    )

  it('🔴 sin `huella` la consulta es la de hoy: el `where` no gana llaves y la huella ni se consulta', async () => {
    await llamar()
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).toEqual(DE_HOY)
    await llamar({ huella: null })
    expect(mockPrisma.staffVenue.findFirst.mock.calls[1][0].where).toEqual(DE_HOY)
    expect(mockPrisma.plantillaDactilar.findUnique).not.toHaveBeenCalled()
  })

  it('con `huella` de la dueña: la búsqueda agrega SU id, revisa su huella vigente y entra (la misma forma del login)', async () => {
    const r: any = await llamar({ huella })

    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).toEqual({ ...DE_HOY, id: ANA_SV })
    expect(mockPrisma.plantillaDactilar.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { staffVenueId: ANA_SV } }))
    expect(r.user.id).toBe('staff_ana')
    expect(r).toHaveProperty('accessToken')
    expect(createSessionMock).toHaveBeenCalledTimes(1)
  })

  it('🔴 PIN de otra persona e inexistente: 422 HUELLA_PIN_VIEJO, la MISMA respuesta (nunca el 401 «PIN incorrecto»)', async () => {
    // La búsqueda filtrada por el id de la dueña no encuentra a nadie en ninguno de los dos casos.
    mockPrisma.staffVenue.findFirst.mockResolvedValue(null)
    const ajeno: any = await rechazo(llamar({ huella, pin: '2222' }))
    const inventado: any = await rechazo(llamar({ huella, pin: '9999' }))

    for (const e of [ajeno, inventado]) {
      expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', message: 'No pude usar tu huella: escribe tu PIN' })
      expect(e.pinAcerto).toBe(false) // el PIN equivocado SÍ gasta intento, como hoy
    }
    expect({ s: ajeno.statusCode, c: ajeno.code, m: ajeno.message }).toEqual({
      s: inventado.statusCode,
      c: inventado.code,
      m: inventado.message,
    })
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(revokeSessionMock).not.toHaveBeenCalled()
  })

  it.each([
    ['sin huella vigente (quitada)', { venueId: VENUE, revision: REV, quitadaAt: new Date() }],
    ['sin huella registrada', null],
    ['con otra revisión (la volvió a registrar)', { venueId: VENUE, revision: 'crevision000000000000000b', quitadaAt: null }],
  ])('🔴 PIN correcto de la dueña %s ⇒ la MISMA respuesta, devuelve el intento y NO relevó a nadie', async (_caso, fila) => {
    mockPrisma.plantillaDactilar.findUnique.mockResolvedValue(fila)
    const e: any = await rechazo(llamar({ huella }))

    expect(e).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', message: 'No pude usar tu huella: escribe tu PIN' })
    expect(e.pinAcerto).toBe(true)
    expect(revokeSessionMock).not.toHaveBeenCalled()
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('🔴 con `huella` el rechazo no es `PinIncorrectoError` (el destape del bloqueo lo traduciría a PIN_INCORRECTO)', async () => {
    mockPrisma.staffVenue.findFirst.mockResolvedValue(null)
    expect(await rechazo(llamar({ huella }))).not.toBeInstanceOf(PinIncorrectoError)
    // …y sin `huella` el rechazo sigue siendo el de hoy.
    expect(await rechazo(llamar())).toBeInstanceOf(PinIncorrectoError)
  })

  it('con `huella` y `excluirStaffId` (destapar el bloqueo) la búsqueda lleva las dos cosas', async () => {
    await llamar({ huella, excluirStaffId: 'staff_titular' })
    expect(mockPrisma.staffVenue.findFirst.mock.calls[0][0].where).toEqual({ ...DE_HOY, id: ANA_SV, staffId: { not: 'staff_titular' } })
  })
})
