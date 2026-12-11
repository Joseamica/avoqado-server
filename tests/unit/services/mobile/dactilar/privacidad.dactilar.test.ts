/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 6 · PRIVACIDAD. La plantilla del dedo es un dato biométrico y el PIN abre la cuenta
 * de una persona: ninguno de los dos puede salir del SERVIDOR salvo la plantilla en el reparto a las cajas (`huellasParaLaCaja`).
 *
 * Se corre el alta, el guardado (nuevo y «ya estaba»), el reparto, las personas, el permiso, quitar (caja y panel), una docena de
 * rechazos, la ficha del equipo y el MCP con una plantilla de muestra (`PLANTILLA-DE-MUESTRA…`) y PINs de muestra, y se busca,
 * en TODO lo que sale (respuestas HTTP ya formateadas por el manejador de errores real, el logger en todos sus niveles, la consola
 * y lo que va a `logAction`/ActivityLog), la plantilla en Base64, en bytes, en hex, su JSON, su texto cifrado y los PINs. El secreto
 * de la caja (`X-Dactilar-Caja`, revisión final #2) sólo sale UNA vez, en la respuesta de activar: nunca al log ni a la bitácora.
 *
 * La base es la copia en memoria de siempre (mismo estilo que `plantillaDactilar.service.test.ts`); lo demás es REAL: servicio,
 * validación, controladores, manejador global de errores y tools del MCP. Las rutas se recorren por sus piezas (validación →
 * revisión de la persona → controlador), igual que `tests/unit/routes/mobile.dactilar.routes.test.ts`.
 */
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  staffHasPermissionInVenue: jest.fn(),
}))

import crypto from 'crypto'
import { inspect } from 'util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { prismaMock } from '@tests/__helpers__/setup'
import { globalErrorHandler } from '@/app'
import logger from '@/config/logger'
import * as ctl from '@/controllers/mobile/dactilar.mobile.controller'
import { quitarDactilar as quitarDelPanel } from '@/controllers/dashboard/team.dashboard.controller'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerFingerprintTools } from '@/mcp/tools/huellasDactilares'
import { staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { validateRequest } from '@/middlewares/validation'
import { empezarAltaSchema, guardarAltaSchema, quitarSchema } from '@/schemas/mobile/dactilar.mobile.schema'
import { getTeamMember } from '@/services/dashboard/team.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { createTokenCipher } from '@/lib/token-encryption'
import { VERSION_VIGENTE_DEL_PERMISO, textoDelPermiso } from '@/services/mobile/dactilar/textosDelPermiso'
import {
  FORMATO_DACTILAR,
  TOPE_POR_SUCURSAL,
  activarCaja,
  empezarAlta,
  guardarAlta,
  huellasParaLaCaja,
  permisoParaLaCaja,
  personasParaRegistrar,
} from '@/services/mobile/dactilar/plantillaDactilar.service'

const VENUE = 'cvenue000000000000000000a'
const CAJA = 'cterminal000000000000000a'
const SESION = 'csesion00000000000000000a'
const STAFF_GERENTE = 'cstgerente000000000000000'
const GERENTE = 'csvgerente000000000000000'
const PERSONA = 'csvpersona0000000000000000'
const PERSONA_SIN_HUELLA = 'csvotra000000000000000000'

// ─── Lo que NUNCA puede salir ────────────────────────────────────────────────────────────────────────────────────────────────
const MARCA = 'PLANTILLA-DE-MUESTRA'
/** Una toma «como mapa CBOR» (primer byte 0xA1) cuyo cuerpo trae la marca, para poder buscarla en cualquier forma. */
const toma = (n: number) => Buffer.concat([Buffer.from([0xa1]), Buffer.from(`${MARCA}-TOMA-${n}-con-bytes-de-relleno`)])
const TOMAS_BYTES = [toma(1), toma(2)]
const TOMAS = TOMAS_BYTES.map(b => b.toString('base64'))
const PIN = '482913' // el PIN de la persona
const PIN_GERENTE = '730516'
const PIN_EQUIVOCADO = '551177' // lo que teclea alguien que se equivoca
const PIN_MAL_ESCRITO = '48 2913' // no pasa la validación de forma
const cifrador = createTokenCipher('DACTILAR_PLANTILLA_KEY')
/** El secreto de la caja que manda en `X-Dactilar-Caja`: la base guarda sólo su sha256 y nunca sale a un log. */
const SECRETO = 'secreto-de-la-caja-1-aaaaaaaaaaaaaaaaaaaaaaa'
const hashDe = (secreto: string) => crypto.createHash('sha256').update(secreto, 'utf8').digest('hex')

let cifradosVistos: Buffer[]
/** Los secretos que entregó activar durante la prueba: tampoco pueden salir a un log. */
let secretosVistos: string[]
const prohibidas = (): string[] => {
  const cifrados = [...cifradosVistos, ...db.plantillas.map(p => p.plantillasCifradas).filter(Boolean)].flatMap(c => {
    const b = Buffer.from(c)
    return [b.toString('base64'), b.toString('hex')]
  })
  return [
    ...TOMAS,
    ...TOMAS.map(t => t.slice(0, 24)), // un pedazo del principio, por si algo la corta
    MARCA, // los bytes ya descifrados, como texto
    ...TOMAS_BYTES.map(b => b.toString('hex')),
    JSON.stringify(TOMAS), // lo que se cifra
    PIN,
    PIN_GERENTE,
    PIN_EQUIVOCADO,
    PIN_MAL_ESCRITO,
    SECRETO,
    ...secretosVistos,
    ...cifrados,
  ]
}

/** Todo valor como texto: errores con su mensaje y datos, y los Buffers en texto, Base64 y hex. */
function aTexto(valor: unknown): string {
  const reemplazo = (_k: string, v: any) => {
    if (v instanceof Error) return { ...v, name: v.name, message: v.message, stack: v.stack }
    if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) {
      const b = Buffer.from(v.data)
      return `${b.toString('latin1')}|${b.toString('base64')}|${b.toString('hex')}`
    }
    return typeof v === 'bigint' ? String(v) : v
  }
  try {
    return JSON.stringify(valor, reemplazo) ?? ''
  } catch {
    return inspect(valor, { depth: 10, maxStringLength: null, maxArrayLength: null })
  }
}

