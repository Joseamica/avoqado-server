/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: las rutas de la caja con su cadena REAL (sólo la base va simulada).
 *  · sin `DACTILAR_PLANTILLA_KEY`, todas contestan 422 HUELLA_NO_DISPONIBLE antes de todo;
 *  · empezar el alta: limitador propio → validación → PIN de la persona → `teams:update` → controlador. Así un PIN mal tecleado
 *    no gasta la autorización del gerente, y la autorización se gasta al empezar (un segundo empezar con el mismo token ⇒ 403).
 */
const mockConsume = jest.fn()
const mockEmpezar = jest.fn()
const mockGuardar = jest.fn()
const mockActivar = jest.fn()
const mockQuitar = jest.fn()

jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  isManagerPinOverrideEnabled: async () => true,
  consumePermissionOverride: (...a: unknown[]) => mockConsume(...a),
}))
jest.mock('@/services/mobile/dactilar/plantillaDactilar.service', () => ({
  ...jest.requireActual('@/services/mobile/dactilar/plantillaDactilar.service'),
  empezarAlta: (...a: unknown[]) => mockEmpezar(...a),
  guardarAlta: (...a: unknown[]) => mockGuardar(...a),
  activarCaja: (...a: unknown[]) => mockActivar(...a),
  quitarPlantillaDactilar: (...a: unknown[]) => mockQuitar(...a),
}))

const mockNombres = jest.fn()
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/venueRoleConfig.dashboard.service'),
  getRoleDisplayNamesForVenues: (...a: unknown[]) => mockNombres(...a),
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(),
}))

import crypto from 'crypto'
import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import mobileRouter from '@/routes/mobile.routes'
import { pinAltaDactilarRateLimiter, pinSwitchUserRateLimiter } from '@/middlewares/pin-login-rate-limit.middleware'
import { VERSION_VIGENTE_DEL_PERMISO, textoDelPermiso } from '@/services/mobile/dactilar/textosDelPermiso'
import { sellarLlave } from '@/services/mobile/dactilar/llaveDeAlta'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'cvenue000000000000000000a'
const ANA = 'csvana0000000000000000000'
const GERENTE = 'csvgerente000000000000000'
const CAJERA = 'csvcajera0000000000000000'
/** El secreto de la caja (`X-Dactilar-Caja`, revisión final #2); la base guarda sólo su sha256. */
const SECRETO = 'secreto-de-la-caja-1-aaaaaaaaaaaaaaaaaaaaaaa'
const hashDe = (secreto: string) => crypto.createHash('sha256').update(secreto, 'utf8').digest('hex')

type Metodo = 'post' | 'get' | 'delete'
const RUTAS: Array<[string, Metodo]> = [
  ['/venues/:venueId/dactilar/caja', 'post'],
  ['/venues/:venueId/dactilar/altas', 'post'],
  ['/venues/:venueId/dactilar/altas/guardar', 'post'],
  ['/venues/:venueId/dactilar', 'get'],
  ['/venues/:venueId/dactilar/personas', 'get'],
  ['/venues/:venueId/dactilar/permiso', 'get'],
  ['/venues/:venueId/dactilar/:staffVenueId', 'delete'],
]
const ALTAS = '/venues/:venueId/dactilar/altas'

const cadena = (ruta: string, metodo: Metodo) => {
  const capa = (mobileRouter as any).stack.find((l: any) => l.route?.path === ruta && l.route.methods[metodo])
  return capa.route.stack.map((rl: any) => rl.handle) as any[]
}
const limitadores = new Set<unknown>(pinAltaDactilarRateLimiter)

