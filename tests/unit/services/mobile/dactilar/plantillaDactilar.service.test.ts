/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 2: activar la caja, empezar y guardar el alta, repartir la lista, personas y
 * quitar. La base es una copia en memoria con las mismas filas (una transacción que falla deja todo como estaba), así que las
 * pruebas miran lo que QUEDA guardado y no qué consultas se hicieron. Los cruces entre transacciones de verdad (candados) están
 * en `tests/integration/dactilar/candados.integration.test.ts`.
 */
jest.mock('@/middlewares/checkPermission.middleware', () => ({ staffHasPermissionInVenue: jest.fn() }))

import crypto from 'crypto'
import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import logger from '@/config/logger'
import { staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { createTokenCipher } from '@/lib/token-encryption'
import { abrirLlave, sellarLlave, VIGENCIA_DE_LA_LLAVE_MS } from '@/services/mobile/dactilar/llaveDeAlta'
import { VERSION_VIGENTE_DEL_PERMISO, textoDelPermiso } from '@/services/mobile/dactilar/textosDelPermiso'
import { guardarAltaSchema } from '@/schemas/mobile/dactilar.mobile.schema'
import {
  FORMATO_DACTILAR,
  activarCaja,
  cajaDeLaSucursal,
  empezarAlta,
  guardarAlta,
  huellasParaLaCaja,
  permisoParaLaCaja,
  personasParaRegistrar,
  quienAutoriza,
  quitarPlantillaDactilar,
  revisarPersonaDelAlta,
} from '@/services/mobile/dactilar/plantillaDactilar.service'

const VENUE = 'cvenue000000000000000000a'
const OTRA = 'cvenue000000000000000000b'
const CAJA = 'cterminal000000000000000a'
const OTRA_CAJA = 'cterminal000000000000000b'
const SESION = 'csesion00000000000000000a'
const SESION_OTRA_CAJA = 'csesion00000000000000000b'
const GERENTE = 'csvgerente000000000000000'
const CAJERA = 'csvcajera0000000000000000'
const ANA = 'csvana0000000000000000000'
const BETO = 'csvbeto000000000000000000'
const FUERA = 'csvfuera00000000000000000'

/** Dos tomas «como mapa CBOR» (primer byte 0xA0–0xBF), en Base64 como las manda la caja. */
const TOMAS = [Buffer.from([0xa2, 1, 2, 3]).toString('base64'), Buffer.from([0xbf, 9, 9]).toString('base64')]
const cifrador = createTokenCipher('DACTILAR_PLANTILLA_KEY')
/** El secreto que cada caja recibió al activarse (`X-Dactilar-Caja`); la base guarda sólo su sha256. */
const SECRETO = 'secreto-de-la-caja-1-aaaaaaaaaaaaaaaaaaaaaaa'
const SECRETO_OTRA = 'secreto-de-la-caja-2-bbbbbbbbbbbbbbbbbbbbbbb'
const hashDe = (secreto: string) => crypto.createHash('sha256').update(secreto, 'utf8').digest('hex')

type Fila = Record<string, any>
let db: {
  sesiones: Record<string, Fila>
  terminales: Fila[]
  fichas: Fila[]
  plantillas: Fila[]
  sucursales: Record<string, number>
}
/** Se llama al tomar cada candado de una consulta cruda (para simular una espera o un bloqueo cruzado). */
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
      [SESION]: {
        id: SESION,
        venueId: VENUE,
        venuesConLlave: [],
        deviceId: 'uid-caja-1',
        revokedAt: null,
        staffId: 'cstcajera00000000000000000',
      },
      [SESION_OTRA_CAJA]: {
        id: SESION_OTRA_CAJA,
        venueId: VENUE,
        venuesConLlave: [],
        deviceId: 'uid-caja-2',
        revokedAt: null,
        staffId: 'cstcajera00000000000000000',
      },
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
      {
        id: OTRA_CAJA,
        venueId: VENUE,
        deviceUid: 'uid-caja-2',
        status: 'ACTIVE',
        dactilarActivadaAt: new Date(),
        dactilarActivadaPorStaffVenueId: GERENTE,
        dactilarSecretoHash: hashDe(SECRETO_OTRA),
      },
    ],
    fichas: [
      ficha(GERENTE, 'cstgerente000000000000000', 'Gerardo', { role: 'MANAGER', pin: '9999' }),
      ficha(CAJERA, 'cstcajera00000000000000000', 'Carla', { pin: '3333' }),
      ficha(ANA, 'cstana0000000000000000000', 'Ana', { pin: '1111' }),
      ficha(BETO, 'cstbeto000000000000000000', 'Beto', { pin: '2222' }),
      ficha(FUERA, 'cstfuera00000000000000000', 'Fer', { pin: '4444', venueId: OTRA }),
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
    if (v && typeof v === 'object' && !(v instanceof Date) && 'not' in v) return fila[k] !== v.not
    return fila[k] === v
  })
}

function aplicar(fila: Fila, data: Fila) {
  for (const [k, v] of Object.entries(data)) {
    fila[k] = v && typeof v === 'object' && 'increment' in v ? fila[k] + (v as any).increment : v
  }
  return fila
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
  prismaMock.terminal.update.mockImplementation(async ({ where, data }: any) =>
    aplicar(db.terminales.find(t => t.id === where.id && t.venueId === where.venueId)!, data),
  )
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) => db.fichas.find(f => coincide(f, where)) ?? null)
  prismaMock.staffVenue.findUnique.mockImplementation(async ({ where }: any) => db.fichas.find(f => f.id === where.id) ?? null)
  prismaMock.plantillaDactilar.findUnique.mockImplementation(
    async ({ where }: any) => db.plantillas.find(p => p.staffVenueId === where.staffVenueId) ?? null,
  )
  prismaMock.plantillaDactilar.findFirst.mockImplementation(async ({ where }: any) => db.plantillas.find(p => coincide(p, where)) ?? null)
  prismaMock.plantillaDactilar.count.mockImplementation(async ({ where }: any) => db.plantillas.filter(p => coincide(p, where)).length)
  prismaMock.plantillaDactilar.findMany.mockImplementation(async ({ where, take }: any) =>
    db.plantillas
      .filter(p => coincide(p, where))
      .sort((a, b) => a.staffVenueId.localeCompare(b.staffVenueId))
      .slice(0, take)
      .map(p => {
        const f = db.fichas.find(x => x.id === p.staffVenueId)!
        return { ...p, staffVenue: { role: f.role, staff: f.staff } }
      }),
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
    city: 'Querétaro',
    state: 'QRO',
    zipCode: null,
  })
  prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)
}

const antes = process.env.DACTILAR_PLANTILLA_KEY
beforeEach(() => {
  process.env.DACTILAR_PLANTILLA_KEY = 'e'.repeat(64)
  sembrar()
  alTomarCandado = null
  conectarBase()
  ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(true)
})
afterEach(() => jest.restoreAllMocks())
afterAll(() => {
  process.env.DACTILAR_PLANTILLA_KEY = antes
})

/** El sha256 del texto del permiso como lo arma HOY la sucursal: lo que la caja recibió en `GET …/permiso` y manda al empezar. */
const shaDelAviso = async () => (await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).sha256
/** Empezar como lo hace la ruta: con el texto que `revisarPersonaDelAlta` ya comparó contra el sha256 de la caja. */
const empezar = async (staffVenueId: string, extra: Partial<Parameters<typeof empezarAlta>[0]> = {}) => {
  const { texto, sha256 } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
  return empezarAlta({
    venueId: VENUE,
    sesionId: SESION,
    secreto: SECRETO,
    autorizoStaffVenueId: GERENTE,
    staffVenueId,
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    consentimientoSha256: sha256,
    consentimientoTexto: texto,
    ...extra,
  })
}
/** La revisión de ANTES de gastar la autorización (el middleware de la ruta): caja, aviso, persona y su PIN. */
const revisar = async (staffVenueId: string, extra: Partial<Parameters<typeof revisarPersonaDelAlta>[0]> = {}) =>
  revisarPersonaDelAlta({
    venueId: VENUE,
    sesionId: SESION,
    secreto: SECRETO,
    staffVenueId,
    pinDeLaPersona: db.fichas.find(f => f.id === staffVenueId)?.pin ?? '0000',
    consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    consentimientoSha256: await shaDelAviso(),
    ...extra,
  })
const guardar = (llave: string, extra: Partial<Parameters<typeof guardarAlta>[0]> = {}) =>
  guardarAlta({
    venueId: VENUE,
    sesionId: SESION,
    secreto: SECRETO,
    llave,
    formato: FORMATO_DACTILAR,
    plantillas: TOMAS,
    versionComparada: 0,
    ...extra,
  })
const fila = (staffVenueId: string) => db.plantillas.find(p => p.staffVenueId === staffVenueId)
const codigo = (p: Promise<unknown>) =>
  p.then(
    () => 'sin error',
    (e: any) => e.code ?? e.statusCode,
  )