/** `donde` va en el mensaje del fallo: si algo se cuela, se ve por dónde. */
function sinSecretos(donde: string, valor: unknown) {
  const texto = aTexto(valor)
  const hallados = prohibidas().filter(s => texto.includes(s))
  expect({ donde, hallados }).toEqual({ donde, hallados: [] })
}

// ─── Espías: logger (todos los niveles), consola y bitácora ───────────────────────────────────────────────────────────────────
const NIVELES = ['info', 'error', 'warn', 'debug', 'log'] as const
const lineasDelLog = () => NIVELES.flatMap(n => (logger as any)[n].mock.calls as unknown[][])
let consola: jest.SpyInstance[]
const bitacora = () => (logAction as jest.Mock).mock.calls as [Record<string, any>][]
const registradas = () => bitacora().filter(([a]) => a.action === 'DACTILAR_REGISTRADA')

// ─── La base en memoria ──────────────────────────────────────────────────────────────────────────────────────────────────────
type Fila = Record<string, any>
let db: { sesiones: Record<string, Fila>; terminales: Fila[]; fichas: Fila[]; plantillas: Fila[]; sucursales: Record<string, number> }
let alTomarCandado: ((sql: string) => void) | null

function ficha(id: string, staffId: string, nombre: string, extra: Fila = {}): Fila {
  return {
    id,
    staffId,
    venueId: VENUE,
    pin: null,
    role: 'CASHIER',
    active: true,
    staff: { active: true, firstName: nombre, lastName: 'Prueba' },
    ...extra,
  }
}

function sembrar() {
  db = {
    sesiones: {
      [SESION]: { id: SESION, venueId: VENUE, venuesConLlave: [], deviceId: 'uid-caja-1', revokedAt: null, staffId: STAFF_GERENTE },
    },
    terminales: [
      {
        id: CAJA,
        venueId: VENUE,
        deviceUid: 'uid-caja-1',
        status: 'ACTIVE',
        dactilarActivadaAt: new Date(),
        dactilarActivadaPorStaffVenueId: GERENTE,
        dactilarSecretoHash: hashDe(SECRETO),
      },
    ],
    fichas: [
      ficha(GERENTE, STAFF_GERENTE, 'Gerente', { role: 'MANAGER', pin: PIN_GERENTE }),
      ficha(PERSONA, 'cstpersona00000000000000000', 'Persona', { pin: PIN }),
      ficha(PERSONA_SIN_HUELLA, 'cstotra0000000000000000000', 'Otra', { pin: '2468' }),
    ],
    plantillas: [],
    sucursales: {},
  }
}

function coincide(fila: Fila | undefined, where: Fila = {}): boolean {
  if (!fila) return false
  return Object.entries(where).every(([k, v]) => {
    if (k === 'staff') return coincide(fila.staff, v)
    if (k === 'staffVenue')
      return coincide(
        db.fichas.find(f => f.id === fila.staffVenueId),
        v,
      )
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return (v as { in: unknown[] }).in.includes(fila[k])
      if ('not' in v) return fila[k] !== (v as { not: unknown }).not
    }
    return fila[k] === v
  })
}

function aplicar(fila: Fila, data: Fila) {
  for (const [k, v] of Object.entries(data)) fila[k] = v && typeof v === 'object' && 'increment' in v ? fila[k] + (v as any).increment : v
  return fila
}

/** La base devuelve de MÁS a propósito (la plantilla cifrada, el PIN…): lo que escoge cada consulta es lo que se prueba. */
const conFicha = (p: Fila) => {
  const f = db.fichas.find(x => x.id === p.staffVenueId)!
  return { ...p, venue: { timezone: 'America/Mexico_City' }, staffVenue: { role: f.role, staff: f.staff } }
}