/** Corre la cadena después del JWT (el limitador se prueba aparte, en su propio archivo), controlador incluido. */
async function correr(
  ruta: string,
  metodo: Metodo,
  opciones: { body?: object; query?: object; params?: object; token?: string; secreto?: string | null } = {},
) {
  const secreto = opciones.secreto === undefined ? SECRETO : opciones.secreto
  const req: any = {
    method: metodo.toUpperCase(),
    originalUrl: `/api/v1/mobile${ruta.replace(':venueId', VENUE)}`,
    params: { venueId: VENUE, ...opciones.params },
    headers: {
      ...(opciones.token ? { 'x-permission-override': opciones.token } : {}),
      ...(secreto === null ? {} : { 'x-dactilar-caja': secreto }),
    },
    body: opciones.body ?? {},
    query: opciones.query ?? {},
    get: () => undefined,
    authContext: { userId: 'cstcajera00000000000000000', venueId: VENUE, role: StaffRole.CASHIER, sid: 'csesion00000000000000000a' },
  }
  const out: { status?: number; json?: any; error?: any } = {}
  const res: any = { locals: {}, status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
  for (const h of cadena(ruta, metodo)
    .slice(1)
    .filter(x => !limitadores.has(x))) {
    let avanzo = false
    await h(req, res, (err?: unknown) => {
      if (err) out.error = err
      else avanzo = true
    })
    if (!avanzo) break
  }
  return out
}

const tokens = new Set<string>()
const antes = process.env.DACTILAR_PLANTILLA_KEY

beforeEach(async () => {
  process.env.DACTILAR_PLANTILLA_KEY = 'e'.repeat(64)
  tokens.clear()
  mockConsume.mockImplementation(async ({ token }: { token: string }) => (tokens.delete(token) ? { authorizedById: GERENTE } : null))
  // La revisión sin gastar de `hayAutorizacionViva`: viva = todavía en el juego de tokens.
  prismaMock.permissionOverride.findFirst.mockImplementation(async ({ where }: any) =>
    where.token.in.some((t: string) => tokens.has(t)) ? { id: 'cpermisooverride000000000' } : null,
  )
  mockEmpezar.mockResolvedValue({ llave: 'LLAVE', revision: 'crev', venceAt: '2026-12-03T00:03:00.000Z', version: 0 })
  // Membresía y permiso: una cajera de la sucursal (sin teams:update).
  prismaMock.staff.findUnique.mockResolvedValue({ active: true })
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: StaffRole.CASHIER, active: true, permissionSetId: null, permissionSet: null })
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  // La caja activada de la sucursal y la persona a registrar.
  prismaMock.session.findUnique.mockResolvedValue({
    deviceId: 'uid-caja-1',
    revokedAt: null,
    staffId: 'cstcajera00000000000000000',
    venueId: VENUE,
    venuesConLlave: [],
  })
  prismaMock.terminal.findUnique.mockResolvedValue({
    id: 'cterminal000000000000000a',
    status: 'ACTIVE',
    dactilarActivadaAt: new Date(),
    dactilarSecretoHash: hashDe(SECRETO),
  })
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) => {
    if (where.role === StaffRole.SUPERADMIN) return null
    if (where.id === ANA)
      return { id: ANA, staffId: 'cstana0000000000000000000', pin: '1111', role: 'CASHIER', staff: { firstName: 'Ana', lastName: 'López' } }
    if (where.staffId === 'cstcajera00000000000000000') return { id: CAJERA }
    // El gerente que autoriza con su PIN: su rango es el que cuenta para quitar una huella (hz:4f44541a:D3).
    if (where.id === GERENTE) return { id: GERENTE, staffId: 'cstgerente000000000000000', role: StaffRole.MANAGER }
    return null
  })
  // El texto del permiso de la sucursal (lo que la caja mostró) y su sha256, el que la caja manda al empezar.
  prismaMock.venue.findUnique.mockResolvedValue({ name: 'La Tienda', address: null, city: null, state: null, zipCode: null })
  prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)
  shaDelAviso = (await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).sha256
})
afterAll(() => {
  process.env.DACTILAR_PLANTILLA_KEY = antes
})

let shaDelAviso: string
const cuerpoDelAlta = (pin = '1111') => ({
  staffVenueId: ANA,
  pinDeLaPersona: pin,
  consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
  consentimientoSha256: shaDelAviso,
})

it('🔴 sin DACTILAR_PLANTILLA_KEY todas las rutas dan HUELLA_NO_DISPONIBLE (422), antes de todo lo demás', async () => {
  delete process.env.DACTILAR_PLANTILLA_KEY
  for (const [ruta, metodo] of RUTAS) {
    const out = await correr(ruta, metodo, { body: cuerpoDelAlta(), token: 'tok' })
    expect({ ruta, statusCode: out.error?.statusCode, code: out.error?.code, message: out.error?.message }).toEqual({
      ruta,
      statusCode: 422,
      code: 'HUELLA_NO_DISPONIBLE',
      message: 'Por ahora no se pueden registrar huellas. Usa tu PIN.',
    })
  }
  expect(mockConsume).not.toHaveBeenCalled()
  expect(prismaMock.session.findUnique).not.toHaveBeenCalled()
  // Una llave que no es hex de 64 tampoco cuenta como llave.
  process.env.DACTILAR_PLANTILLA_KEY = 'x'.repeat(64)
  expect((await correr('/venues/:venueId/dactilar', 'get')).error?.code).toBe('HUELLA_NO_DISPONIBLE')
})