const registradas = () => (logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_REGISTRADA')
const quitadas = () => (logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_QUITADA')

/** Una huella vigente ya guardada (sin pasar por el alta), con su sucursal. */
function huellaGuardada(staffVenueId: string, extra: Fila = {}) {
  const f = db.fichas.find(x => x.id === staffVenueId)
  db.sucursales[VENUE] ??= 0
  db.plantillas.push({
    id: `cpl${staffVenueId}`,
    venueId: VENUE,
    staffVenueId,
    staffId: f?.staffId ?? `cst${staffVenueId}`,
    revision: `crev${staffVenueId}`,
    cambio: 1,
    formato: FORMATO_DACTILAR,
    plantillasCifradas: cifrador.encrypt(JSON.stringify(TOMAS)),
    quitadaAt: null,
    ...extra,
  })
}

describe('la caja', () => {
  it('🔴 una computadora sin activar no recibe huellas ni registra', async () => {
    db.terminales[0].dactilarActivadaAt = null
    const llave = sellarLlave({ ...abrirLlave((await empezarConOtraCaja()).llave, Date.now())!, terminalId: CAJA })

    expect(await codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(await codigo(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(await codigo(personasParaRegistrar({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(await codigo(empezar(ANA))).toBe('HUELLA_APARATO')
    expect(await codigo(guardar(llave))).toBe('HUELLA_APARATO')
    expect(db.plantillas).toHaveLength(0)
  })

  it('🔴 una caja retirada tampoco, aunque tenga el lector activado y sesión viva', async () => {
    db.terminales[0].status = 'RETIRED'
    expect(await codigo(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(await codigo(empezar(ANA))).toBe('HUELLA_APARATO')
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_APARATO')
  })

  it('sin sesión, sesión cerrada o sesión sin aparato: HUELLA_APARATO; sesión de otra sucursal: HUELLA_SESION; manda el aparato GUARDADO en la sesión', async () => {
    expect(await codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: null, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    db.sesiones[SESION].revokedAt = new Date()
    expect(await codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    db.sesiones[SESION].revokedAt = null
    db.sesiones[SESION].deviceId = null
    expect(await codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    // La misma sesión pidiendo por otra sucursal: lo que falla es la sesión, no la caja (Codex windows r2 #3).
    db.sesiones[SESION].deviceId = 'uid-caja-1'
    expect(await codigo(cajaDeLaSucursal({ venueId: OTRA, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_SESION')
    expect(await cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })).toEqual({ terminalId: CAJA })
  })

  it('🔴 activar dos veces no falla: la misma fecha y quien activó, OTRO secreto, y el anterior ya no vale', async () => {
    db.terminales[0].dactilarActivadaAt = null
    db.terminales[0].dactilarSecretoHash = null
    const primera = await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE })
    const segunda = await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: CAJERA })

    expect(segunda.activadaAt).toBe(primera.activadaAt)
    expect(segunda.secreto).not.toBe(primera.secreto)
    expect(db.terminales[0].dactilarActivadaPorStaffVenueId).toBe(GERENTE)
    expect(db.terminales[0].dactilarSecretoHash).toBe(hashDe(segunda.secreto))
    expect(await codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: primera.secreto }))).toBe('HUELLA_APARATO')
    expect(await cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: segunda.secreto })).toEqual({ terminalId: CAJA })
    const log = (logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_CAJA_ACTIVADA')
    expect(log).toHaveLength(2)
    expect(log[0][0]).toMatchObject({ entity: 'Terminal', entityId: CAJA, venueId: VENUE })
    // El secreto nunca va a la bitácora.
    expect(JSON.stringify(log)).not.toContain(primera.secreto)
    expect(JSON.stringify(log)).not.toContain(segunda.secreto)
  })

  it('🔴 activar contra «Sacar aparato» en vuelo: con el candado del aparato vuelve a leer la sesión; si ya la cerraron, no activa', async () => {
    db.terminales[0].dactilarActivadaAt = null
    // «Sacar aparato» terminó mientras esta activación esperaba el candado del aparato (el mismo que toma «Sacar aparato»).
    alTomarCandado = sql => {
      if (sql.includes('pg_advisory_xact_lock')) db.sesiones[SESION].revokedAt = new Date()
    }
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_APARATO')
    expect(db.terminales[0].dactilarActivadaAt).toBeNull()
    expect((logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_CAJA_ACTIVADA')).toHaveLength(0)
  })

  it('activar que espera el candado del aparato hasta vencer su transacción (P2028) ⇒ 503 HUELLA_REINTENTA, sin escribir', async () => {
    db.terminales[0].dactilarActivadaAt = null
    alTomarCandado = sql => {
      if (sql.includes('pg_advisory_xact_lock')) throw Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    }
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_REINTENTA')
    expect(db.terminales[0].dactilarActivadaAt).toBeNull()
  })

  it('🔴 activar contra una caja retirada en vuelo: con su fila tomada ve el «Retirado» y no activa', async () => {
    db.terminales[0].dactilarActivadaAt = null
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) db.terminales[0].status = 'RETIRED'
    }
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_APARATO')
    expect(db.terminales[0].dactilarActivadaAt).toBeNull()
  })

  it('🔴 una sesión de OTRA sucursal no usa la caja de ésta y contesta HUELLA_SESION, no HUELLA_APARATO (Codex windows r2 #3); con la llave de esta sucursal, sí', async () => {
    // La caja `uid-caja-1` tiene el lector activado AQUÍ, pero la sesión es de la otra sucursal (la DUEÑA se cambió sin internet y
    // la red volvió antes de renovar la sesión). La activación de la caja sigue siendo válida: WINDOWS no debe borrar su secreto.
    huellaGuardada(ANA)
    const { llave } = await empezar(BETO)
    db.sesiones[SESION].venueId = OTRA
    const caja = { ...db.terminales[0] }
    const sesion = async (p: Promise<unknown>) => {
      const e: any = await p.then(
        () => null,
        (x: unknown) => x,
      )
      return { statusCode: e?.statusCode, code: e?.code, message: e?.message }
    }
    const HUELLA_SESION = {
      statusCode: 422,
      code: 'HUELLA_SESION',
      message: 'Tu sesión todavía es de otra sucursal. Intenta en un momento.',
    }
    expect(await sesion(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toEqual(HUELLA_SESION)
    expect(await sesion(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toEqual(HUELLA_SESION)
    expect(await sesion(personasParaRegistrar({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toEqual(HUELLA_SESION)
    expect(
      await sesion(
        permisoParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, staffVenueId: ANA, version: VERSION_VIGENTE_DEL_PERMISO }),
      ),
    ).toEqual(HUELLA_SESION)
    expect(await sesion(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toEqual(HUELLA_SESION)
    expect(await sesion(revisar(ANA))).toEqual(HUELLA_SESION)
    expect(await sesion(empezar(ANA))).toEqual(HUELLA_SESION)
    expect(await sesion(guardar(llave))).toEqual(HUELLA_SESION)
    expect(
      await sesion(
        quitarPlantillaDactilar({
          venueId: VENUE,
          staffVenueId: ANA,
          revision: `crev${ANA}`,
          quitadaPorStaffVenueId: GERENTE,
          por: 'pos',
          caja: { sesionId: SESION, secreto: SECRETO },
        }),
      ),
    ).toEqual(HUELLA_SESION)
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
    // Nada se escribió: la caja conserva su activación y su secreto, BETO no quedó guardado y ANA no se quitó.
    expect(db.terminales[0]).toEqual(caja)
    expect(fila(BETO)).toBeUndefined()
    expect(fila(ANA)!.quitadaAt).toBeNull()

    // La sesión se cambió a esta sucursal (`venuesConLlave`, la misma regla del relevo): ya es su caja.
    db.sesiones[SESION].venuesConLlave = [VENUE]
    expect(await cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })).toEqual({ terminalId: CAJA })
  })
})

describe('🔴 el secreto de la caja (revisión final #2): sólo la caja que activaron recibe y registra huellas', () => {
  it('activar devuelve el secreto UNA vez (32 bytes al azar, base64url) y la base guarda sólo su sha256', async () => {
    db.terminales[0].dactilarActivadaAt = null
    db.terminales[0].dactilarSecretoHash = null
    const r = await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE })

    expect(r).toEqual({ activadaAt: expect.any(String), secreto: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })
    expect(Buffer.from(r.secreto, 'base64url')).toHaveLength(32)
    expect(db.terminales[0].dactilarSecretoHash).toBe(hashDe(r.secreto))
    expect(JSON.stringify(db.terminales)).not.toContain(r.secreto)
    expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain(r.secreto)
  })

  it('sin el secreto, con otro o con el de antes de reactivar ⇒ HUELLA_APARATO en todo lo de la caja; con el suyo, pasa', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    prismaMock.staffVenue.count.mockResolvedValue(0)
    const { llave } = await empezar(BETO)
    const todo = (secreto: string | null) => ({
      caja: codigo(cajaDeLaSucursal({ venueId: VENUE, sesionId: SESION, secreto })),
      lista: codigo(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto })),
      personas: codigo(personasParaRegistrar({ venueId: VENUE, sesionId: SESION, secreto })),
      permiso: codigo(
        permisoParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto, staffVenueId: ANA, version: VERSION_VIGENTE_DEL_PERMISO }),
      ),
      revisar: codigo(revisar(ANA, { secreto })),
      empezar: codigo(empezar(ANA, { secreto })),
      guardar: codigo(guardar(llave, { secreto, versionComparada: 1 })),
    })
    const resolver = async (o: Record<string, Promise<unknown>>) =>
      Object.fromEntries(await Promise.all(Object.entries(o).map(async ([k, v]) => [k, await v])))
    const todasAparato = { caja: 'HUELLA_APARATO', lista: 'HUELLA_APARATO', personas: 'HUELLA_APARATO', permiso: 'HUELLA_APARATO' }
    for (const secreto of [null, '', SECRETO_OTRA, 'x'.repeat(5000)]) {
      expect(await resolver(todo(secreto))).toEqual({
        ...todasAparato,
        revisar: 'HUELLA_APARATO',
        empezar: 'HUELLA_APARATO',
        guardar: 'HUELLA_APARATO',
      })
    }
    expect(fila(BETO)).toBeUndefined()

    // Un gerente reactiva la caja: el secreto de antes ya no vale.
    const nuevo = (await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE })).secreto
    expect((await resolver(todo(SECRETO))).lista).toBe('HUELLA_APARATO')
    expect(await resolver(todo(nuevo))).toEqual({
      caja: 'sin error',
      lista: 'sin error',
      personas: 'sin error',
      permiso: 'sin error',
      revisar: 'sin error',
      empezar: 'sin error',
      guardar: 'sin error',
    })
  })

  it('🔴 reactivada mientras el guardar esperaba su fila: el secreto se vuelve a revisar DENTRO ⇒ HUELLA_APARATO, no guarda', async () => {
    const { llave } = await empezar(ANA)
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) db.terminales[0].dactilarSecretoHash = hashDe('otro-secreto-de-otra-activacion')
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_APARATO')
    expect(fila(ANA)).toBeUndefined()
  })
})

describe('🔴 activar revisa a quien autorizó (Codex código r2 #4)', () => {
  beforeEach(() => {
    db.terminales[0].dactilarActivadaAt = null
    db.terminales[0].dactilarSecretoHash = null
  })

  it('quien autorizó ya no tiene teams:update efectivo ⇒ HUELLA_AUTORIZO, sin activar ni bitácora', async () => {
    ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_AUTORIZO')
    expect(staffHasPermissionInVenue).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'cstgerente000000000000000', venueId: VENUE, permission: 'teams:update' }),
      expect.anything(),
    )
    expect(db.terminales[0]).toMatchObject({ dactilarActivadaAt: null, dactilarSecretoHash: null })
    expect((logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_CAJA_ACTIVADA')).toHaveLength(0)
  })

  it('quien autorizó es de otra sucursal o se dio de baja ⇒ HUELLA_AUTORIZO', async () => {
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: FUERA }))).toBe('HUELLA_AUTORIZO')
    db.fichas.find(f => f.id === GERENTE)!.active = false
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_AUTORIZO')
    expect(db.terminales[0].dactilarActivadaAt).toBeNull()
  })

  it('🔴 el permiso se revisa DENTRO, con el candado del aparato (Codex código r3 #2): quitado mientras esperaba ⇒ HUELLA_AUTORIZO, sin activar ni secreto', async () => {
    // El dueño le quita `teams:update` al gerente mientras la activación espera el candado del aparato (el de «Sacar aparato»).
    alTomarCandado = sql => {
      if (sql.includes('pg_advisory_xact_lock')) (staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
    }
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE }))).toBe('HUELLA_AUTORIZO')
    expect(db.terminales[0]).toMatchObject({ dactilarActivadaAt: null, dactilarSecretoHash: null })
    expect((logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'DACTILAR_CAJA_ACTIVADA')).toHaveLength(0)
  })

  it('sin autorización ni ficha aquí (dueña de la organización por su sesión): se revisa a la persona de la sesión', async () => {
    expect((await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: null })).secreto).toBeTruthy()
    expect(staffHasPermissionInVenue).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'cstcajera00000000000000000', venueId: VENUE, permission: 'teams:update' }),
      expect.anything(),
    )
    ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
    expect(await codigo(activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: null }))).toBe('HUELLA_AUTORIZO')
  })

  it('🔴 con su transacción abierta, activar no pide otra conexión (Codex windows r2 #9): la ficha y el permiso de quien autorizó se leen con la de la transacción', async () => {
    // Una sola conexión en el pool: la tiene la transacción de activar (con el candado del aparato y las filas de la sesión y la
    // caja). Cualquier lectura por fuera se queda esperando hasta vencer (P2024) y la caja vería «Sin conexión».
    const sinConexion = () => Object.assign(new Error('Timed out fetching a new connection from the connection pool'), { code: 'P2024' })
    const leerFicha = prismaMock.staffVenue.findUnique.getMockImplementation()!
    const fichaPorLaTransaccion = jest.fn(leerFicha)
    const tx = new Proxy(prismaMock, {
      get: (t, k) => (k === 'staffVenue' ? { findUnique: fichaPorLaTransaccion } : (t as any)[k]),
    })
    let abierta = false
    prismaMock.$transaction.mockImplementation(async (fn: any) => {
      abierta = true
      try {
        return await fn(tx)
      } finally {
        abierta = false
      }
    })
    prismaMock.staffVenue.findUnique.mockImplementation(async (a: any) => {
      if (abierta) throw sinConexion()
      return leerFicha(a)
    })
    ;(staffHasPermissionInVenue as jest.Mock).mockImplementation(async (_p: unknown, db?: unknown) => {
      if (abierta && db !== tx) throw sinConexion()
      return true
    })

    const r = await activarCaja({ venueId: VENUE, sesionId: SESION, autorizoStaffVenueId: GERENTE })
    expect(r.secreto).toBeTruthy()
    expect(db.terminales[0].dactilarSecretoHash).toBe(hashDe(r.secreto))
    expect(fichaPorLaTransaccion).toHaveBeenCalledWith(expect.objectContaining({ where: { id: GERENTE } }))
    expect(staffHasPermissionInVenue).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'cstgerente000000000000000', venueId: VENUE, permission: 'teams:update' }),
      tx,
    )
  })
})