function conectarBase() {
  const sql = (s: TemplateStringsArray) => s.join('?')
  prismaMock.$transaction.mockImplementation(async (fn: any) => {
    const copia = structuredClone(db)
    try {
      return await fn(prismaMock)
    } catch (e) {
      db = copia
      throw e
    }
  })
  prismaMock.$queryRaw.mockImplementation(async (s: TemplateStringsArray, ...v: any[]) => {
    alTomarCandado?.(sql(s))
    if (sql(s).includes('FROM "DactilarDeLaSucursal"')) return v[0] in db.sucursales ? [{ version: db.sucursales[v[0]] }] : []
    return []
  })
  prismaMock.$executeRaw.mockImplementation(async (s: TemplateStringsArray, ...v: any[]) => {
    if (sql(s).includes('INSERT INTO "DactilarDeLaSucursal"') && !(v[0] in db.sucursales)) db.sucursales[v[0]] = 0
    return 1
  })
  prismaMock.session.findUnique.mockImplementation(async ({ where }: any) => db.sesiones[where.id] ?? null)
  prismaMock.terminal.findUnique.mockImplementation(
    async ({ where }: any) =>
      db.terminales.find(t => t.venueId === where.venueId_deviceUid.venueId && t.deviceUid === where.venueId_deviceUid.deviceUid) ?? null,
  )
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) => db.fichas.find(f => coincide(f, where)) ?? null)
  prismaMock.staffVenue.findUnique.mockImplementation(async ({ where }: any) => db.fichas.find(f => f.id === where.id) ?? null)
  prismaMock.staffVenue.findMany.mockImplementation(async () =>
    db.fichas
      .filter(f => f.venueId === VENUE && f.active && f.staff.active)
      .map(f => {
        const p = db.plantillas.find(x => x.staffVenueId === f.id)
        return {
          ...f,
          plantillaDactilar: p ? { revision: p.revision, quitadaAt: p.quitadaAt, plantillasCifradas: p.plantillasCifradas } : null,
        }
      }),
  )
  prismaMock.staffVenue.count.mockImplementation(async () => db.fichas.filter(f => f.venueId === VENUE && f.active).length)
  prismaMock.plantillaDactilar.findUnique.mockImplementation(
    async ({ where }: any) => db.plantillas.find(p => p.staffVenueId === where.staffVenueId) ?? null,
  )
  prismaMock.plantillaDactilar.findFirst.mockImplementation(async ({ where }: any) => {
    const p = db.plantillas.find(x => coincide(x, where))
    return p ? conFicha(p) : null
  })
  prismaMock.plantillaDactilar.count.mockImplementation(async ({ where }: any) => db.plantillas.filter(p => coincide(p, where)).length)
  prismaMock.plantillaDactilar.findMany.mockImplementation(async ({ where, take }: any) =>
    db.plantillas
      .filter(p => coincide(p, where))
      .sort((a, b) => a.staffVenueId.localeCompare(b.staffVenueId))
      .slice(0, take)
      .map(conFicha),
  )
  prismaMock.plantillaDactilar.upsert.mockImplementation(async ({ where, create, update }: any) => {
    const existe = db.plantillas.find(p => p.staffVenueId === where.staffVenueId)
    if (existe) return aplicar(existe, update)
    const nueva = { id: `cplantilla${String(db.plantillas.length).padStart(15, '0')}`, ...create }
    db.plantillas.push(nueva)
    return nueva
  })
  prismaMock.plantillaDactilar.update.mockImplementation(async ({ where, data }: any) =>
    aplicar(db.plantillas.find(p => p.id === where.id)!, data),
  )
  prismaMock.dactilarDeLaSucursal.findUnique.mockImplementation(async ({ where }: any) =>
    where.venueId in db.sucursales ? { venueId: where.venueId, version: db.sucursales[where.venueId] } : null,
  )
  prismaMock.dactilarDeLaSucursal.update.mockImplementation(async ({ where, data }: any) => {
    db.sucursales[where.venueId] += data.version.increment
    return { venueId: where.venueId, version: db.sucursales[where.venueId] }
  })
  prismaMock.venue.findUnique.mockResolvedValue({
    name: 'La Tienda',
    address: 'Av. Uno 10',
    city: 'Ciudad',
    state: 'EDO',
    zipCode: null,
    timezone: 'America/Mexico_City',
  })
  prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)
  // Una autorización de gerente VIVA en la petición (sólo para que el PIN de la persona se revise, sin gastar nada).
  prismaMock.permissionOverride.findFirst.mockResolvedValue({ id: 'cpermiso00000000000000000' })
}

const antes = process.env.DACTILAR_PLANTILLA_KEY
/** El sha256 del texto del permiso de la sucursal: el que la caja recibe en `GET …/permiso` y manda al empezar. */
let shaDelAviso: string
let textoDelAviso: string
beforeEach(async () => {
  process.env.DACTILAR_PLANTILLA_KEY = 'e'.repeat(64)
  cifradosVistos = []
  secretosVistos = []
  alTomarCandado = null
  sembrar()
  conectarBase()
  ;({ sha256: shaDelAviso, texto: textoDelAviso } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO))
  ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(true)
  consola = (['log', 'info', 'warn', 'error', 'debug'] as const).map(n => jest.spyOn(console, n).mockImplementation(() => undefined))
})

