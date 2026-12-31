/*
  tests/api-tests/mobile/pinDeLaHuella.api.test.ts

  Huella en lugar del PIN (hz:45c542ef:D1), Task 3: «este PIN debe ser de ESTA persona» en las 8 rutas que hoy reciben un PIN,
  de punta a punta con Express real + supertest (JWT, membresía, esquema, limitador, controlador y servicio reales; sólo la base
  y las sesiones del relevo van simuladas):

    POST …/auth/switch-user          POST …/time-clock/identify       POST …/time-clock/clock-out
    POST …/auth/screen-unlock        POST …/time-clock/clock-in       POST …/time-clock/break/start · break/end
    POST …/permission-overrides

  Por cada ruta, el mismo guion:
    · campo AUSENTE y `null` (apps viejas): contesta lo de hoy, idéntico entre sí y con la huella de la dueña;
    · PIN de OTRA persona, PIN inexistente, huella QUITADA y revisión VIEJA: la MISMA respuesta exacta, 422 HUELLA_PIN_VIEJO
      (nunca el 401 de «PIN incorrecto», que el POS leería como «tu sesión murió»);
    · un campo con otro tipo ⇒ 400, sin llegar a la base.
  Y la cubeta del limitador con intentos MEZCLADOS: sólo el PIN ajeno o inventado gasta intento; el rechazo de la huella con el
  PIN CORRECTO lo devuelve.
*/
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret'
process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret'
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret'
process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie-secret'
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb?schema=public'

jest.mock('../../../src/config/session', () => {
  const noop = (req: any, _res: any, next: any) => next()
  return { __esModule: true, default: noop }
})
jest.mock('../../../src/config/swagger', () => ({ __esModule: true, setupSwaggerUI: jest.fn() }))
// El relevo (crear y reclamar sesiones) y la caché de sesión viva se cubren en sus suites; aquí se prueba el contrato HTTP.
jest.mock('../../../src/services/auth/session.service', () => ({
  ...jest.requireActual('../../../src/services/auth/session.service'),
  createSession: jest.fn(),
  revokeSession: jest.fn(),
  tomarCandadoDelAparato: jest.fn(),
}))
jest.mock('../../../src/services/auth/sessionCache', () => ({
  ...jest.requireActual('../../../src/services/auth/sessionCache'),
  estadoDeSesionCached: async () => ({ viva: true, motivo: null }),
  invalidateSession: jest.fn(),
}))
jest.mock('../../../src/services/auth/refreshGrant.service', () => ({
  ...jest.requireActual('../../../src/services/auth/refreshGrant.service'),
  issueGrant: jest.fn(),
}))

import jwt from 'jsonwebtoken'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import * as sessionService from '../../../src/services/auth/session.service'

const app = require('../../../src/app').default

const VENUE = 'clvenuehuella0000000000a'
const BASE = `/api/v1/mobile/venues/${VENUE}`
const APARATO = 'tablet-caja-1'
const SESION = 'clsesiontitular00000000a'
const REV = 'crevision000000000000000a'
const REV_VIEJA = 'crevision000000000000000b'

type Fila = { id: string; staffId: string; pin: string; nombre: string }
const TITULAR: Fila = { id: 'csvtitular00000000000000a', staffId: 'cstitular00000000000000a', pin: '3333', nombre: 'Titular' }
const ANA: Fila = { id: 'csvana0000000000000000000', staffId: 'cstana0000000000000000000', pin: '1111', nombre: 'Ana' }
const BETO: Fila = { id: 'csvbeto000000000000000000', staffId: 'cstbeto000000000000000000', pin: '2222', nombre: 'Beto' }
const PERSONAS = [TITULAR, ANA, BETO]

const filaCompleta = (f: Fila) => ({
  id: f.id,
  staffId: f.staffId,
  venueId: VENUE,
  pin: f.pin,
  pinVersion: 2,
  role: 'MANAGER',
  active: true,
  permissionSetId: null,
  permissionSet: null,
  staff: {
    id: f.staffId,
    firstName: f.nombre,
    lastName: 'Prueba',
    email: `${f.nombre.toLowerCase()}@example.test`,
    photoUrl: null,
    phone: null,
    active: true,
    createdAt: new Date(),
  },
  venue: {
    id: VENUE,
    name: 'Negocio de prueba',
    slug: 'negocio-de-prueba',
    logo: null,
    type: 'RESTAURANT',
    status: 'ACTIVE',
    kycStatus: 'APPROVED',
    organizationId: 'clorg000000000000000000a',
    timezone: 'America/Mexico_City',
    organization: { onboardingProgress: null },
  },
})