/** Para la primera prueba: una llave sellada por OTRA caja activada (luego se le cambia la caja a mano). */
async function empezarConOtraCaja() {
  return empezar(ANA, { sesionId: SESION_OTRA_CAJA, secreto: SECRETO_OTRA })
}

describe('empezar el alta', () => {
  it('🔴 nadie se registra a sí mismo: por la sesión y por la autorización', async () => {
    // Por la sesión: el GERENTE tiene teams:update y quiere registrarse él.
    const porSesion = await quienAutoriza({ venueId: VENUE, staffId: 'cstgerente000000000000000', overrideAuthorizedBy: null })
    expect(porSesion).toBe(GERENTE)
    expect(await codigo(empezar(GERENTE, { autorizoStaffVenueId: porSesion }))).toBe('HUELLA_TU_MISMO')
    // Por la autorización: la CAJERA pide; BETO autoriza con su PIN y la persona es BETO.
    const porAutorizacion = await quienAutoriza({ venueId: VENUE, staffId: 'cstcajera00000000000000000', overrideAuthorizedBy: BETO })
    expect(await codigo(empezar(BETO, { autorizoStaffVenueId: porAutorizacion }))).toBe('HUELLA_TU_MISMO')
    // Con la autorización de otro gerente, la persona de la sesión sí se puede registrar.
    expect(await codigo(empezar(CAJERA, { autorizoStaffVenueId: GERENTE }))).toBe('sin error')
  })

  it('PIN de la persona equivocado da HUELLA_PIN_DE_LA_PERSONA, con su nombre de pila (antes de gastar la autorización)', async () => {
    await expect(revisar(ANA, { pinDeLaPersona: '2222' })).rejects.toMatchObject({
      statusCode: 422,
      code: 'HUELLA_PIN_DE_LA_PERSONA',
      message: 'Ese no es el PIN de Ana.',
    })
  })

  it('persona sin PIN: HUELLA_SIN_PIN (antes de gastar la autorización)', async () => {
    db.fichas.find(f => f.id === ANA)!.pin = null
    await expect(revisar(ANA, { pinDeLaPersona: '1111' })).rejects.toMatchObject({
      statusCode: 422,
      code: 'HUELLA_SIN_PIN',
      message: 'Esta persona no tiene PIN. Asígnale uno en el panel antes de registrar su huella.',
    })
  })

  it('🔴 el PIN se revisa UNA vez, antes de gastar la autorización: si el DUEÑO lo cambia después, empezar no lo pide otra vez', async () => {
    await expect(revisar(ANA, { pinDeLaPersona: '1111' })).resolves.toMatchObject({ terminalId: CAJA })
    db.fichas.find(f => f.id === ANA)!.pin = '5555' // entre la revisión y el servicio (la autorización ya se gastó)
    // El controlador de antes le pasaba al servicio el PIN tecleado y se volvía a comparar; ya no.
    const conElPinTecleado = {
      venueId: VENUE,
      sesionId: SESION,
      secreto: SECRETO,
      autorizoStaffVenueId: GERENTE,
      staffVenueId: ANA,
      pinDeLaPersona: '1111',
      consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
      consentimientoSha256: await shaDelAviso(),
      consentimientoTexto: (await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).texto,
    }
    const r = await empezarAlta(conElPinTecleado)
    expect(abrirLlave(r.llave, Date.now())).toMatchObject({ staffVenueId: ANA })
  })

  it('🔴 el aviso que la persona vio: con el sha256 del texto vigente pasa; si cambió entre leerlo y empezar ⇒ HUELLA_PERMISO_CAMBIO', async () => {
    const visto = await shaDelAviso()
    await expect(revisar(ANA, { consentimientoSha256: visto })).resolves.toMatchObject({ terminalId: CAJA })

    // El DUEÑO publica el aviso de privacidad mientras la persona lee el texto en la caja.
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue({ id: 'caviso' })
    await expect(revisar(ANA, { consentimientoSha256: visto })).rejects.toMatchObject({
      statusCode: 422,
      code: 'HUELLA_PERMISO_CAMBIO',
      message: 'El aviso cambió. Léelo otra vez.',
    })

    // O corrige la dirección de la sucursal.
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)
    prismaMock.venue.findUnique.mockResolvedValue({
      name: 'La Tienda',
      address: 'Av. Dos 20',
      city: 'Querétaro',
      state: 'QRO',
      zipCode: null,
    })
    expect(await codigo(revisar(ANA, { consentimientoSha256: visto }))).toBe('HUELLA_PERMISO_CAMBIO')
    // Con el texto nuevo (la caja lo vuelve a mostrar), pasa.
    expect(await codigo(revisar(ANA, { consentimientoSha256: await shaDelAviso() }))).toBe('sin error')
  })

  it('el texto del permiso para la caja trae su sha256 (el que la caja manda al empezar)', async () => {
    const r = await permisoParaLaCaja({
      venueId: VENUE,
      sesionId: SESION,
      secreto: SECRETO,
      staffVenueId: ANA,
      version: VERSION_VIGENTE_DEL_PERMISO,
    })
    expect(r).toEqual({
      version: VERSION_VIGENTE_DEL_PERMISO,
      texto: expect.stringContaining('La Tienda'),
      sha256: crypto.createHash('sha256').update(r.texto, 'utf8').digest('hex'),
    })
  })

  it('🔴 la constancia guarda el TEXTO y el sha256 que la persona ACEPTÓ (los revisados antes de gastar), aunque el texto cambie después', async () => {
    const visto = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    // Ya se revisó y se gastó la autorización; el DUEÑO corrige la dirección justo antes de que el servicio selle la llave.
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'La Tienda', address: 'Av. Dos 20', city: null, state: null, zipCode: null })
    const { llave } = await empezar(ANA, { consentimientoSha256: visto.sha256, consentimientoTexto: visto.texto })
    expect(abrirLlave(llave, Date.now())).toMatchObject({ consentimientoSha256: visto.sha256, consentimientoTexto: visto.texto })
    await guardar(llave)
    expect(fila(ANA)).toMatchObject({ consentimientoSha256: visto.sha256, consentimientoTexto: visto.texto })
    expect(fila(ANA)!.consentimientoTexto).toContain('Av. Uno 10')
  })

  it('🔴 un texto que no es el de ese sha256 ⇒ HUELLA_PERMISO_CAMBIO: la llave nunca junta un texto con el hash de otro', async () => {
    const { texto } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    expect(await codigo(empezar(ANA, { consentimientoTexto: `${texto} ` }))).toBe('HUELLA_PERMISO_CAMBIO')
  })

  it('la revisión de antes de gastar devuelve el texto que comparó (el que se sella en la llave)', async () => {
    const { texto } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    await expect(revisar(ANA)).resolves.toMatchObject({ terminalId: CAJA, texto })
  })

  it('de otra sucursal o dada de baja ⇒ 404', async () => {
    expect(await codigo(empezar(FUERA))).toBe(404)
    db.fichas.find(f => f.id === ANA)!.active = false
    expect(await codigo(empezar(ANA))).toBe(404)
    db.fichas.find(f => f.id === BETO)!.staff.active = false
    expect(await codigo(empezar(BETO))).toBe(404)
  })

  it('la llave guarda la persona, quién autorizó, la caja, el texto aceptado y el cambio de ese momento; vence en 3 min', async () => {
    const r = await empezar(ANA)
    const llave = abrirLlave(r.llave, Date.now())!
    const { texto } = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)

    expect(llave).toMatchObject({
      tipo: 'alta-dactilar',
      venueId: VENUE,
      terminalId: CAJA,
      staffVenueId: ANA,
      revision: r.revision,
      cambioAlEmpezar: 0,
      autorizoStaffVenueId: GERENTE,
      consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
      consentimientoSha256: crypto.createHash('sha256').update(texto, 'utf8').digest('hex'),
      // La activación de la caja al empezar: reactivarla después invalida esta llave.
      cajaActivadaAt: db.terminales[0].dactilarActivadaAt.getTime(),
    })
    expect(r.revision).toMatch(/^c[a-z0-9]{24}$/)
    expect(new Date(r.venceAt).getTime()).toBe(llave.venceAt)
    expect(llave.venceAt - Date.now()).toBeGreaterThan(VIGENCIA_DE_LA_LLAVE_MS - 5_000)
    expect(r.version).toBe(0)
    expect(JSON.stringify(r)).not.toContain('1111') // el PIN no viaja de regreso
  })
})