/** Lo que ven el log, la consola y la bitácora, en CADA prueba: nada de la plantilla ni de un PIN. */
afterEach(() => {
  sinSecretos('logger', lineasDelLog())
  sinSecretos(
    'consola',
    consola.map(c => c.mock.calls),
  )
  sinSecretos('logAction / ActivityLog', bitacora())
  consola.forEach(c => c.mockRestore())
})
afterAll(() => {
  process.env.DACTILAR_PLANTILLA_KEY = antes
})

// ─── Recorrer una ruta por sus piezas, con el manejador de errores REAL ───────────────────────────────────────────────────────
type Capa = (req: any, res: any, next: (e?: unknown) => void) => unknown
type Peticion = { body?: object; query?: object; params?: object; token?: string; userId?: string }
async function http(capas: Capa[], p: Peticion = {}) {
  const req: any = {
    method: 'POST',
    originalUrl: `/api/v1/mobile/venues/${VENUE}/dactilar`,
    params: { venueId: VENUE, ...p.params },
    headers: { 'x-dactilar-caja': SECRETO, ...(p.token ? { 'x-permission-override': p.token } : {}) },
    body: p.body ?? {},
    query: p.query ?? {},
    get: () => undefined,
    authContext: { userId: p.userId ?? STAFF_GERENTE, venueId: VENUE, role: 'MANAGER', sid: SESION },
  }
  const out: { status: number; json?: any } = { status: 0 }
  const res: any = {
    locals: {},
    headersSent: false,
    status: (s: number) => ((out.status = s), res),
    json: (j: unknown) => ((out.json = j), (res.headersSent = true), res),
  }
  for (const capa of capas) {
    let sigue = false
    let error: unknown
    await capa(req, res, (e?: unknown) => (e ? (error = e) : (sigue = true)))
    if (error) {
      globalErrorHandler(error as Error, req, res, () => undefined)
      return out
    }
    if (!sigue) break
  }
  return out
}

const RUTA = {
  empezar: [ctl.exigirDactilar, validateRequest(empezarAltaSchema), ctl.revisarPersonaDelAlta, ctl.empezarAlta] as Capa[],
  guardar: [ctl.exigirDactilar, validateRequest(guardarAltaSchema), ctl.guardarAlta] as Capa[],
  huellas: [ctl.exigirDactilar, ctl.huellas] as Capa[],
  quitar: [ctl.exigirDactilar, validateRequest(quitarSchema), ctl.quitar] as Capa[],
}
const cuerpoEmpezar = (extra: Fila = {}) => ({
  staffVenueId: PERSONA,
  pinDeLaPersona: PIN,
  consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
  consentimientoSha256: shaDelAviso,
  ...extra,
})
const empezarHttp = (extra: Fila = {}) => http(RUTA.empezar, { body: cuerpoEmpezar(extra), token: 'tok' })
const cuerpoGuardar = (llave: string, extra: Fila = {}) => ({
  llave,
  formato: FORMATO_DACTILAR,
  plantillas: TOMAS,
  versionComparada: 0,
  ...extra,
})
const guardarHttp = (llave: string, extra: Fila = {}) => http(RUTA.guardar, { body: cuerpoGuardar(llave, extra) })
const quitarHttp = (staffVenueId: string, revision: string) => http(RUTA.quitar, { params: { staffVenueId }, query: { revision } })

/** Una huella vigente de verdad (alta por el servicio), con su cifrado anotado para buscarlo después. */
async function darDeAlta(staffVenueId = PERSONA) {
  const { llave, revision } = await empezarAlta({
    venueId: VENUE,
    sesionId: SESION,
    secreto: SECRETO,
    autorizoStaffVenueId: GERENTE,
    staffVenueId,
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    consentimientoSha256: shaDelAviso,
    consentimientoTexto: textoDelAviso,
  })
  const r = await guardarAlta({
    venueId: VENUE,
    sesionId: SESION,
    secreto: SECRETO,
    llave,
    formato: FORMATO_DACTILAR,
    plantillas: TOMAS,
    versionComparada: db.sucursales[VENUE] ?? 0,
  })
  cifradosVistos.push(Buffer.from(db.plantillas.find(p => p.staffVenueId === staffVenueId)!.plantillasCifradas))
  return { llave, revision, r }
}