it('cada ruta pide lo suyo: teams:update al activar, empezar y quitar; guardar no (el permiso se gastó y se revisa dentro)', () => {
  const permisos = (ruta: string, metodo: Metodo) =>
    cadena(ruta, metodo)
      .filter(x => typeof x.requiredPermission === 'string')
      .map(x => x.requiredPermission)
  expect(RUTAS.map(([r, m]) => [r, permisos(r, m)])).toEqual([
    ['/venues/:venueId/dactilar/caja', ['teams:update']],
    ['/venues/:venueId/dactilar/altas', ['teams:update']],
    ['/venues/:venueId/dactilar/altas/guardar', []],
    ['/venues/:venueId/dactilar', []],
    ['/venues/:venueId/dactilar/personas', []],
    ['/venues/:venueId/dactilar/permiso', []],
    ['/venues/:venueId/dactilar/:staffVenueId', ['teams:update']],
  ])
})

it('🔴 empezar: el limitador propio (nunca el de «Cambiar usuario») va antes de la validación, el PIN de la persona y el permiso', () => {
  const h = cadena(ALTAS, 'post')
  const i = (f: unknown) => h.indexOf(f)
  expect(i(pinAltaDactilarRateLimiter[0])).toBeGreaterThan(0)
  for (const l of pinSwitchUserRateLimiter) expect(h).not.toContain(l)
  const permiso = h.findIndex(x => x.requiredPermission === 'teams:update')
  expect(i(pinAltaDactilarRateLimiter[pinAltaDactilarRateLimiter.length - 1])).toBeLessThan(permiso)
  expect(h[permiso - 1].name).toBe('revisarPersonaDelAlta')
  expect(h.length - 1).toBe(permiso + 1) // el controlador
})

it('🔴 PIN de la persona equivocado da HUELLA_PIN_DE_LA_PERSONA y NO gasta la autorización del gerente', async () => {
  tokens.add('tok')
  const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta('9999'), token: 'tok' })
  expect(out.error).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_DE_LA_PERSONA', message: 'Ese no es el PIN de Ana.' })
  expect(mockConsume).not.toHaveBeenCalled()
  expect(tokens.has('tok')).toBe(true)
  expect(mockEmpezar).not.toHaveBeenCalled()
})

it('🔴 sesión sin teams:update y sin autorización viva: el 403 de siempre y el PIN de la persona NO se compara', async () => {
  for (const encabezado of [undefined, 'inventado']) {
    const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta('9999'), token: encabezado })
    expect(out.status).toBe(403)
    expect(out.json).toMatchObject({ error: 'Forbidden', required: 'teams:update' })
    expect(out.error).toBeUndefined()
  }
  // Nadie buscó a la persona ni su PIN (ni la caja): no hay respuesta distinta para un PIN correcto o uno equivocado.
  expect(prismaMock.staffVenue.findFirst.mock.calls.filter(([a]: any) => a.where.id === ANA)).toHaveLength(0)
  expect(prismaMock.session.findUnique).not.toHaveBeenCalled()
  expect(mockEmpezar).not.toHaveBeenCalled()
})

it('una sesión que sí puede registrar (gerente) compara el PIN sin traer autorización', async () => {
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: StaffRole.MANAGER, active: true, permissionSetId: null, permissionSet: null })
  const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta('9999') })
  expect(out.error).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_DE_LA_PERSONA' })
})