describe('guardar el alta', () => {
  it('guarda, sube cambio y versión, y la respuesta no trae plantillas', async () => {
    const { llave, revision } = await empezar(ANA)
    const r = await guardar(llave)

    expect(r).toEqual({ staffVenueId: ANA, staffId: 'cstana0000000000000000000', revision, cambio: 1, version: 1, yaEstaba: false })
    expect(JSON.stringify(r)).not.toContain(TOMAS[0])
    const f = fila(ANA)!
    expect(JSON.parse(cifrador.decrypt(Buffer.from(f.plantillasCifradas)))).toEqual(TOMAS)
    expect(f).toMatchObject({
      venueId: VENUE,
      staffId: 'cstana0000000000000000000',
      revision,
      formato: FORMATO_DACTILAR,
      registradaPorStaffVenueId: GERENTE,
      registradaPorNombre: 'Gerardo Prueba',
      consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
      registradaEnTerminalId: CAJA,
      quitadaAt: null,
      quitadaPor: null,
      quitadaPorStaffVenueId: null,
    })
    expect(f.consentimientoSha256).toMatch(/^[0-9a-f]{64}$/)
    // El texto lleno que se aceptó, junto a su hash (revisión final #3).
    expect(f.consentimientoTexto).toBe((await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)).texto)
    expect(crypto.createHash('sha256').update(f.consentimientoTexto, 'utf8').digest('hex')).toBe(f.consentimientoSha256)
    expect(f.aceptadaConPinAt).toBeInstanceOf(Date)
    expect(db.sucursales[VENUE]).toBe(1)
    expect(registradas()).toHaveLength(1)
    const log = registradas()[0][0]
    expect(log.data).toEqual({
      staffVenueId: ANA,
      revision,
      autorizoStaffVenueId: GERENTE,
      consentimientoVersion: VERSION_VIGENTE_DEL_PERMISO,
    })
    expect(JSON.stringify(log)).not.toContain(TOMAS[0])
  })

  it('🔴 el mismo guardar dos veces da la misma respuesta y escribe una vez (respuesta perdida)', async () => {
    const { llave } = await empezar(ANA)
    const primera = await guardar(llave)
    const segunda = await guardar(llave)

    expect(segunda).toEqual({ ...primera, yaEstaba: true })
    expect(fila(ANA)!.cambio).toBe(1)
    expect(db.sucursales[VENUE]).toBe(1)
    expect(prismaMock.plantillaDactilar.upsert).toHaveBeenCalledTimes(1)
    expect(registradas()).toHaveLength(1)
  })

  it('🔴 reintento después de quitar ⇒ HUELLA_CAMBIO y no revive', async () => {
    const { llave, revision } = await empezar(ANA)
    await guardar(llave)
    await quitarPlantillaDactilar({ venueId: VENUE, staffVenueId: ANA, revision, quitadaPorStaffVenueId: GERENTE, por: 'pos' })

    await expect(guardar(llave, { versionComparada: 2 })).rejects.toMatchObject({
      code: 'HUELLA_CAMBIO',
      message: 'La huella de Ana cambió mientras tanto. Empieza otra vez.',
    })
    expect(fila(ANA)!.quitadaAt).not.toBeNull()
    expect(fila(ANA)!.plantillasCifradas).toBeNull()
    expect(db.sucursales[VENUE]).toBe(2)
  })

  it('🔴 reintento después de otra alta de la misma persona ⇒ HUELLA_CAMBIO', async () => {
    const primera = await empezar(ANA)
    await guardar(primera.llave)
    const segunda = await empezar(ANA)
    expect(abrirLlave(segunda.llave, Date.now())!.cambioAlEmpezar).toBe(1)
    await guardar(segunda.llave, { versionComparada: 1 })

    expect(await codigo(guardar(primera.llave, { versionComparada: 2 }))).toBe('HUELLA_CAMBIO')
    expect(fila(ANA)!.revision).toBe(segunda.revision)
    expect(fila(ANA)!.cambio).toBe(2)
  })

  it('dos llaves de la misma persona: la segunda ⇒ HUELLA_CAMBIO', async () => {
    const a = await empezar(ANA)
    const b = await empezar(ANA)
    await guardar(a.llave)
    expect(await codigo(guardar(b.llave, { versionComparada: 1 }))).toBe('HUELLA_CAMBIO')
    expect(fila(ANA)!.revision).toBe(a.revision)
  })

  it('🔴 versión vieja ⇒ HUELLA_LISTA_VIEJA (dos altas a la vez en la sucursal); con la nueva sí guarda', async () => {
    const ana = await empezar(ANA)
    const beto = await empezar(BETO)
    await guardar(ana.llave, { versionComparada: 0 })

    await expect(guardar(beto.llave, { versionComparada: 0 })).rejects.toMatchObject({
      code: 'HUELLA_LISTA_VIEJA',
      message: 'La lista de huellas cambió.',
    })
    expect(fila(BETO)).toBeUndefined()
    expect((await guardar(beto.llave, { versionComparada: 1 })).version).toBe(2)
  })

  it('quien autorizó perdió teams:update o se dio de baja ⇒ HUELLA_AUTORIZO', async () => {
    const { llave } = await empezar(ANA)
    ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
    await expect(guardar(llave)).rejects.toMatchObject({
      code: 'HUELLA_AUTORIZO',
      message: 'Quien autorizó ya no puede registrar huellas. Pide otra autorización.',
    })
    expect(staffHasPermissionInVenue).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'cstgerente000000000000000', venueId: VENUE, permission: 'teams:update' }),
      expect.anything(),
    )
    ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(true)
    db.fichas.find(f => f.id === GERENTE)!.active = false
    expect(await codigo(guardar(llave))).toBe('HUELLA_AUTORIZO')
    expect(fila(ANA)).toBeUndefined()
  })

  it('🔴 quien autorizó se revisa DENTRO, después de los candados (Codex windows r1 #6): quitado o dado de baja mientras esperaba ⇒ HUELLA_AUTORIZO', async () => {
    // GERENTE autorizó, EMPLEADA terminó las tomas y ve «Guardando…»; mientras el guardado espera la versión de la sucursal, el
    // DUEÑO le quita `teams:update` al gerente.
    const { llave } = await empezar(ANA)
    alTomarCandado = sql => {
      if (sql.includes('FROM "DactilarDeLaSucursal"')) (staffHasPermissionInVenue as jest.Mock).mockResolvedValue(false)
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_AUTORIZO')
    expect(fila(ANA)).toBeUndefined()
    expect(db.sucursales[VENUE]).toBeUndefined()
    expect(registradas()).toHaveLength(0)

    // Lo mismo si lo dan de baja (su ficha o su persona) mientras espera.
    ;(staffHasPermissionInVenue as jest.Mock).mockResolvedValue(true)
    alTomarCandado = sql => {
      if (sql.includes('FROM "DactilarDeLaSucursal"')) db.fichas.find(f => f.id === GERENTE)!.active = false
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_AUTORIZO')
    alTomarCandado = sql => {
      if (sql.includes('FROM "DactilarDeLaSucursal"')) db.fichas.find(f => f.id === GERENTE)!.staff.active = false
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_AUTORIZO')
    expect(fila(ANA)).toBeUndefined()

    // Sin cruce, la misma llave guarda.
    alTomarCandado = null
    expect((await guardar(llave)).cambio).toBe(1)
  })

  it('dueña de la organización con fila menor en la sucursal puede guardar (manda el cálculo de checkPermission)', async () => {
    // Su fila aquí es de cajera; `staffHasPermissionInVenue` la trata como OWNER por ser dueña de la organización.
    const { llave } = await empezar(ANA, { autorizoStaffVenueId: CAJERA })
    expect((await guardar(llave)).cambio).toBe(1)
    expect(staffHasPermissionInVenue).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'cstcajera00000000000000000' }),
      expect.anything(),
    )
  })

  it('🔴 con 500 vigentes la 501 ⇒ HUELLA_TOPE, y registrar otra vez a una de las 500 sí', async () => {
    huellaGuardada(BETO)
    for (let i = 0; i < 499; i++) huellaGuardada(`csvotra${String(i).padStart(18, '0')}`)
    db.sucursales[VENUE] = 500

    const ana = await empezar(ANA)
    await expect(guardar(ana.llave, { versionComparada: 500 })).rejects.toMatchObject({
      code: 'HUELLA_TOPE',
      message: 'Esta sucursal ya tiene 500 huellas registradas.',
    })

    const beto = await empezar(BETO)
    expect((await guardar(beto.llave, { versionComparada: 500 })).cambio).toBe(2)
  })

  it('llave de otra caja, de otra sucursal, vencida o ilegible ⇒ HUELLA_LLAVE', async () => {
    const { llave } = await empezar(ANA)
    await expect(guardar(llave, { sesionId: SESION_OTRA_CAJA, secreto: SECRETO_OTRA })).rejects.toMatchObject({
      code: 'HUELLA_LLAVE',
      message: 'Se venció el registro. Empieza otra vez.',
    })
    expect(await codigo(guardar(llave, { venueId: OTRA }))).toBe('HUELLA_LLAVE')
    expect(await codigo(guardar('basura'))).toBe('HUELLA_LLAVE')
    jest.spyOn(Date, 'now').mockReturnValue(abrirLlave(llave, Date.now())!.venceAt)
    expect(await codigo(guardar(llave))).toBe('HUELLA_LLAVE')
    expect(fila(ANA)).toBeUndefined()
  })

  it('🔴 llave que vence mientras espera el candado ⇒ HUELLA_LLAVE', async () => {
    const { llave } = await empezar(ANA)
    const vence = abrirLlave(llave, Date.now())!.venceAt
    // Al tomar el candado de la sucursal, ya pasaron los 3 min (otra alta lo tenía).
    alTomarCandado = sql => {
      if (sql.includes('FROM "DactilarDeLaSucursal"')) jest.spyOn(Date, 'now').mockReturnValue(vence)
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_LLAVE')
    expect(fila(ANA)).toBeUndefined()
  })

  it('formato desconocido, plantilla que no empieza como mapa o de más de 37,500 bytes ⇒ HUELLA_FORMATO', async () => {
    const { llave } = await empezar(ANA)
    await expect(guardar(llave, { formato: 'otro-formato' })).rejects.toMatchObject({
      code: 'HUELLA_FORMATO',
      message: 'Esta caja necesita actualizarse para registrar huellas.',
    })
    expect(await codigo(guardar(llave, { plantillas: [Buffer.from([0x01, 2]).toString('base64')] }))).toBe('HUELLA_FORMATO')
    expect(await codigo(guardar(llave, { plantillas: [Buffer.alloc(37_501, 0xa1).toString('base64')] }))).toBe('HUELLA_FORMATO')
    expect(await codigo(guardar(llave, { plantillas: [Buffer.alloc(37_500, 0xa1).toString('base64')] }))).toBe('sin error')
  })

  it('🔴 40P01 (bloqueo cruzado) o una falla de serialización ⇒ 503 HUELLA_REINTENTA, y no queda nada a medias', async () => {
    const { llave } = await empezar(ANA)
    alTomarCandado = sql => {
      if (sql.includes('FROM "Staff"')) throw Object.assign(new Error('deadlock detected'), { code: 'P2010', meta: { code: '40P01' } })
    }
    await expect(guardar(llave)).rejects.toMatchObject({
      statusCode: 503,
      code: 'HUELLA_REINTENTA',
      message: 'No se pudo guardar. Intenta otra vez.',
    })
    alTomarCandado = sql => {
      if (sql.includes('FROM "PlantillaDactilar"')) throw Object.assign(new Error('could not serialize'), { code: 'P2034' })
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_REINTENTA')
    expect(db.sucursales[VENUE]).toBeUndefined()
    // Reintentar con la misma llave es seguro.
    alTomarCandado = null
    expect((await guardar(llave)).cambio).toBe(1)
  })

  it('🔴 la transacción vencida (P2028) también es 503 HUELLA_REINTENTA, en guardar y en quitar', async () => {
    const { llave, revision } = await empezar(ANA)
    alTomarCandado = sql => {
      if (sql.includes('FROM "DactilarDeLaSucursal"')) throw Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_REINTENTA')
    alTomarCandado = null
    await guardar(llave)
    alTomarCandado = () => {
      throw Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    }
    expect(
      await codigo(quitarPlantillaDactilar({ venueId: VENUE, staffVenueId: ANA, revision, quitadaPorStaffVenueId: null, por: 'pos' })),
    ).toBe('HUELLA_REINTENTA')
    // Guardar y quitar conservan su texto: «guardar» (sólo el reparto dice «bajar la lista»).
    await expect(
      quitarPlantillaDactilar({ venueId: VENUE, staffVenueId: ANA, revision, quitadaPorStaffVenueId: null, por: 'pos' }),
    ).rejects.toMatchObject({ message: 'No se pudo guardar. Intenta otra vez.' })
    expect(fila(ANA)!.quitadaAt).toBeNull()
  })

  it('los candados van en el orden único: Venue → Session → Terminal → Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal', async () => {
    const orden: string[] = []
    alTomarCandado = sql => orden.push(sql.match(/FROM "(\w+)"/)![1])
    const { llave } = await empezar(ANA)
    await guardar(llave)
    expect(orden).toEqual(['Venue', 'Session', 'Terminal', 'Staff', 'StaffVenue', 'PlantillaDactilar', 'DactilarDeLaSucursal'])
  })

  it('🔴 la sesión se revisa DENTRO de la transacción (Codex código r2 #1): cerrada mientras el guardar esperaba ⇒ HUELLA_APARATO', async () => {
    const { llave } = await empezar(ANA)
    // Cambiaron la contraseña de quien opera la caja (o salió): su sesión se cerró mientras el guardar esperaba su fila.
    alTomarCandado = sql => {
      if (sql.includes('FROM "Session"')) db.sesiones[SESION].revokedAt = new Date()
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_APARATO')
    expect(fila(ANA)).toBeUndefined()
    expect(registradas()).toHaveLength(0)
  })

  it('🔴 la caja se revisa DENTRO de la transacción: retirada mientras el guardar esperaba ⇒ HUELLA_APARATO y no guarda', async () => {
    const { llave } = await empezar(ANA)
    // Al tomar la fila de la caja, el DUEÑO ya la había retirado (su UPDATE terminó mientras el guardar esperaba).
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) Object.assign(db.terminales[0], { status: 'RETIRED', dactilarActivadaAt: null })
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_APARATO')
    expect(fila(ANA)).toBeUndefined()
    expect(registradas()).toHaveLength(0)
  })

  it('🔴 la caja mudada a otra sucursal mientras el guardar esperaba ⇒ HUELLA_APARATO y no guarda en la anterior', async () => {
    const { llave } = await empezar(ANA)
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) Object.assign(db.terminales[0], { venueId: OTRA, dactilarActivadaAt: null })
    }
    expect(await codigo(guardar(llave))).toBe('HUELLA_APARATO')
    expect(fila(ANA)).toBeUndefined()
  })

  it('🔴 reactivar la caja invalida una llave anterior ⇒ HUELLA_LLAVE', async () => {
    const { llave } = await empezar(ANA)
    // «Sacar aparato» (o retirarla y volverla a «Activa») apagó el lector y un gerente lo volvió a activar.
    db.terminales[0].dactilarActivadaAt = new Date(db.terminales[0].dactilarActivadaAt.getTime() + 60_000)
    await expect(guardar(llave)).rejects.toMatchObject({ code: 'HUELLA_LLAVE', message: 'Se venció el registro. Empieza otra vez.' })
    expect(fila(ANA)).toBeUndefined()
    // Una llave nueva, de la activación vigente, sí guarda.
    expect((await guardar((await empezar(ANA)).llave)).cambio).toBe(1)
  })
})