// ─── Las pruebas ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('el detector (si no encuentra lo que debe, todo lo demás no vale)', () => {
  it('encuentra la plantilla en Base64, en bytes, en hex, dentro de un Buffer y dentro de un Error, y los PINs', () => {
    for (const valor of [
      { x: TOMAS[0] },
      { x: `...${MARCA}...` },
      { x: TOMAS_BYTES[0].toString('hex') },
      { x: TOMAS_BYTES[0] }, // un Buffer
      { x: new Error(`falló con ${TOMAS[1]}`) },
      { x: Object.assign(new Error('x'), { details: { pin: PIN } }) },
      [[`pin ${PIN_EQUIVOCADO}`]],
    ]) {
      expect(() => sinSecretos('detector', valor)).toThrow()
    }
    expect(() => sinSecretos('detector', { ok: true, revision: 'crev', pin: '9999' })).not.toThrow()
  })

  it('los espías del log y de la bitácora sí ven lo que se escribe (el error de la base no se queda callado)', async () => {
    // Una plantilla que ya no se descifra (dañada, otra llave): el reparto la salta y lo dice en el log, sólo con ids.
    await darDeAlta()
    db.plantillas[0].plantillasCifradas = Buffer.from(`${MARCA}-dañada`)
    const r = await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })

    // El total la cuenta (Codex código r3 #4): la caja ve `total != huellas.length` y no sella una lista incompleta.
    expect(r).toMatchObject({ total: 1, huellas: [] })
    const error = (logger.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('[DACTILAR]'))
    expect(error).toHaveLength(1)
    expect(error[0][1]).toEqual({ venueId: VENUE, staffVenueId: PERSONA })
    expect(registradas()).toHaveLength(1) // lo del alta, en la bitácora
  })

  it('🔴 el secreto de la caja: activar lo da UNA vez en su respuesta; ni el log ni la bitácora lo traen (tampoco un secreto equivocado)', async () => {
    db.terminales[0].dactilarActivadaAt = null
    db.terminales[0].dactilarSecretoHash = null
    prismaMock.terminal.update.mockImplementation(async ({ data }: any) => Object.assign(db.terminales[0], data))
    const r = await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE })
    secretosVistos.push(r.secreto)
    expect(r.secreto).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(db.terminales[0].dactilarSecretoHash).toBe(hashDe(r.secreto))
    expect(bitacora().filter(([a]) => a.action === 'DACTILAR_CAJA_ACTIVADA')).toHaveLength(1)

    // Una caja que manda otro secreto (el de antes): HUELLA_APARATO, y su secreto tampoco se repite en el log ni en la respuesta.
    const rechazo = await http(RUTA.huellas)
    expect({ status: rechazo.status, code: rechazo.json?.code }).toEqual({ status: 422, code: 'HUELLA_APARATO' })
    sinSecretos('rechazo por secreto equivocado', rechazo)
    // (el afterEach revisa el log, la consola y la bitácora con los dos secretos)
  })
})

describe('el alta: empezar y guardar', () => {
  it('🔴 ni la respuesta de empezar, ni la de guardar (nueva y «ya estaba») traen la plantilla ni el PIN', async () => {
    const empezo = await empezarHttp()
    expect(empezo.status).toBe(201)
    expect(Object.keys(empezo.json).sort()).toEqual(['llave', 'revision', 'venceAt', 'version'])
    sinSecretos('respuesta de empezar', empezo)

    const guardo = await guardarHttp(empezo.json.llave)
    expect(guardo.status).toBe(201)
    expect(guardo.json).toMatchObject({ staffVenueId: PERSONA, yaEstaba: false })
    expect(Object.keys(guardo.json).sort()).toEqual(['cambio', 'revision', 'staffId', 'staffVenueId', 'version', 'yaEstaba'])
    cifradosVistos.push(Buffer.from(db.plantillas[0].plantillasCifradas))
    sinSecretos('respuesta de guardar', guardo)

    const otraVez = await guardarHttp(empezo.json.llave, { versionComparada: 1 })
    expect(otraVez.status).toBe(200)
    expect(otraVez.json).toMatchObject({ yaEstaba: true })
    sinSecretos('respuesta de guardar (ya estaba)', otraVez)
  })

  it('la plantilla queda guardada CIFRADA (la base nunca la tiene en claro) y la bitácora sólo lleva ids, revisión y versión del permiso', async () => {
    const { revision } = await darDeAlta()
    const fila = db.plantillas[0]
    expect(JSON.parse(cifrador.decrypt(Buffer.from(fila.plantillasCifradas)))).toEqual(TOMAS) // sí está, y se puede abrir con la llave
    const guardado = Buffer.from(fila.plantillasCifradas)
    for (const forma of [guardado.toString('latin1'), guardado.toString('base64'), guardado.toString('hex')]) {
      expect(forma).not.toContain(MARCA)
      expect(forma).not.toContain(TOMAS[0])
    }
    // Nada de la persona (su PIN) se guarda con la huella.
    expect(aTexto({ ...fila, plantillasCifradas: null })).not.toContain(PIN)

    expect(registradas()).toHaveLength(1)
    expect(registradas()[0][0]).toEqual({
      action: 'DACTILAR_REGISTRADA',
      entity: 'PlantillaDactilar',
      entityId: fila.id,
      staffId: STAFF_GERENTE,
      venueId: VENUE,
      data: { staffVenueId: PERSONA, revision, autorizoStaffVenueId: GERENTE, consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO },
    })
  })
})