/** La huella vigente de cada persona que la tiene (Beto no la tiene). */
let huellas: Record<string, { venueId: string; revision: string; quitadaAt: Date | null }>

function token() {
  return jwt.sign(
    { sub: TITULAR.staffId, orgId: 'clorg000000000000000000a', venueId: VENUE, role: 'MANAGER', sid: SESION, pos: true },
    process.env.ACCESS_TOKEN_SECRET as string,
    { expiresIn: '15m' },
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  huellas = {
    [ANA.id]: { venueId: VENUE, revision: REV, quitadaAt: null },
    [TITULAR.id]: { venueId: VENUE, revision: REV, quitadaAt: null },
  }
  const crear = sessionService.createSession as jest.Mock
  crear.mockResolvedValue({ id: 'clsesionnueva0000000000a' })
  ;(sessionService.revokeSession as jest.Mock).mockResolvedValue(1)

  prismaMock.$transaction.mockImplementation((async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg))) as any)
  // La persona está activa, la sesión viva del aparato es la de la titular del candado y la membresía es de ella.
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.session.findUnique.mockResolvedValue({
    id: SESION,
    staffId: TITULAR.staffId,
    venueId: VENUE,
    deviceId: APARATO,
    revokedAt: null,
    authMethod: 'PASSWORD',
  } as any)
  prismaMock.staffVenue.findUnique.mockImplementation((async (args: any) => {
    const llave = args?.where?.staffId_venueId
    if (!llave || llave.venueId !== VENUE) return null
    return filaCompleta(PERSONAS.find(p => p.staffId === llave.staffId) ?? TITULAR)
  }) as any)
  // La búsqueda del PIN de cada ruta: honra el pin, el venue, el id de la persona y la exclusión de la titular.
  prismaMock.staffVenue.findFirst.mockImplementation((async ({ where }: any) => {
    const f = PERSONAS.find(
      p =>
        p.pin === where.pin &&
        where.venueId === VENUE &&
        (where.id === undefined || p.id === where.id) &&
        (where.staffId?.not === undefined || p.staffId !== where.staffId.not),
    )
    return f ? filaCompleta(f) : null
  }) as any)
  prismaMock.plantillaDactilar.findUnique.mockImplementation((async ({ where }: any) => huellas[where.staffVenueId] ?? null) as any)
  // El aparato está dado de alta en la sucursal: el checador sólo revisa el PIN desde uno suyo (hz:4c6cc82a:D2).
  prismaMock.terminal.findUnique.mockResolvedValue({ status: 'ACTIVE' } as any)
  prismaMock.venueRolePermission.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
  prismaMock.venueSettings.findUnique.mockResolvedValue({
    attendanceEnabled: true,
    requireClockInPhoto: false,
    managerPinOverrideEnabled: true,
  } as any)
  prismaMock.permissionOverride.create.mockImplementation((async ({ data }: any) => data) as any)
  // El checador: nadie con turno abierto ni olvidado.
  prismaMock.timeEntry.findFirst.mockResolvedValue(null)
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.timeEntryBreak.findMany.mockResolvedValue([])
  prismaMock.toqueDeDescanso = { findMany: jest.fn().mockResolvedValue([]) }
  prismaMock.$queryRaw.mockResolvedValue([{ leidoEn: Date.now() * 1000 }])
  prismaMock.timeEntry.create.mockImplementation((async (args: any) => ({
    id: 'cte00000000000000000000a',
    ...args.data,
    staff: {},
  })) as any)
})