describe('🔴 la llave que da «Empezar» cabe en «Guardar» (Codex código r3 #3)', () => {
  const cuerpoDeGuardar = (llave: string) => ({
    params: { venueId: VENUE },
    body: { llave, formato: FORMATO_DACTILAR, plantillas: TOMAS, versionComparada: 0 },
  })

  it('sucursal con nombre de 100, dirección de 200 y ciudad y estado de 100: la llave pasa el esquema de «Guardar» (con el cifrador real) y guarda', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      name: 'N'.repeat(100),
      address: 'D'.repeat(200),
      city: 'C'.repeat(100),
      state: 'E'.repeat(100),
      zipCode: '76000',
    })
    const { llave } = await empezar(ANA)

    // La llave lleva el texto completo (no sólo su resumen): rebasa los 2,000 caracteres del esquema de antes.
    expect(llave.length).toBeGreaterThan(2_000)
    expect(guardarAltaSchema.safeParse(cuerpoDeGuardar(llave)).success).toBe(true)
    expect((await guardar(llave)).staffVenueId).toBe(ANA)
    expect(fila(ANA)!.consentimientoTexto).toContain('N'.repeat(100))
  })

  it('una llave de 8,000 caracteres todavía pasa; la de 8,001 no', () => {
    expect(guardarAltaSchema.safeParse(cuerpoDeGuardar('x'.repeat(8_000))).success).toBe(true)
    expect(guardarAltaSchema.safeParse(cuerpoDeGuardar('x'.repeat(8_001))).success).toBe(false)
  })
})