it('🔴 la autorización de gerente se gasta al empezar: un segundo empezar con el mismo token ⇒ 403', async () => {
  tokens.add('tok')
  const primero = await correr(ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok' })
  expect(primero.status).toBe(201)
  expect(primero.json).toEqual({ llave: 'LLAVE', revision: 'crev', venceAt: '2026-12-03T00:03:00.000Z', version: 0 })
  expect(mockEmpezar).toHaveBeenCalledWith(
    expect.objectContaining({
      venueId: VENUE,
      secreto: SECRETO,
      staffVenueId: ANA,
      autorizoStaffVenueId: GERENTE,
      consentimientoSha256: shaDelAviso,
      // El texto que `revisarPersonaDelAlta` comparó contra ese sha256 (revisión final #3): la constancia lo guarda.
      consentimientoTexto: (await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).texto,
    }),
  )
  // El PIN de la persona ya se revisó antes de gastar la autorización: el servicio no lo recibe para compararlo otra vez.
  expect(mockEmpezar.mock.calls[0][0]).not.toHaveProperty('pinDeLaPersona')

  const segundo = await correr(ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok' })
  expect(segundo.status).toBe(403)
  expect(segundo.json).toMatchObject({ required: 'teams:update' })
  expect(mockEmpezar).toHaveBeenCalledTimes(1)
})

describe('🔴 Codex windows-arreglos r1 #1: el gerente registra SU huella con la autorización de OTRO gerente', () => {
  const SESION = 'cstcajera00000000000000000'
  beforeEach(() => {
    // La sesión es de un gerente (tiene teams:update) y la persona del alta es él mismo.
    prismaMock.staffVenue.findUnique.mockResolvedValue({
      role: StaffRole.MANAGER,
      active: true,
      permissionSetId: null,
      permissionSet: null,
    })
    const porDefecto = prismaMock.staffVenue.findFirst.getMockImplementation()!
    prismaMock.staffVenue.findFirst.mockImplementation((async (a: any) =>
      a.where.id === CAJERA
        ? { id: CAJERA, staffId: SESION, pin: '2222', role: 'MANAGER', staff: { firstName: 'Beto', lastName: 'Ruiz' } }
        : porDefecto(a)) as any)
  })
  const altaPropia = (pin = '2222') => ({ ...cuerpoDelAlta(pin), staffVenueId: CAJERA })

  it('con la autorización viva de otro gerente: se GASTA aunque la sesión tenga el permiso, y el alta va a su nombre', async () => {
    tokens.add('tok-b')
    const out = await correr(ALTAS, 'post', { body: altaPropia(), token: 'tok-b' })
    expect(out.status).toBe(201)
    expect(mockConsume).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'tok-b', venueId: VENUE, permission: 'teams:update', requestedById: CAJERA }),
    )
    expect(tokens.has('tok-b')).toBe(false) // de un solo uso
    expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: CAJERA, autorizoStaffVenueId: GERENTE }))
    const usado = (logAction as jest.Mock).mock.calls.find(([e]) => e.action === 'PERMISSION_OVERRIDE_USED')?.[0]
    expect(usado).toMatchObject({
      staffId: SESION,
      venueId: VENUE,
      entityId: 'teams:update',
      data: expect.objectContaining({ authorizedByStaffVenueId: GERENTE }),
    })
  })

  it('sin autorización, o con una gastada o inventada: el alta queda a nombre de la sesión (⇒ HUELLA_TU_MISMO en el servicio)', async () => {
    for (const token of [undefined, 'inventado']) {
      mockEmpezar.mockClear()
      const out = await correr(ALTAS, 'post', { body: altaPropia(), token })
      expect(out.status).toBe(201)
      expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: CAJERA, autorizoStaffVenueId: CAJERA }))
    }
  })

  it('🔴 Codex windows-arreglos r2 #6: sólo se gasta una autorización que pidió ESTA persona (la pedida en otra sesión no sirve)', async () => {
    // tok-b lo pidió la sesión de OTRA persona (requestedById ≠ el StaffVenue de la sesión): la base no lo encuentra.
    const pedidoPor = new Map([['tok-ajeno', ANA]])
    tokens.add('tok-ajeno')
    mockConsume.mockImplementation(async ({ token, requestedById }: { token: string; requestedById?: string }) =>
      requestedById === pedidoPor.get(token) && tokens.delete(token) ? { authorizedById: GERENTE } : null,
    )
    const out = await correr(ALTAS, 'post', { body: altaPropia(), token: 'tok-ajeno' })
    expect(out.status).toBe(201)
    expect(mockConsume).toHaveBeenCalledWith(expect.objectContaining({ token: 'tok-ajeno', requestedById: CAJERA }))
    expect(tokens.has('tok-ajeno')).toBe(true) // no se gastó
    expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: CAJERA, autorizoStaffVenueId: CAJERA }))
  })

  it('una autorización que dio la MISMA persona se gasta, pero el alta va a su nombre (⇒ HUELLA_TU_MISMO en el servicio)', async () => {
    tokens.add('tok-propio')
    mockConsume.mockImplementation(async ({ token }: { token: string }) => (tokens.delete(token) ? { authorizedById: CAJERA } : null))
    await correr(ALTAS, 'post', { body: altaPropia(), token: 'tok-propio' })
    expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: CAJERA, autorizoStaffVenueId: CAJERA }))
  })

  it('PIN de la persona equivocado: la autorización del otro gerente NO se gasta', async () => {
    tokens.add('tok-b')
    const out = await correr(ALTAS, 'post', { body: altaPropia('9999'), token: 'tok-b' })
    expect(out.error).toMatchObject({ statusCode: 422, code: 'HUELLA_PIN_DE_LA_PERSONA' })
    expect(mockConsume).not.toHaveBeenCalled()
    expect(tokens.has('tok-b')).toBe(true)
  })

  it('registrar a OTRA persona con el permiso de la sesión no gasta una autorización que venga de más (igual que hoy)', async () => {
    tokens.add('tok-b')
    const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok-b' })
    expect(out.status).toBe(201)
    expect(mockConsume).not.toHaveBeenCalled()
    expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: ANA, autorizoStaffVenueId: CAJERA }))
  })
})