describe('el reparto y las demás lecturas de la caja', () => {
  it('🔴 la plantilla SÍ sale en el reparto a la caja (control positivo) y sólo ahí', async () => {
    await darDeAlta()

    const reparto = await http(RUTA.huellas)
    expect(reparto.status).toBe(200)
    expect(reparto.json.huellas).toHaveLength(1)
    expect(reparto.json.huellas[0].plantillas).toEqual(TOMAS)
    expect(aTexto(reparto)).toContain(TOMAS[0])
    // …pero ni siquiera ahí viaja el PIN, ni el texto cifrado de la base.
    expect(aTexto(reparto)).not.toContain(PIN)
    expect(aTexto(reparto)).not.toContain('plantillasCifradas')
    expect(Object.keys(reparto.json.huellas[0]).sort()).toEqual(
      ['formato', 'nombre', 'plantillas', 'revision', 'rol', 'staffId', 'staffVenueId'].sort(),
    )

    // Con la versión que ya tiene, «sin cambios»: ni plantilla ni PIN.
    const sinCambios = await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, version: reparto.json.version })
    expect(sinCambios).toEqual({ version: reparto.json.version, sinCambios: true })
    sinSecretos('reparto sin cambios', sinCambios)
  })

  it('las personas para registrar (aunque la base devuelva el PIN y el cifrado de más) y el texto del permiso no traen nada', async () => {
    await darDeAlta()
    const personas = await personasParaRegistrar({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })
    expect(personas.personas.find(p => p.staffVenueId === PERSONA)).toMatchObject({ tieneHuella: true })
    expect(personas.personas.find(p => p.staffVenueId === PERSONA_SIN_HUELLA)).toMatchObject({ tieneHuella: false })
    sinSecretos('personas para registrar', personas)

    const permiso = await permisoParaLaCaja({
      venueId: VENUE,
      sesionId: SESION,
      secreto: SECRETO,
      staffVenueId: PERSONA,
      version: VERSION_VIGENTE_DEL_PERMISO,
    })
    expect(permiso.texto).toContain('La Tienda')
    sinSecretos('texto del permiso', permiso)
  })
})

describe('quitar', () => {
  it('desde la caja y desde el panel: quitada, «ya no estaba» y «cambió» no traen nada', async () => {
    const { revision } = await darDeAlta()

    const cambio = await quitarHttp(PERSONA, 'crevisionquesevio0000000000')
    expect(cambio.json).toEqual({ quitada: false, motivo: 'cambio' })
    sinSecretos('quitar con otra revisión', cambio)

    const quitada = await quitarHttp(PERSONA, revision)
    expect(quitada.json).toEqual({ quitada: true })
    expect(db.plantillas[0]).toMatchObject({ plantillasCifradas: null, formato: null })
    sinSecretos('quitar', quitada)

    const yaNoEstaba = await quitarHttp(PERSONA, revision)
    expect(yaNoEstaba.json).toEqual({ quitada: false, motivo: 'ya-no-estaba' })
    sinSecretos('quitar otra vez', yaNoEstaba)

    const quitadas = bitacora().filter(([a]) => a.action === 'DACTILAR_QUITADA')
    expect(quitadas).toHaveLength(1)
    expect(quitadas[0][0].data).toEqual({ staffVenueId: PERSONA, revision, por: 'pos' })
  })

  it('el DELETE del panel contesta igual de limpio', async () => {
    const { revision } = await darDeAlta()
    const r = await http([quitarDelPanel as Capa], { params: { teamMemberId: PERSONA }, query: { revision } })
    expect(r.json).toEqual({ quitada: true })
    sinSecretos('quitar desde el panel', r)
    const quitadas = bitacora().filter(([a]) => a.action === 'DACTILAR_QUITADA')
    expect(quitadas[0][0].data).toEqual({ staffVenueId: PERSONA, revision, por: 'dashboard' })
  })
})