describe('repartir la lista a las cajas', () => {
  it('toma la sucursal, la sesión y la caja, en el orden único (y ninguna huella)', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    const orden: string[] = []
    alTomarCandado = sql => orden.push(sql.match(/FROM "(\w+)"/)![1])
    await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })
    expect(orden).toEqual(['Venue', 'Session', 'Terminal'])
  })

  it('🔴 la sesión se revisa DENTRO de la transacción (Codex código r2 #1): cerrada mientras repartía ⇒ HUELLA_APARATO, sin plantillas', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    alTomarCandado = sql => {
      if (sql.includes('FROM "Session"')) db.sesiones[SESION].revokedAt = new Date()
    }
    expect(await codigo(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
  })

  it('🔴 40001 en las tres vueltas, un bloqueo cruzado o la transacción vencida ⇒ 503 HUELLA_REINTENTA (revisión final, menor 2)', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    for (const error of [{ code: 'P2010', meta: { code: '40001' } }, { code: 'P2010', meta: { code: '40P01' } }, { code: 'P2028' }]) {
      alTomarCandado = sql => {
        if (sql.includes('FROM "Terminal"')) throw Object.assign(new Error('cruce'), error)
      }
      // El texto es el de la lista (la caja no «guardó» nada); el código es el de siempre (Codex código r3, texto del 503).
      await expect(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })).rejects.toMatchObject({
        statusCode: 503,
        code: 'HUELLA_REINTENTA',
        message: 'No se pudo bajar la lista de huellas. Intenta otra vez.',
      })
    }
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
  })

  it('con la misma versión no descifra nada', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    expect(await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, version: 1 })).toEqual({
      version: 1,
      sinCambios: true,
    })
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' })
  })

  it('🔴 la caja se revisa DENTRO de la transacción: retirada mientras repartía ⇒ HUELLA_APARATO, sin plantillas', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) Object.assign(db.terminales[0], { status: 'RETIRED', dactilarActivadaAt: null })
    }
    expect(await codigo(huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO }))).toBe('HUELLA_APARATO')
    expect(prismaMock.plantillaDactilar.findMany).not.toHaveBeenCalled()
  })

  it('🔴 tomar la caja en REPEATABLE READ mientras otra la cambia aborta con 40001: se repite y contesta la foto nueva', async () => {
    huellaGuardada(ANA)
    db.sucursales[VENUE] = 1
    let vueltas = 0
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"') && ++vueltas === 1) {
        throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: 'P2010', meta: { code: '40001' } })
      }
    }
    const r = (await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })) as { huellas: { staffVenueId: string }[] }
    expect(r.huellas.map(h => h.staffVenueId)).toEqual([ANA])
    expect(vueltas).toBe(2)
  })

  it('una sucursal sin huellas tiene la versión 0', async () => {
    expect(await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, version: 0 })).toEqual({
      version: 0,
      sinCambios: true,
    })
  })

  it('trae sólo vigentes de personas activas, con total, descifradas', async () => {
    huellaGuardada(ANA)
    huellaGuardada(BETO, { quitadaAt: new Date(), plantillasCifradas: null, formato: null })
    huellaGuardada(CAJERA)
    db.fichas.find(f => f.id === CAJERA)!.active = false
    db.sucursales[VENUE] = 4

    const r = await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, version: 2 })
    expect(r).toEqual({
      version: 4,
      total: 1,
      huellas: [
        {
          staffVenueId: ANA,
          staffId: 'cstana0000000000000000000',
          nombre: 'Ana Prueba',
          rol: 'CASHIER',
          revision: `crev${ANA}`,
          formato: FORMATO_DACTILAR,
          plantillas: TOMAS,
        },
      ],
    })
    expect(prismaMock.plantillaDactilar.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 501, orderBy: { staffVenueId: 'asc' } }),
    )
  })
})