describe('🔴 Codex windows-arreglos r3 #1: la CAJERA sin teams:update registra SU huella', () => {
  const SESION = 'cstcajera00000000000000000'
  const pedidoPor = new Map<string, string>()
  beforeEach(() => {
    // La sesión es la cajera de siempre (sin teams:update) y la persona del alta es ella misma.
    const porDefecto = prismaMock.staffVenue.findFirst.getMockImplementation()!
    prismaMock.staffVenue.findFirst.mockImplementation((async (a: any) =>
      a.where.id === CAJERA
        ? { id: CAJERA, staffId: SESION, pin: '2222', role: 'CASHIER', staff: { firstName: 'Beto', lastName: 'Ruiz' } }
        : porDefecto(a)) as any)
    pedidoPor.clear()
    // La base sólo encuentra el token si lo pidió quien dice `requestedById` (sin `requestedById`, cualquiera).
    mockConsume.mockImplementation(async ({ token, requestedById }: { token: string; requestedById?: string }) =>
      (requestedById === undefined || requestedById === pedidoPor.get(token)) && tokens.delete(token) ? { authorizedById: GERENTE } : null,
    )
  })
  const altaPropia = () => ({ ...cuerpoDelAlta('2222'), staffVenueId: CAJERA })

  it('con una autorización viva que pidió OTRA persona: no se gasta y sale el 403 de siempre', async () => {
    tokens.add('tok-ajeno')
    pedidoPor.set('tok-ajeno', ANA)
    const out = await correr(ALTAS, 'post', { body: altaPropia(), token: 'tok-ajeno' })
    expect(out.status).toBe(403)
    expect(out.json).toMatchObject({ error: 'Forbidden', required: 'teams:update' })
    expect(mockConsume).toHaveBeenCalledWith(expect.objectContaining({ token: 'tok-ajeno', requestedById: CAJERA }))
    expect(tokens.has('tok-ajeno')).toBe(true)
    expect(mockEmpezar).not.toHaveBeenCalled()
  })

  it('con la autorización que pidió ELLA: se gasta y el alta va a nombre del gerente que autorizó', async () => {
    tokens.add('tok-suyo')
    pedidoPor.set('tok-suyo', CAJERA)
    const out = await correr(ALTAS, 'post', { body: altaPropia(), token: 'tok-suyo' })
    expect(out.status).toBe(201)
    expect(tokens.has('tok-suyo')).toBe(false)
    expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ staffVenueId: CAJERA, autorizoStaffVenueId: GERENTE }))
  })

  it('registrar a OTRA persona sin permiso sigue gastando la autorización como hoy (sin mirar quién la pidió)', async () => {
    tokens.add('tok')
    pedidoPor.set('tok', ANA)
    const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok' })
    expect(out.status).toBe(201)
    expect(mockConsume.mock.calls[0][0].requestedById).toBeUndefined()
  })
})