interface Ruta {
  nombre: string
  url: string
  /** Lo que la ruta contesta hoy cuando el PIN es de ANA (la persona de la huella). */
  estadoDeHoy: number
  cuerpo: (pin: string) => Record<string, unknown>
  conSesion: boolean
}
const RUTAS: Ruta[] = [
  { nombre: 'switch-user', url: '/auth/switch-user', estadoDeHoy: 200, cuerpo: pin => ({ pin }), conSesion: true },
  { nombre: 'screen-unlock', url: '/auth/screen-unlock', estadoDeHoy: 200, cuerpo: pin => ({ pin, puedeRelevo: true }), conSesion: true },
  {
    nombre: 'permission-overrides',
    url: '/permission-overrides',
    estadoDeHoy: 201,
    cuerpo: pin => ({ pin, permission: 'orders:merge' }),
    conSesion: true,
  },
  { nombre: 'time-clock/identify', url: '/time-clock/identify', estadoDeHoy: 200, cuerpo: pin => ({ pin }), conSesion: false },
  { nombre: 'time-clock/clock-in', url: '/time-clock/clock-in', estadoDeHoy: 201, cuerpo: pin => ({ pin }), conSesion: false },
  // Sin turno abierto, sus respuestas «de hoy» son el 400 de siempre: lo que importa es que NO es el rechazo de huella.
  { nombre: 'time-clock/clock-out', url: '/time-clock/clock-out', estadoDeHoy: 400, cuerpo: pin => ({ pin }), conSesion: false },
  { nombre: 'time-clock/break/start', url: '/time-clock/break/start', estadoDeHoy: 400, cuerpo: pin => ({ pin }), conSesion: false },
  { nombre: 'time-clock/break/end', url: '/time-clock/break/end', estadoDeHoy: 400, cuerpo: pin => ({ pin }), conSesion: false },
]

const huellaDe = (f: Fila, revision = REV) => ({ paraStaffVenueId: f.id, huellaRevision: revision })

/** Una petición a la ruta, con un IP y una sesión propios para no mezclar cubetas del limitador entre pruebas. */
function llamar(r: Ruta, cuerpo: Record<string, unknown>, ip = '10.11.0.1', sesion?: string) {
  const t = r.conSesion ? (sesion ?? token()) : undefined
  let req = request(app).post(`${BASE}${r.url}`).set('X-Forwarded-For', ip)
  if (t) req = req.set('Authorization', `Bearer ${t}`).set('X-Device-Id', APARATO)
  else req = req.set('X-Device-Id', APARATO).set('X-Device-Platform', 'ANDROID')
  return req.send(cuerpo)
}

/** Lo que ve quien llama en un rechazo de huella. */
const rechazo = (res: request.Response) => ({ status: res.status, code: res.body?.code, message: res.body?.message })
const HUELLA_PIN_VIEJO = { status: 422, code: 'HUELLA_PIN_VIEJO', message: 'No pude usar tu huella: escribe tu PIN' }