describe('🔴 repartir: la lista no se congela por una fila dañada (revisión final, menor 1) ni se sella incompleta (Codex código r3 #4)', () => {
  type Lista = { total: number; huellas: { staffVenueId: string }[] }

  it('una vigente sin plantilla no se pide ni se cuenta: total == huellas.length', async () => {
    huellaGuardada(ANA)
    huellaGuardada(BETO, { plantillasCifradas: null })
    db.sucursales[VENUE] = 2

    const r = (await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })) as Lista
    expect(r.huellas.map(h => h.staffVenueId)).toEqual([ANA])
    expect(r.total).toBe(1)
    const consulta = prismaMock.plantillaDactilar.findMany.mock.calls[0][0]
    expect(consulta.where).toMatchObject({ venueId: VENUE, quitadaAt: null, plantillasCifradas: { not: null } })
    expect(prismaMock.plantillaDactilar.count).toHaveBeenCalledWith({ where: consulta.where })
  })

  it('🔴 una plantilla que no se descifra se salta y queda en el log (sólo ids), pero el total la cuenta: la caja ve la lista incompleta y no la sella (Codex código r3 #4)', async () => {
    huellaGuardada(ANA)
    huellaGuardada(BETO, { plantillasCifradas: Buffer.from('basura que no es un cifrado') })
    huellaGuardada(CAJERA)
    db.sucursales[VENUE] = 3

    const r = (await huellasParaLaCaja({ venueId: VENUE, sesionId: SESION, secreto: SECRETO })) as Lista
    expect(r.huellas.map(h => h.staffVenueId)).toEqual([ANA, CAJERA].sort())
    // `total` = las filas vigentes (3); `huellas.length` = las que se pudieron leer (2): `total != huellas.length`.
    expect(r.total).toBe(3)
    expect(r.huellas).toHaveLength(2)
    expect(r.total).not.toBe(r.huellas.length)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no se pudo descifrar'), { venueId: VENUE, staffVenueId: BETO })
  })
})

describe('quitar', () => {
  beforeEach(() => huellaGuardada(ANA))

  // hz:4f44541a:D3 — la misma regla por las tres entradas (panel, caja y MCP), aquí en el servicio común.
  // hz:abdd85a0:D5 — desde la CAJA sale como 422 HUELLA_RANGO con su texto: la caja ya instalada (WINDOWS 2.25.78/79) pinta un
  // 403 propio como «La autorización venció…» y el gerente pedía otra autorización que también se negaba; un 4xx que no es 403
  // lo enseña tal cual (DactilarRepository.kt, Rechazo(code, message)). El panel y el MCP siguen con su 403.
  it('🔴 a alguien de rango mayor no se le quita desde la caja (el GERENTE a la DUEÑA): 422 HUELLA_RANGO y nada se escribe', async () => {
    db.fichas.find(f => f.id === ANA)!.role = 'OWNER'
    const error = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      rolDeQuienQuita: StaffRole.MANAGER,
      por: 'pos',
    }).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toMatchObject({
      statusCode: 422,
      code: 'HUELLA_RANGO',
      message: 'No puedes quitar la huella de alguien con un rol mayor al tuyo.',
    })
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(fila(ANA)!.plantillasCifradas).not.toBeNull()
    expect(quitadas()).toHaveLength(0)
    // El rechazo sigue dejando su PERMISSION_DENIED (fuera de la petición: se espera a que se escriba).
    await new Promise(r => setImmediate(r))
    expect((logAction as jest.Mock).mock.calls.filter(([a]) => a.action === 'PERMISSION_DENIED')).toHaveLength(1)
  })

  it('🔴 si sólo lo explica un cargo de plataforma oculto (la DUEÑA contra quien es superadmin en otra sucursal), sigue el 403 de antes: «rol mayor» lo delataría (Codex d5 r1)', async () => {
    prismaMock.staff.findFirst.mockResolvedValueOnce({ id: 'cstana0000000000000000000' } as any) // ANA es superadmin en otra sucursal
    const error = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      rolDeQuienQuita: StaffRole.OWNER,
      por: 'pos',
    }).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toMatchObject({ statusCode: 403 })
    expect(error.code).not.toBe('HUELLA_RANGO')
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(quitadas()).toHaveLength(0)
  })

  it('🔴 si la caja la enseña como CAJERA pero es dueña de la organización, al GERENTE le sigue el 403 de antes: el aviso delataría un rango que la caja no enseña (Codex d5 r2)', async () => {
    // La ficha local dice CAJERA (lo que enseña la caja); su rango cuenta como DUEÑA por la organización.
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'corg00000000000000000000a', name: 'La Tienda' } as any)
    prismaMock.staffOrganization.findUnique.mockResolvedValueOnce({ role: 'OWNER', isActive: true } as any)
    const error = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      rolDeQuienQuita: StaffRole.MANAGER,
      por: 'pos',
    }).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toMatchObject({ statusCode: 403 })
    expect(error.code).not.toBe('HUELLA_RANGO')
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(quitadas()).toHaveLength(0)
  })

  it.each(['dashboard', 'mcp'] as const)('a alguien de rango mayor tampoco se le quita desde %s: sigue el 403 de siempre', async por => {
    db.fichas.find(f => f.id === ANA)!.role = 'OWNER'
    const error = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      rolDeQuienQuita: StaffRole.MANAGER,
      por,
    }).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toMatchObject({ statusCode: 403, message: 'No puedes cambiar a alguien con un rol mayor al tuyo.' })
    expect(error.code).not.toBe('HUELLA_RANGO')
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(quitadas()).toHaveLength(0)
  })

  it('el GERENTE sigue quitándole la huella a una CAJERA', async () => {
    const r = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      rolDeQuienQuita: StaffRole.MANAGER,
      por: 'pos',
    })
    expect(r).toEqual({ quitada: true })
  })

  it('con la revisión vista la quita, deja la constancia y sube la versión', async () => {
    const r = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      por: 'pos',
    })
    expect(r).toEqual({ quitada: true })
    expect(fila(ANA)).toMatchObject({
      plantillasCifradas: null,
      formato: null,
      quitadaPor: 'pos',
      quitadaPorStaffVenueId: GERENTE,
      cambio: 2,
      revision: `crev${ANA}`,
    })
    expect(fila(ANA)!.quitadaAt).toBeInstanceOf(Date)
    expect(db.sucursales[VENUE]).toBe(1)
    expect(quitadas()).toHaveLength(1)
    expect(quitadas()[0][0]).toMatchObject({
      entity: 'PlantillaDactilar',
      venueId: VENUE,
      staffId: 'cstgerente000000000000000',
      data: { staffVenueId: ANA, revision: `crev${ANA}`, por: 'pos' },
    })
  })

  it('con otra revisión no quita y dice cambio', async () => {
    const r = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: 'crevvieja',
      quitadaPorStaffVenueId: null,
      por: 'mcp',
    })
    expect(r).toEqual({ quitada: false, motivo: 'cambio' })
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(db.sucursales[VENUE]).toBe(0)
    expect(quitadas()).toHaveLength(0)
  })

  it('dos veces ⇒ ya-no-estaba, sin otro log; y quien no tiene huella, igual', async () => {
    const p = { venueId: VENUE, staffVenueId: ANA, revision: `crev${ANA}`, quitadaPorStaffVenueId: null, por: 'dashboard' as const }
    expect(await quitarPlantillaDactilar(p)).toEqual({ quitada: true })
    expect(await quitarPlantillaDactilar(p)).toEqual({ quitada: false, motivo: 'ya-no-estaba' })
    expect(await quitarPlantillaDactilar({ ...p, staffVenueId: BETO })).toEqual({ quitada: false, motivo: 'ya-no-estaba' })
    expect(quitadas()).toHaveLength(1)
    expect(db.sucursales[VENUE]).toBe(1)
  })

  it('🔴 sin ficha de quien quita (dueña de la organización en el panel): la bitácora lleva a la persona del panel (revisión final, menor 3)', async () => {
    const r = await quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: null,
      actorStaffId: 'cstduena00000000000000000',
      por: 'dashboard',
    })
    expect(r).toEqual({ quitada: true })
    expect(quitadas()[0][0]).toMatchObject({ staffId: 'cstduena00000000000000000', data: { por: 'dashboard' } })
  })

  it('de otra sucursal no la toca', async () => {
    const r = await quitarPlantillaDactilar({
      venueId: OTRA,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: null,
      por: 'pos',
    })
    expect(r).toEqual({ quitada: false, motivo: 'ya-no-estaba' })
    expect(fila(ANA)!.quitadaAt).toBeNull()
  })

  it('toma su fila y luego la de la sucursal; un bloqueo cruzado ⇒ HUELLA_REINTENTA', async () => {
    const orden: string[] = []
    alTomarCandado = sql => orden.push(sql.match(/FROM "(\w+)"/)![1])
    await quitarPlantillaDactilar({ venueId: VENUE, staffVenueId: ANA, revision: 'crevvieja', quitadaPorStaffVenueId: null, por: 'pos' })
    expect(orden).toEqual(['PlantillaDactilar', 'DactilarDeLaSucursal'])

    alTomarCandado = () => {
      throw Object.assign(new Error('deadlock'), { code: '40P01' })
    }
    expect(
      await codigo(
        quitarPlantillaDactilar({ venueId: VENUE, staffVenueId: ANA, revision: `crev${ANA}`, quitadaPorStaffVenueId: null, por: 'pos' }),
      ),
    ).toBe('HUELLA_REINTENTA')
    expect(fila(ANA)!.quitadaAt).toBeNull()
  })
})