describe('🔴 las respuestas de error de las rutas (con el manejador global real) no repiten ni la plantilla ni un PIN', () => {
  type Caso = [string, () => Promise<{ status: number; json?: any }>, number, string | undefined]
  const casos: Caso[] = [
    // El PIN tecleado se equivoca: no se dice cuál era el bueno ni se repite el tecleado.
    ['PIN de la persona equivocado', () => empezarHttp({ pinDeLaPersona: PIN_EQUIVOCADO }), 422, 'HUELLA_PIN_DE_LA_PERSONA'],
    ['PIN mal escrito (no pasa la forma)', () => empezarHttp({ pinDeLaPersona: PIN_MAL_ESCRITO }), 400, undefined],
    ['sin PIN guardado', async () => ((db.fichas[1].pin = null), empezarHttp({ pinDeLaPersona: '1234' })), 422, 'HUELLA_SIN_PIN'],
    ['uno mismo (con su PIN bueno)', () => empezarHttp({ staffVenueId: GERENTE, pinDeLaPersona: PIN_GERENTE }), 422, 'HUELLA_TU_MISMO'],
    ['persona de otra sucursal', async () => ((db.fichas[1].venueId = 'cotrav000000000000000000a'), empezarHttp()), 404, undefined],
    ['versión de permiso que ya no existe', () => empezarHttp({ consentimientoVersion: 'version-que-no-existe' }), 400, undefined],
    [
      'sin la llave del servidor (con la plantilla y el PIN en el cuerpo)',
      async () => (delete process.env.DACTILAR_PLANTILLA_KEY, http(RUTA.guardar, { body: cuerpoGuardar('x') })),
      422,
      'HUELLA_NO_DISPONIBLE',
    ],
    [
      'caja sin lector activado',
      async () => {
        const { llave } = await empezarAlta({
          venueId: VENUE,
          sesionId: SESION,
          secreto: SECRETO,
          autorizoStaffVenueId: GERENTE,
          staffVenueId: PERSONA,
          consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
          consentimientoSha256: shaDelAviso,
          consentimientoTexto: textoDelAviso,
        })
        db.terminales[0].dactilarActivadaAt = null
        return guardarHttp(llave)
      },
      422,
      'HUELLA_APARATO',
    ],
    ['llave alterada', () => guardarHttp('esto-no-es-una-llave'), 422, 'HUELLA_LLAVE'],
    [
      'formato que la caja no sabe',
      async () => guardarHttp((await empezarHttp()).json.llave, { formato: 'otro-formato' }),
      422,
      'HUELLA_FORMATO',
    ],
    [
      'tomas que no son un mapa CBOR (se rechazan sin repetirlas)',
      async () =>
        guardarHttp((await empezarHttp()).json.llave, {
          plantillas: [Buffer.concat([Buffer.from([0x01]), Buffer.from(MARCA)]).toString('base64')],
        }),
      422,
      'HUELLA_FORMATO',
    ],
    [
      'tomas que no son Base64 (validación de forma)',
      async () => guardarHttp((await empezarHttp()).json.llave, { plantillas: [`${MARCA}-no-es-base64!`] }),
      400,
      undefined,
    ],
    [
      'la lista de huellas cambió',
      async () => guardarHttp((await empezarHttp()).json.llave, { versionComparada: 7 }),
      422,
      'HUELLA_LISTA_VIEJA',
    ],
    [
      'la huella cambió mientras tanto',
      async () => {
        const vieja = (await empezarHttp()).json.llave
        const nueva = (await empezarHttp()).json.llave
        await guardarHttp(nueva)
        return guardarHttp(vieja, { versionComparada: 1 })
      },
      422,
      'HUELLA_CAMBIO',
    ],
    [
      'la sucursal ya tiene 500',
      async () => {
        for (let i = 0; i < TOPE_POR_SUCURSAL; i++) {
          db.plantillas.push({ id: `cfalsa${i}`, venueId: VENUE, staffVenueId: `cfalsasv${i}`, quitadaAt: null, cambio: 1 })
        }
        return guardarHttp((await empezarHttp()).json.llave)
      },
      422,
      'HUELLA_TOPE',
    ],
    [
      'quien autorizó ya no puede registrar',
      async () => {
        const { llave } = (await empezarHttp()).json
        ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
        return guardarHttp(llave)
      },
      422,
      'HUELLA_AUTORIZO',
    ],
    [
      'un bloqueo cruzado en la base (reintenta)',
      async () => {
        const { llave } = (await empezarHttp()).json
        alTomarCandado = () => {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        }
        return guardarHttp(llave)
      },
      503,
      'HUELLA_REINTENTA',
    ],
    [
      'un error inesperado de la base (500 genérico)',
      async () => {
        const { llave } = (await empezarHttp()).json
        prismaMock.plantillaDactilar.upsert.mockRejectedValueOnce(new Error('conexión perdida con la base'))
        return guardarHttp(llave)
      },
      500,
      undefined,
    ],
    ['quitar sin revisión (validación)', () => http(RUTA.quitar, { params: { staffVenueId: PERSONA }, query: {} }), 400, undefined],
  ]

  it.each(casos)('%s', async (_nombre, correr, status, code) => {
    const out = await correr()
    expect({ status: out.status, code: out.json?.code }).toEqual({ status, code })
    sinSecretos(`respuesta de error: ${_nombre}`, out)
  })

  it('el error por PIN equivocado no dice cuál era el bueno (sin oráculo) y llama a la persona por su nombre de pila', async () => {
    const out = await empezarHttp({ pinDeLaPersona: PIN_EQUIVOCADO })
    expect(out.json).toEqual({ message: 'Ese no es el PIN de Persona.', code: 'HUELLA_PIN_DE_LA_PERSONA' })
    // El manejador sí escribió su línea de aviso: y esa línea tampoco lleva PIN (lo revisa el afterEach).
    expect((logger.warn as jest.Mock).mock.calls.some(([m]) => String(m).includes('AppError: Ese no es el PIN de Persona.'))).toBe(true)
  })
})