describe.each(RUTAS)('$nombre', ruta => {
  // Cada ruta, su IP: ni los PIN ajenos de una gastan el tope de otra.
  const ip = `10.20.${RUTAS.indexOf(ruta)}.1`

  it('🔴 con el campo AUSENTE (apps viejas) contesta lo de hoy; con `null` y con la huella de la dueña, lo MISMO', async () => {
    const hoy = await llamar(ruta, ruta.cuerpo(ANA.pin), ip)
    expect(hoy.status).toBe(ruta.estadoDeHoy)
    expect(hoy.body.code).not.toBe('HUELLA_PIN_VIEJO')

    const conNull = await llamar(ruta, { ...ruta.cuerpo(ANA.pin), paraStaffVenueId: null, huellaRevision: null }, ip)
    const conLaDuena = await llamar(ruta, { ...ruta.cuerpo(ANA.pin), ...huellaDe(ANA) }, ip)

    expect(conNull.status).toBe(hoy.status)
    expect(conLaDuena.status).toBe(hoy.status)
    expect(conLaDuena.body.code).toBe(hoy.body.code)
    expect(conLaDuena.body.success).toBe(hoy.body.success)
  })

  it('🔴 PIN de OTRA persona ⇒ 422 HUELLA_PIN_VIEJO (nunca el 401 de «PIN incorrecto»)', async () => {
    const res = await llamar(ruta, { ...ruta.cuerpo(BETO.pin), ...huellaDe(ANA) }, ip)
    expect(rechazo(res)).toEqual(HUELLA_PIN_VIEJO)
    expect(res.status).not.toBe(401)
  })

  it('🔴 sin oráculo: PIN inexistente, huella quitada y revisión vieja contestan EXACTAMENTE igual que el PIN ajeno', async () => {
    const ajeno = await llamar(ruta, { ...ruta.cuerpo(BETO.pin), ...huellaDe(ANA) }, ip)
    const inexistente = await llamar(ruta, { ...ruta.cuerpo('9999'), ...huellaDe(ANA) }, ip)
    const revisionVieja = await llamar(ruta, { ...ruta.cuerpo(ANA.pin), ...huellaDe(ANA, REV_VIEJA) }, ip)
    huellas[ANA.id] = { venueId: VENUE, revision: REV, quitadaAt: new Date() }
    const quitada = await llamar(ruta, { ...ruta.cuerpo(ANA.pin), ...huellaDe(ANA) }, ip)

    for (const r of [ajeno, inexistente, revisionVieja, quitada]) expect(rechazo(r)).toEqual(HUELLA_PIN_VIEJO)
    // Ni siquiera el cuerpo completo los distingue.
    for (const r of [inexistente, revisionVieja, quitada]) expect(r.body).toEqual(ajeno.body)
  })

  it('el rechazo de huella no deja nada hecho (ni sesión nueva, ni token, ni checada)', async () => {
    huellas[ANA.id] = { venueId: VENUE, revision: REV, quitadaAt: new Date() }
    await llamar(ruta, { ...ruta.cuerpo(ANA.pin), ...huellaDe(ANA) }, ip)
    expect(sessionService.createSession).not.toHaveBeenCalled()
    expect(sessionService.revokeSession).not.toHaveBeenCalled()
    expect(prismaMock.permissionOverride.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it.each([
    ['la persona no es texto', { paraStaffVenueId: 42, huellaRevision: REV }],
    ['la persona es un objeto', { paraStaffVenueId: { not: null }, huellaRevision: REV }],
    ['la persona no es un cuid', { paraStaffVenueId: 'hola', huellaRevision: REV }],
    ['falta la revisión', { paraStaffVenueId: ANA.id }],
    ['la revisión no es un cuid', { paraStaffVenueId: ANA.id, huellaRevision: 'viejo' }],
  ])('un campo con otro tipo ⇒ 400, sin tocar la base (%s)', async (_caso, extra) => {
    const res = await llamar(ruta, { ...ruta.cuerpo(ANA.pin), ...extra }, ip)
    expect(res.status).toBe(400)
    expect(prismaMock.plantillaDactilar.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
  })
})

describe('el candado de la pantalla (screen-unlock)', () => {
  const unlock = RUTAS[1]
  const ip = '10.30.0.1'

  it('🔑 la titular con su huella vigente destapa (UNLOCKED), sin tocar la sesión', async () => {
    const res = await llamar(unlock, { pin: TITULAR.pin, puedeRelevo: true, ...huellaDe(TITULAR) }, ip)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ result: 'UNLOCKED' })
    expect(sessionService.revokeSession).not.toHaveBeenCalled()
  })

  it('🔴 la titular con su PIN correcto y la huella quitada no destapa: 422 HUELLA_PIN_VIEJO', async () => {
    huellas[TITULAR.id] = { venueId: VENUE, revision: REV, quitadaAt: new Date() }
    expect(rechazo(await llamar(unlock, { pin: TITULAR.pin, puedeRelevo: true, ...huellaDe(TITULAR) }, ip))).toEqual(HUELLA_PIN_VIEJO)
  })

  it('🔑 otra persona con su huella ⇒ SWITCHED (el relevo de hoy)', async () => {
    const res = await llamar(unlock, { pin: ANA.pin, puedeRelevo: true, ...huellaDe(ANA) }, ip)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ result: 'SWITCHED', user: { id: ANA.staffId } })
  })

  it('🔴 CORTE DEL CANDADO: la titular con operaciones sin enviar (puedeRelevo=false) da el 422 PIN_INCORRECTO de HOY aunque venga la huella', async () => {
    for (const pin of [ANA.pin, BETO.pin, '9999']) {
      const res = await llamar(unlock, { pin, puedeRelevo: false, ...huellaDe(ANA) }, ip)
      expect(res.status).toBe(422)
      expect(res.body).toMatchObject({ code: 'PIN_INCORRECTO', message: 'PIN incorrecto' })
    }
    expect(prismaMock.plantillaDactilar.findUnique).not.toHaveBeenCalled()
    expect(sessionService.revokeSession).not.toHaveBeenCalled()
  })

  it('🔴 la huella de la TITULAR con su PIN viejo y operaciones sin enviar ⇒ 422 HUELLA_PIN_VIEJO (no el corte): la caja descarta esa copia', async () => {
    // El DUEÑO le cambió el PIN (hoy es 3333); la caja manda el que tenía guardado con la huella de ella.
    for (const puedeRelevo of [false, true]) {
      const res = await llamar(unlock, { pin: '7777', puedeRelevo, ...huellaDe(TITULAR) }, ip)
      expect(rechazo(res)).toEqual(HUELLA_PIN_VIEJO)
    }
    expect(sessionService.revokeSession).not.toHaveBeenCalled()
    expect(sessionService.createSession).not.toHaveBeenCalled()
  })

  it('la sesión y el aparato se piden igual: sin sesión viva de ESTE aparato, el 401 de hoy', async () => {
    const res = await request(app)
      .post(`${BASE}${unlock.url}`)
      .set('Authorization', `Bearer ${token()}`)
      .set('X-Device-Id', 'otra-tablet')
      .set('X-Forwarded-For', ip)
      .send({ pin: ANA.pin, puedeRelevo: true, ...huellaDe(ANA) })
    expect(res.status).toBe(401)
  })
})