describe('🔴 quitar desde la caja: la caja se revisa DENTRO de la transacción (Codex código r3 #5)', () => {
  beforeEach(() => huellaGuardada(ANA))
  const desdeLaCaja = (extra: Partial<Parameters<typeof quitarPlantillaDactilar>[0]> = {}) =>
    quitarPlantillaDactilar({
      venueId: VENUE,
      staffVenueId: ANA,
      revision: `crev${ANA}`,
      quitadaPorStaffVenueId: GERENTE,
      por: 'pos',
      caja: { sesionId: SESION, secreto: SECRETO },
      ...extra,
    })
  const sinQuitar = () => {
    expect(fila(ANA)!.quitadaAt).toBeNull()
    expect(db.sucursales[VENUE]).toBe(0)
    expect(quitadas()).toHaveLength(0)
  }

  it('toma la sucursal, la sesión, la caja, la huella y la versión de la sucursal, en el orden único; y con la caja de siempre, quita', async () => {
    const orden: string[] = []
    alTomarCandado = sql => orden.push(sql.match(/FROM "(\w+)"/)![1])
    expect(await desdeLaCaja()).toEqual({ quitada: true })
    expect(orden).toEqual(['Venue', 'Session', 'Terminal', 'PlantillaDactilar', 'DactilarDeLaSucursal'])
    expect(fila(ANA)).toMatchObject({ quitadaPor: 'pos', quitadaPorStaffVenueId: GERENTE })
  })

  it('🔴 «Sacar aparato» terminado mientras el quitar esperaba: con su fila tomada ve la sesión cerrada ⇒ HUELLA_APARATO, no quita', async () => {
    alTomarCandado = sql => {
      if (sql.includes('FROM "Session"')) db.sesiones[SESION].revokedAt = new Date()
    }
    expect(await codigo(desdeLaCaja())).toBe('HUELLA_APARATO')
    sinQuitar()
  })

  it('🔴 caja retirada, o reactivada con otro secreto, mientras el quitar esperaba ⇒ HUELLA_APARATO, no quita', async () => {
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) db.terminales[0].status = 'RETIRED'
    }
    expect(await codigo(desdeLaCaja())).toBe('HUELLA_APARATO')
    sinQuitar()
    db.terminales[0].status = 'ACTIVE'
    alTomarCandado = sql => {
      if (sql.includes('FROM "Terminal"')) db.terminales[0].dactilarSecretoHash = hashDe('otro-secreto-de-otra-activacion')
    }
    expect(await codigo(desdeLaCaja())).toBe('HUELLA_APARATO')
    sinQuitar()
  })

  it('sin sesión, sin el secreto o con otro ⇒ HUELLA_APARATO antes de tocar nada', async () => {
    for (const caja of [
      { sesionId: null, secreto: SECRETO },
      { sesionId: SESION, secreto: null },
      { sesionId: SESION, secreto: SECRETO_OTRA },
    ]) {
      expect(await codigo(desdeLaCaja({ caja }))).toBe('HUELLA_APARATO')
    }
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    sinQuitar()
  })

  it('el panel y el MCP (sin caja) siguen igual: sin sesión ni caja que revisar', async () => {
    const orden: string[] = []
    alTomarCandado = sql => orden.push(sql.match(/FROM "(\w+)"/)![1])
    expect(await desdeLaCaja({ caja: undefined, por: 'dashboard' })).toEqual({ quitada: true })
    expect(orden).toEqual(['PlantillaDactilar', 'DactilarDeLaSucursal'])
  })
})

describe('personas para registrar', () => {
  it('sin PIN en la respuesta, sólo activas, paginada (50) y con búsqueda en el servidor', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([
      {
        id: ANA,
        role: 'CASHIER',
        pin: '1111',
        staff: { firstName: 'Ana', lastName: 'López' },
        plantillaDactilar: { revision: 'crev1', quitadaAt: null },
      },
      {
        id: BETO,
        role: 'WAITER',
        pin: '2222',
        staff: { firstName: 'Beto', lastName: 'Lozano' },
        plantillaDactilar: { revision: 'crev2', quitadaAt: new Date() },
      },
    ])
    prismaMock.staffVenue.count.mockResolvedValue(120)

    const r = await personasParaRegistrar({ venueId: VENUE, sesionId: SESION, secreto: SECRETO, buscar: ' ana  lo ', pagina: 2 })

    expect(r).toEqual({
      personas: [
        { staffVenueId: ANA, nombre: 'Ana López', rol: 'CASHIER', tieneHuella: true, revision: 'crev1' },
        { staffVenueId: BETO, nombre: 'Beto Lozano', rol: 'WAITER', tieneHuella: false, revision: null },
      ],
      total: 120,
      pagina: 2,
    })
    expect(JSON.stringify(r)).not.toMatch(/1111|2222|pin/i)
    const consulta = prismaMock.staffVenue.findMany.mock.calls[0][0]
    expect(consulta).toMatchObject({ take: 50, skip: 50 })
    expect(consulta.select).not.toHaveProperty('pin')
    expect(consulta.where).toMatchObject({ venueId: VENUE, active: true, staff: { active: true } })
    expect(consulta.where.AND).toEqual([
      {
        OR: [
          { staff: { firstName: { contains: 'ana', mode: 'insensitive' } } },
          { staff: { lastName: { contains: 'ana', mode: 'insensitive' } } },
        ],
      },
      {
        OR: [
          { staff: { firstName: { contains: 'lo', mode: 'insensitive' } } },
          { staff: { lastName: { contains: 'lo', mode: 'insensitive' } } },
        ],
      },
    ])
    expect(prismaMock.staffVenue.count).toHaveBeenCalledWith({ where: consulta.where })
  })
})

describe('el texto del permiso', () => {
  it('lleva el negocio, la dirección de la sucursal y el aviso de privacidad (o a quién pedirlo)', async () => {
    const sinAviso = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    expect(sinAviso.texto).toContain('en las cajas de La Tienda, La Tienda guarda, con Avoqado')
    expect(sinAviso.texto).toContain('en las cajas de esta sucursal (Av. Uno 10, Querétaro, QRO).')
    expect(sinAviso.texto).toMatch(/Pídele el aviso de privacidad completo a tu gerente\.$/)

    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue({ id: 'caviso' })
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'La Tienda {aviso}', address: null, city: null, state: null, zipCode: null })
    const conAviso = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    expect(conAviso.texto).toContain('en las cajas de esta sucursal. Es voluntario')
    expect(conAviso.texto).toMatch(
      new RegExp(`Aviso de privacidad \\(versión caviso\\): https?://\\S+/api/v1/public/venues/${VENUE}/privacy-notice$`),
    )
    expect(conAviso.texto).toContain('La Tienda {aviso} guarda') // un nombre con llaves no se rellena
    expect(conAviso.sha256).toBe(crypto.createHash('sha256').update(conAviso.texto, 'utf8').digest('hex'))
    // La versión publicada es la ÚLTIMA (la que abre la liga), igual que el aviso público.
    expect(prismaMock.privacyNoticeVersion.findFirst).toHaveBeenLastCalledWith({
      where: { venueId: VENUE },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    })
  })

  it('🔴 publicar OTRA versión del aviso cambia el texto y su sha256 (Codex código r2 #3): la caja lo vuelve a mostrar', async () => {
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue({ id: 'caviso1' })
    const visto = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue({ id: 'caviso2' })
    const nuevo = await textoDelPermiso(VENUE, VERSION_VIGENTE_DEL_PERMISO)
    expect(nuevo.sha256).not.toBe(visto.sha256)
    expect(await codigo(revisar(ANA, { consentimientoSha256: visto.sha256 }))).toBe('HUELLA_PERMISO_CAMBIO')
    expect(await codigo(revisar(ANA, { consentimientoSha256: nuevo.sha256 }))).toBe('sin error')
  })
})