it('🔴 el aviso cambió entre leerlo y empezar ⇒ 422 HUELLA_PERMISO_CAMBIO y la autorización del gerente NO se gasta', async () => {
  tokens.add('tok')
  // La caja leyó el texto (sha256 en el cuerpo); el DUEÑO publica el aviso de privacidad antes de que la persona teclee su PIN.
  prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue({ id: 'caviso' })
  const out = await correr(ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok' })
  expect(out.error).toMatchObject({ statusCode: 422, code: 'HUELLA_PERMISO_CAMBIO', message: 'El aviso cambió. Léelo otra vez.' })
  expect(mockConsume).not.toHaveBeenCalled()
  expect(tokens.has('tok')).toBe(true)
  expect(mockEmpezar).not.toHaveBeenCalled()

  // La caja vuelve a mostrar el texto nuevo y manda su sha256: ahora sí empieza (y ahí se gasta la autorización).
  const nuevo = (await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).sha256
  const otra = await correr(ALTAS, 'post', { body: { ...cuerpoDelAlta(), consentimientoSha256: nuevo }, token: 'tok' })
  expect(otra.status).toBe(201)
  expect(mockEmpezar).toHaveBeenCalledWith(expect.objectContaining({ consentimientoSha256: nuevo }))
})

it('sin el sha256 del aviso, o con otra forma ⇒ 400 (antes de mirar la caja o el PIN)', async () => {
  for (const consentimientoSha256 of [undefined, 'abc', 'G'.repeat(64), 'A'.repeat(64)]) {
    const out = await correr(ALTAS, 'post', { body: { ...cuerpoDelAlta(), consentimientoSha256 } })
    expect({ consentimientoSha256, statusCode: out.error?.statusCode }).toEqual({ consentimientoSha256, statusCode: 400 })
  }
  expect(prismaMock.session.findUnique).not.toHaveBeenCalled()
})

it('versión del permiso desconocida ⇒ 400 (antes de mirar el PIN)', async () => {
  const out = await correr(ALTAS, 'post', { body: { ...cuerpoDelAlta(), consentimientoVersion: '2020-01-01' } })
  expect(out.error).toMatchObject({ statusCode: 400 })
  expect(prismaMock.session.findUnique).not.toHaveBeenCalled()
})

it('guardar contesta 201 la primera vez y 200 si ya estaba guardada con esa llave; la respuesta no trae plantillas', async () => {
  const cuerpo = { llave: 'LLAVE', formato: 'sourceafis-3.18.1-cbor', plantillas: ['oQEC'], versionComparada: 0 }
  const guardada = { staffVenueId: ANA, staffId: 'cstana0000000000000000000', revision: 'crev', cambio: 1, version: 1 }
  mockGuardar.mockResolvedValueOnce({ ...guardada, yaEstaba: false }).mockResolvedValueOnce({ ...guardada, yaEstaba: true })
  const primera = await correr('/venues/:venueId/dactilar/altas/guardar', 'post', { body: cuerpo })
  const segunda = await correr('/venues/:venueId/dactilar/altas/guardar', 'post', { body: cuerpo })
  expect([primera.status, segunda.status]).toEqual([201, 200])
  expect(JSON.stringify(primera.json)).not.toContain('oQEC')
  expect(mockGuardar).toHaveBeenCalledWith({ venueId: VENUE, sesionId: 'csesion00000000000000000a', secreto: SECRETO, ...cuerpo })
})

it('🔴 guardar acepta la llave con el texto completo del aviso (más de 2,000 caracteres, hasta 8,000; Codex código r3 #3)', async () => {
  mockGuardar.mockResolvedValue({ yaEstaba: false })
  const llave = 'x'.repeat(8000)
  const out = await correr('/venues/:venueId/dactilar/altas/guardar', 'post', {
    body: { llave, formato: 'sourceafis-3.18.1-cbor', plantillas: ['oQEC'], versionComparada: 0 },
  })
  expect(out.error).toBeUndefined()
  expect(mockGuardar).toHaveBeenCalledWith(expect.objectContaining({ llave }))
})

it('guardar rechaza lo que no tiene forma: más de 8 tomas, algo que no es Base64 o una llave enorme', async () => {
  const bien = { llave: 'LLAVE', formato: 'sourceafis-3.18.1-cbor', plantillas: ['oQEC'], versionComparada: 0 }
  for (const malo of [
    { ...bien, plantillas: Array(9).fill('oQEC') },
    { ...bien, plantillas: [] },
    { ...bien, plantillas: ['no es base64!'] },
    { ...bien, llave: 'x'.repeat(8001) },
    { ...bien, versionComparada: -1 },
  ]) {
    expect((await correr('/venues/:venueId/dactilar/altas/guardar', 'post', { body: malo })).error?.statusCode).toBe(400)
  }
  expect(mockGuardar).not.toHaveBeenCalled()
})

it('quitar desde la caja: sin revisión ⇒ 400; con ella, quita a nombre de quien autorizó y dice qué pasó', async () => {
  expect((await correr('/venues/:venueId/dactilar/:staffVenueId', 'delete', { params: { staffVenueId: ANA } })).error?.statusCode).toBe(400)

  tokens.add('tok')
  mockQuitar.mockResolvedValue({ quitada: false, motivo: 'cambio' })
  const out = await correr('/venues/:venueId/dactilar/:staffVenueId', 'delete', {
    params: { staffVenueId: ANA },
    query: { revision: 'crevision0000000000000000' },
    token: 'tok',
  })
  expect(out.status).toBe(200)
  expect(out.json).toEqual({ quitada: false, motivo: 'cambio' })
  // La caja (sesión y secreto) viaja al servicio, que la revisa DENTRO de la transacción de quitar (Codex código r3 #5); y la
  // bitácora nombra a quien tiene la sesión (menor de la revisión, #6).
  expect(mockQuitar).toHaveBeenCalledWith({
    venueId: VENUE,
    staffVenueId: ANA,
    revision: 'crevision0000000000000000',
    quitadaPorStaffVenueId: GERENTE,
    actorStaffId: 'cstcajera00000000000000000',
    caja: { sesionId: 'csesion00000000000000000a', secreto: SECRETO },
    rolDeQuienQuita: StaffRole.MANAGER, // el del gerente que autorizó, no el de la cajera de la sesión
    por: 'pos',
  })
})

it('🔴 quitar desde la caja: si el gerente que autorizó ya está dado de baja, cuenta el rango de la sesión (Codex r2 #2, D3)', async () => {
  tokens.add('tok')
  mockQuitar.mockResolvedValue({ quitada: true })
  const porDefecto = prismaMock.staffVenue.findFirst.getMockImplementation()!
  // Su ficha sólo aparece si no se pide que esté activa: lo dieron de baja mientras la petición iba en camino.
  prismaMock.staffVenue.findFirst.mockImplementation((async (a: any) =>
    a.where.id === GERENTE && a.where.active === true ? null : porDefecto(a)) as any)
  await correr('/venues/:venueId/dactilar/:staffVenueId', 'delete', {
    params: { staffVenueId: ANA },
    query: { revision: 'crevision0000000000000000' },
    token: 'tok',
  })
  expect(mockQuitar).toHaveBeenCalledWith(expect.objectContaining({ rolDeQuienQuita: StaffRole.CASHIER }))
})

it('activar la caja: con la autorización del gerente, a su nombre; la respuesta trae el secreto de la caja (una vez)', async () => {
  tokens.add('tok')
  mockActivar.mockResolvedValue({ activadaAt: '2026-12-03T00:00:00.000Z', secreto: 'S'.repeat(43) })
  // Activar no pide el secreto: todavía no lo tiene (o lo perdió y por eso reactiva).
  const out = await correr('/venues/:venueId/dactilar/caja', 'post', { token: 'tok', secreto: null })
  expect(out.status).toBe(200)
  expect(out.json).toEqual({ activadaAt: '2026-12-03T00:00:00.000Z', secreto: 'S'.repeat(43) })
  expect(mockActivar).toHaveBeenCalledWith({ venueId: VENUE, sesionId: 'csesion00000000000000000a', autorizoStaffVenueId: GERENTE })
})

it('personas: `rolNombre` es el puesto como lo llama el negocio; si no se pudo leer, la lista sale igual (hz:2d212ea6:D3)', async () => {
  prismaMock.staffVenue.findMany.mockResolvedValue([
    { id: ANA, role: 'CASHIER', staff: { firstName: 'Ana', lastName: 'López' }, plantillaDactilar: null },
  ])
  prismaMock.staffVenue.count.mockResolvedValue(1)

  mockNombres.mockResolvedValueOnce(new Map([[`${VENUE}:CASHIER`, 'Recepcionista']]))
  const conNombre = await correr('/venues/:venueId/dactilar/personas', 'get')
  expect(conNombre.json).toMatchObject({ total: 1, personas: [{ staffVenueId: ANA, rol: 'CASHIER', rolNombre: 'Recepcionista' }] })

  mockNombres.mockRejectedValueOnce(new Error('base ocupada'))
  const sinNombre = await correr('/venues/:venueId/dactilar/personas', 'get')
  expect(sinNombre.status).toBe(200)
  expect(sinNombre.json.personas).toEqual([{ staffVenueId: ANA, nombre: 'Ana López', rol: 'CASHIER', tieneHuella: false, revision: null }])
})

it('la lista de huellas: `?version=` llega como número', async () => {
  prismaMock.dactilarDeLaSucursal.findUnique.mockResolvedValue({ version: 3 })
  const out = await correr('/venues/:venueId/dactilar', 'get', { query: { version: '3' } })
  expect(out.status).toBe(200)
  expect(out.json).toEqual({ version: 3, sinCambios: true })
})

it('el permiso: versión, texto y su sha256 (el que la caja manda al empezar), sin el PIN de nadie', async () => {
  const out = await correr('/venues/:venueId/dactilar/permiso', 'get', { query: { staffVenueId: ANA } })
  expect(out.status).toBe(200)
  expect(out.json.version).toBe(VERSION_VIGENTE_DEL_PERMISO)
  expect(out.json.texto).toContain('La Tienda')
  expect(out.json.sha256).toBe(shaDelAviso)
  expect(JSON.stringify(out.json)).not.toContain('1111')
})

it('empezar rechaza un PIN que no tiene la forma de la casa (4 a 10 dígitos)', async () => {
  expect((await correr(ALTAS, 'post', { body: cuerpoDelAlta('123') })).error?.statusCode).toBe(400)
})

it('🔴 sin el encabezado X-Dactilar-Caja, o con otro secreto ⇒ HUELLA_APARATO en lista, personas, permiso y empezar (sin gastar la autorización)', async () => {
  for (const secreto of [null, 'otro-secreto']) {
    tokens.add('tok')
    const pedidos: Array<[string, Metodo, object]> = [
      ['/venues/:venueId/dactilar', 'get', {}],
      ['/venues/:venueId/dactilar/personas', 'get', {}],
      ['/venues/:venueId/dactilar/permiso', 'get', { query: { staffVenueId: ANA } }],
      [ALTAS, 'post', { body: cuerpoDelAlta(), token: 'tok' }],
    ]
    for (const [ruta, metodo, opciones] of pedidos) {
      const out = await correr(ruta, metodo, { ...opciones, secreto })
      expect({ ruta, secreto, code: out.error?.code }).toEqual({ ruta, secreto, code: 'HUELLA_APARATO' })
    }
    expect(tokens.has('tok')).toBe(true)
  }
  expect(mockConsume).not.toHaveBeenCalled()
  expect(mockEmpezar).not.toHaveBeenCalled()
})

it('🔴 una sesión de OTRA sucursal ⇒ 422 HUELLA_SESION en las siete rutas, nunca HUELLA_APARATO (Codex windows r2 #3), y empezar no gasta la autorización', async () => {
  // La DUEÑA se cambió a esta sucursal sin internet; volvió la red antes de renovar su sesión, que sigue siendo de la otra.
  // La caja SÍ está activada aquí: con HUELLA_APARATO, WINDOWS borraba su secreto válido. Los servicios van de verdad.
  const real = jest.requireActual('@/services/mobile/dactilar/plantillaDactilar.service')
  mockActivar.mockImplementation(real.activarCaja)
  mockEmpezar.mockImplementation(real.empezarAlta)
  mockGuardar.mockImplementation(real.guardarAlta)
  mockQuitar.mockImplementation(real.quitarPlantillaDactilar)
  prismaMock.session.findUnique.mockResolvedValue({
    deviceId: 'uid-caja-1',
    revokedAt: null,
    staffId: 'cstcajera00000000000000000',
    venueId: 'cvenue000000000000000000b',
    venuesConLlave: [],
  })
  const { texto } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
  const llave = sellarLlave({
    tipo: 'alta-dactilar',
    venueId: VENUE,
    terminalId: 'cterminal000000000000000a',
    cajaActivadaAt: Date.now(),
    staffVenueId: ANA,
    revision: 'crevision0000000000000000',
    cambioAlEmpezar: 0,
    autorizoStaffVenueId: GERENTE,
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    consentimientoSha256: shaDelAviso,
    consentimientoTexto: texto,
    venceAt: Date.now() + 60_000,
  })
  const opciones: Record<string, object> = {
    '/venues/:venueId/dactilar/altas': { body: cuerpoDelAlta(), token: 'alta' },
    '/venues/:venueId/dactilar/altas/guardar': {
      body: { llave, formato: 'sourceafis-3.18.1-cbor', plantillas: ['oQEC'], versionComparada: 0 },
    },
    '/venues/:venueId/dactilar/permiso': { query: { staffVenueId: ANA } },
    '/venues/:venueId/dactilar/:staffVenueId': {
      params: { staffVenueId: ANA },
      query: { revision: 'crevision0000000000000000' },
      token: 'quitar',
    },
    '/venues/:venueId/dactilar/caja': { token: 'activar', secreto: null },
  }
  for (const t of ['alta', 'quitar', 'activar']) tokens.add(t)
  for (const [ruta, metodo] of RUTAS) {
    const out = await correr(ruta, metodo, opciones[ruta] ?? {})
    expect({ ruta, statusCode: out.error?.statusCode, code: out.error?.code, message: out.error?.message }).toEqual({
      ruta,
      statusCode: 422,
      code: 'HUELLA_SESION',
      message: 'Tu sesión todavía es de otra sucursal. Intenta en un momento.',
    })
  }
  // Empezar revisa la caja ANTES de gastar la autorización del gerente: sigue viva para cuando la sesión se renueve.
  expect(tokens.has('alta')).toBe(true)
  expect(prismaMock.terminal.update).not.toHaveBeenCalled()
})

it('quitar y guardar desde la caja llevan el secreto al servicio (que lo revisa dentro de su transacción); sin él, quitar lleva null', async () => {
  tokens.add('tok')
  mockQuitar.mockResolvedValue({ quitada: true })
  await correr('/venues/:venueId/dactilar/:staffVenueId', 'delete', {
    params: { staffVenueId: ANA },
    query: { revision: 'crevision0000000000000000' },
    token: 'tok',
    secreto: null,
  })
  expect(mockQuitar).toHaveBeenCalledWith(expect.objectContaining({ caja: { sesionId: 'csesion00000000000000000a', secreto: null } }))

  mockGuardar.mockResolvedValue({ yaEstaba: false })
  const cuerpo = { llave: 'LLAVE', formato: 'sourceafis-3.18.1-cbor', plantillas: ['oQEC'], versionComparada: 0 }
  await correr('/venues/:venueId/dactilar/altas/guardar', 'post', { body: cuerpo, secreto: 'otro-secreto' })
  expect(mockGuardar).toHaveBeenCalledWith(expect.objectContaining({ secreto: 'otro-secreto' }))
})