/**
 * La cubeta del limitador de cada familia, con intentos MEZCLADOS. En pruebas el tope es el de desarrollo (100 por IP o por
 * sesión, 200 por negocio); en producción es 10 y 20 y la lógica es la misma (`pin-huella-devuelve-intento.test.ts`).
 */
describe('limitador: sólo el PIN ajeno o inventado gasta intento', () => {
  const FAMILIAS: Array<[string, Ruta, string]> = [
    ['checador (pinLoginRateLimiter)', RUTAS[3], '10.40.0.1'],
    ['cambiar de usuario (pinSwitchUserRateLimiter)', RUTAS[0], '10.40.1.1'],
    ['autorización de gerente (pinOverrideRateLimiter)', RUTAS[2], '10.40.2.1'],
  ]

  it.each(FAMILIAS)(
    '%s',
    async (_nombre, ruta, ip) => {
      // Su propia sesión: la cubeta de «Cambiar usuario» cuenta por sesión (`sid`), no por IP.
      const sesionPropia = jwt.sign(
        { sub: TITULAR.staffId, orgId: 'clorg000000000000000000a', venueId: VENUE, role: 'MANAGER', sid: `${SESION}-${ip}`, pos: true },
        process.env.ACCESS_TOKEN_SECRET as string,
        { expiresIn: '15m' },
      )
      prismaMock.session.findUnique.mockResolvedValue({
        id: `${SESION}-${ip}`,
        staffId: TITULAR.staffId,
        venueId: VENUE,
        deviceId: APARATO,
        revokedAt: null,
        authMethod: 'PASSWORD',
      } as any)
      const unaVez = async (pin: string) => (await llamar(ruta, { ...ruta.cuerpo(pin), ...huellaDe(ANA) }, ip, sesionPropia)).status

      // La huella de Ana está quitada: su PIN correcto sólo recibe el rechazo, y eso NO gasta intento.
      huellas[ANA.id] = { venueId: VENUE, revision: REV, quitadaAt: new Date() }
      for (let i = 0; i < 120; i++) expect(await unaVez(ANA.pin)).toBe(422)

      // Mezclados: 60 PIN ajenos + 60 correctos rechazados + 40 ajenos = 100 gastados; el siguiente (sea cual sea) ya es 429.
      for (let i = 0; i < 60; i++) expect(await unaVez(BETO.pin)).toBe(422)
      for (let i = 0; i < 60; i++) expect(await unaVez(ANA.pin)).toBe(422)
      for (let i = 0; i < 40; i++) expect(await unaVez('9999')).toBe(422)
      expect(await unaVez(ANA.pin)).toBe(429)
      expect(await unaVez(BETO.pin)).toBe(429)
    },
    60_000,
  )
})