describe('la ficha del equipo (DASHBOARD)', () => {
  it('🔴 trae si hay huella, quién y cuándo la registró; nunca la plantilla ni su cifrado', async () => {
    await darDeAlta()
    const p = db.plantillas[0]
    // La base devuelve de más a propósito (cifrado, quién la quitó…): la ficha sólo escoge sus tres campos.
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({
      ...db.fichas.find(f => f.id === PERSONA)!,
      startDate: new Date('2026-01-01T00:00:00.000Z'),
      endDate: null,
      venue: { name: 'Sede', organization: { name: 'Org' }, timezone: 'America/Mexico_City' },
      staff: { id: 'cstpersona00000000000000000', firstName: 'Persona', lastName: 'Uno', email: 'x@y.mx', active: true },
      plantillaDactilar: { ...p },
    })
    prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 }, _count: 0 })
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { tipAmount: 0 } })
    prismaMock.review.aggregate.mockResolvedValue({ _avg: { overallRating: null } })
    prismaMock.staffAssignment.findMany.mockResolvedValue([])

    const r = await getTeamMember(VENUE, PERSONA)

    expect(r.huellaDactilar).toEqual({ revision: p.revision, registradaAt: p.registradaAt, registradaPorNombre: 'Gerente Prueba' })
    const { include } = prismaMock.staffVenue.findFirst.mock.calls.at(-1)![0] as any
    expect(include.plantillaDactilar.select).not.toHaveProperty('plantillasCifradas')
    // `pin` de la ficha es un campo de SIEMPRE del DASHBOARD (ya estaba antes de las huellas): fuera de él, el PIN no aparece.
    sinSecretos('ficha del equipo (sin su campo pin de siempre)', { ...r, pin: null })
    expect(r.pin).toBe(PIN)
  })
})

describe('el MCP', () => {
  const scope: McpScope = {
    staffId: STAFF_GERENTE,
    activeOrg: 'corg0000000000000000000a',
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [VENUE],
    perVenueAccess: new Map([[VENUE, { role: 'MANAGER', corePermissions: ['teams:read', 'teams:update'] } as never]]),
  }
  let server: McpServer
  let client: Client
  const llamar = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args })
    const crudo = (r.content as Array<{ text: string }>)[0].text
    try {
      return { isError: r.isError, ...JSON.parse(crudo), crudo }
    } catch {
      return { isError: true, error: crudo, crudo }
    }
  }
  beforeEach(async () => {
    server = new McpServer({ name: 'huellas', version: '1' })
    configureToolCatalog(server, scope)
    registerFingerprintTools(server, scope)
    client = new Client({ name: 'huellas-test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
  })
  afterEach(async () => {
    await client.close()
    await server.close()
  })

  it('🔴 listar, la vista previa y la confirmación de quitar no traen la plantilla, su cifrado ni el PIN', async () => {
    const { revision } = await darDeAlta()

    const lista = await llamar('list_fingerprints', { venueId: VENUE })
    expect(lista).toMatchObject({ total: 1, huellas: [{ staffVenueId: PERSONA, revision, name: 'Persona Prueba' }] })
    sinSecretos('list_fingerprints', lista)

    const vista = await llamar('remove_fingerprint', { venueId: VENUE, staffVenueId: PERSONA, revision })
    expect(vista).toMatchObject({ requiresConfirmation: true, preview: { member: 'Persona Prueba', revision } })
    sinSecretos('remove_fingerprint (vista previa)', vista)

    const hecho = await llamar('remove_fingerprint', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(hecho).toMatchObject({ ok: true, quitada: true })
    expect(db.plantillas[0].plantillasCifradas).toBeNull() // la quitó de verdad el servicio real
    sinSecretos('remove_fingerprint (confirmación)', hecho)

    const despues = await llamar('list_fingerprints', { venueId: VENUE })
    expect(despues).toMatchObject({ total: 0, huellas: [] })
    sinSecretos('list_fingerprints (después de quitar)', despues)

    // Y a la bitácora fueron los dos renglones de quitar, sin plantilla ni PIN (también lo revisa el afterEach de siempre).
    const acciones = bitacora().map(([a]) => a.action)
    expect(acciones).toEqual(expect.arrayContaining(['DACTILAR_QUITADA', 'DACTILAR_QUITADA_MCP']))
    const mcp = bitacora().find(([a]) => a.action === 'DACTILAR_QUITADA_MCP')![0]
    expect(mcp.data).toMatchObject({ staffVenueId: PERSONA, revision, member: 'Persona Prueba', source: 'customer-mcp' })
  })

  it('un rechazo del MCP (la huella cambió desde que se vio) tampoco repite nada', async () => {
    await darDeAlta()
    const r = await llamar('remove_fingerprint', { venueId: VENUE, staffVenueId: PERSONA, revision: 'crevisionquesevio0000000000' })
    expect(r).toMatchObject({ ok: false, quitada: false, motivo: 'cambio' })
    sinSecretos('remove_fingerprint (cambió)', r)
  })
})
