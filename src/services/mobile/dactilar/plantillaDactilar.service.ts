/**
 * Huella en lugar del PIN (hz:45c542ef:D1), lado del SERVIDOR: activar el lector en una caja, empezar y guardar el alta, repartir la
 * lista a las cajas, la lista de personas y quitar una huella. Spec del workspace: `docs/superpowers/specs/2026-12-02-huella-en-
 * lugar-del-pin-design.md` §10.2 y §10.3.
 *
 * 🔴 Sólo el SERVIDOR escribe huellas; las cajas sólo copian lo que el SERVIDOR ya confirmó. Registrar y quitar piden internet.
 * 🔴 La plantilla y el PIN nunca van a un log ni a ActivityLog. La plantilla sólo sale en `huellasParaLaCaja`.
 * 🔴 Un solo orden de candados en todo el sistema (lo siguen también los disparadores de baja de la migración):
 *    Venue → Session → Terminal → Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal. Guardar los toma todos; repartir
 *    la sucursal, la sesión y la caja; quitar los dos últimos (y desde la caja, además la sucursal, la sesión y la caja, Codex
 *    código r3 #5). La sucursal va primero (`FOR KEY SHARE`, Codex código r1 #11):
 *    crear la plantilla comprueba su llave foránea a la sucursal, y quien toma la sucursal y luego la ficha (editar a la dueña
 *    desde el SUPERADMIN) se trababa en cruz con un alta que ya tenía la ficha. Borrar la sucursal se lleva sus cajas en cascada
 *    (sucursal → caja), por eso la caja va después. La sesión va antes que la caja (Codex código r2 #1): todo cierre de sesión
 *    escribe la sesión y, si toca la caja, después (`revokeSessionsForDevice`: sesión y luego el lector).
 *    Activar la caja va con el candado del aparato (el de «Sacar aparato», `tomarCandadoDelAparato`) y después la caja.
 * 🔴 Sólo las cajas activadas, de esa sucursal y no retiradas reciben huellas o registran (el aparato GUARDADO en la sesión,
 *    nunca el encabezado `X-Device-Id`, que lo escribe el cliente), sólo con una sesión de ESA sucursal (si no, HUELLA_SESION y
 *    no HUELLA_APARATO, Codex windows r2 #3: falla la sesión, no la caja, y la caja no debe borrar su secreto), y sólo si la caja
 *    manda el secreto que recibió al activarse (`X-Dactilar-Caja`; la base guarda su sha256 y se compara en tiempo constante). Guardar
 *    y repartir lo vuelven a comprobar DENTRO de su transacción, con la sesión y la fila de la caja tomadas (Codex código r1 #1 y
 *    #2, r2 #1); activar, con el candado del aparato.
 * 🔴 El secreto de la caja nunca va a un log, a ActivityLog ni a la base: sólo sale en la respuesta de activar.
 */
import crypto from 'crypto'
import cuid from 'cuid'
import { Prisma, StaffRole, TerminalStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { createTokenCipher } from '@/lib/token-encryption'
import { ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from '@/errors/AppError'
import { canAssignRole } from '@/lib/permissions'
import { logAction } from '@/services/dashboard/activity-log.service'
import { tomarCandadoDelAparato } from '@/services/auth/session.service'
import { staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { isDeadlockError, isSerializationFailure } from '@/utils/serializableRetry'
import { abrirLlave, sellarLlave, VIGENCIA_DE_LA_LLAVE_MS } from './llaveDeAlta'
import { textoDelPermiso } from './textosDelPermiso'
import { exigirRangoSobreMiembro } from '@/services/access/rangoEnLaSucursal'

export { VIGENCIA_DE_LA_LLAVE_MS }
export const FORMATO_DACTILAR = 'sourceafis-3.18.1-cbor'
export const TOPE_POR_SUCURSAL = 500
const BYTES_POR_TOMA = 37_500
const POR_PAGINA = 50

/** Textos de los rechazos (422). `{nombre}` = nombre de pila. */
export const TEXTOS_DE_HUELLA = {
  HUELLA_NO_DISPONIBLE: 'Por ahora no se pueden registrar huellas. Usa tu PIN.',
  HUELLA_APARATO: 'Esta caja no tiene activado el lector de huellas.',
  HUELLA_SESION: 'Tu sesión todavía es de otra sucursal. Intenta en un momento.',
  HUELLA_TU_MISMO: 'Pide a otro gerente que registre tu huella.',
  HUELLA_SIN_PIN: 'Esta persona no tiene PIN. Asígnale uno en el panel antes de registrar su huella.',
  HUELLA_PIN_DE_LA_PERSONA: 'Ese no es el PIN de {nombre}.',
  HUELLA_LLAVE: 'Se venció el registro. Empieza otra vez.',
  HUELLA_CAMBIO: 'La huella de {nombre} cambió mientras tanto. Empieza otra vez.',
  HUELLA_LISTA_VIEJA: 'La lista de huellas cambió.',
  HUELLA_TOPE: 'Esta sucursal ya tiene 500 huellas registradas.',
  HUELLA_FORMATO: 'Esta caja necesita actualizarse para registrar huellas.',
  HUELLA_AUTORIZO: 'Quien autorizó ya no puede registrar huellas. Pide otra autorización.',
  HUELLA_PIN_VIEJO: 'No pude usar tu huella: escribe tu PIN',
  HUELLA_PERMISO_CAMBIO: 'El aviso cambió. Léelo otra vez.',
  HUELLA_RANGO: 'No puedes quitar la huella de alguien con un rol mayor al tuyo.',
} as const
export type CodigoDeHuella = keyof typeof TEXTOS_DE_HUELLA

export const errorDeHuella = (code: CodigoDeHuella, nombre = '') =>
  new ValidationError(TEXTOS_DE_HUELLA[code].replace('{nombre}', nombre), code)

const cifrador = createTokenCipher('DACTILAR_PLANTILLA_KEY')

/** ¿Hay llave? Sin ella todo `/dactilar` contesta HUELLA_NO_DISPONIBLE y lo demás de la API sigue igual. */
export const dactilarDisponible = () => /^[0-9a-f]{64}$/i.test(process.env.DACTILAR_PLANTILLA_KEY ?? '')

/**
 * Un bloqueo cruzado (40P01), una falla de serialización o la transacción interactiva vencida (P2028): nada quedó escrito y
 * reintentar con lo mismo es seguro.
 */
async function reintentableComo503<T>(trabajo: () => Promise<T>, mensaje = 'No se pudo guardar. Intenta otra vez.'): Promise<T> {
  try {
    return await trabajo()
  } catch (e) {
    const vencida = (e as { code?: unknown } | null)?.code === 'P2028'
    if (vencida || isDeadlockError(e) || isSerializationFailure(e)) throw new ServiceUnavailableError(mensaje, 'HUELLA_REINTENTA')
    throw e
  }
}

const nombreCompleto = (s: { firstName: string; lastName: string }) => `${s.firstName} ${s.lastName}`.trim()

/** El secreto de la caja (`X-Dactilar-Caja`, revisión final #2): 32 bytes al azar; la base guarda sólo su sha256 (hex). */
const hashDelSecreto = (secreto: string) => crypto.createHash('sha256').update(secreto, 'utf8').digest()

/** ¿Es el secreto de esta caja? En tiempo constante: los dos lados son sha256 de 32 bytes. */
function secretoDeLaCaja(hashGuardado: string | null, secreto: string | null): boolean {
  if (!hashGuardado || !secreto) return false
  const guardado = Buffer.from(hashGuardado, 'hex')
  return guardado.length === 32 && crypto.timingSafeEqual(guardado, hashDelSecreto(secreto))
}

/**
 * La caja de la sesión. `secreto: null` sólo al activar (todavía no tiene uno, o lo perdió y por eso reactiva): todo lo demás pide
 * la caja activada y su secreto.
 */
async function leerCaja(venueId: string, sesionId: string | null, secreto: string | null, exigirActivada: boolean) {
  const sesion = sesionId
    ? await prisma.session.findUnique({
        where: { id: sesionId },
        select: { deviceId: true, revokedAt: true, staffId: true, venueId: true, venuesConLlave: true },
      })
    : null
  if (!sesion || sesion.revokedAt || !sesion.deviceId) throw errorDeHuella('HUELLA_APARATO')
  // Una sesión de ESTA sucursal (Codex código r1 #3): la misma regla del relevo por PIN (`switchUserByPin`). Una sesión que entró
  // por PIN en otra sucursal no recibe ni registra huellas de ésta aunque su aparato sea una caja activada aquí. Es HUELLA_SESION,
  // no HUELLA_APARATO (Codex windows r2 #3): la caja de ésta puede seguir activada y con su secreto (se cambió de sucursal sin
  // internet y la red volvió antes de renovar la sesión); WINDOWS lo toma como «ahora no» y no lo borra.
  if (sesion.venueId !== venueId && !sesion.venuesConLlave.includes(venueId)) throw errorDeHuella('HUELLA_SESION')
  const terminal = await cajaDelAparato(prisma, venueId, sesion.deviceId, exigirActivada ? { secreto } : null)
  return { terminalId: terminal.id, activadaAt: terminal.dactilarActivadaAt, sesionStaffId: sesion.staffId, deviceId: sesion.deviceId }
}

/**
 * La caja de ese aparato en esta sucursal: no retirada y, si se pide (`activada`), con el lector activado y su secreto. Si no,
 * HUELLA_APARATO (sin decir cuál de las tres faltó).
 */
async function cajaDelAparato(
  db: Prisma.TransactionClient,
  venueId: string,
  deviceUid: string,
  activada: { secreto: string | null } | null,
) {
  const terminal = await db.terminal.findUnique({
    where: { venueId_deviceUid: { venueId, deviceUid } },
    select: { id: true, status: true, dactilarActivadaAt: true, dactilarSecretoHash: true },
  })
  if (
    !terminal ||
    terminal.status === TerminalStatus.RETIRED ||
    (activada && (!terminal.dactilarActivadaAt || !secretoDeLaCaja(terminal.dactilarSecretoHash, activada.secreto)))
  ) {
    throw errorDeHuella('HUELLA_APARATO')
  }
  return terminal
}

/**
 * La sesión y la caja DENTRO de la transacción, en el orden único (Codex código r1 #2, r2 #1): la fila de la sesión `FOR SHARE`
 * (hasta el commit nadie la cierra: cambiar la contraseña, salir, «Sacar aparato») y luego la de la caja (nadie la retira, la
 * muda, le apaga el lector ni la reactiva con otro secreto). Si alguien lo hizo mientras la petición esperaba, aquí se ve.
 * La regla de la sucursal (HUELLA_SESION) no se repite aquí: `Session.venueId` nunca cambia y `venuesConLlave` sólo crece, así que
 * lo que `leerCaja` ya comprobó sigue valiendo.
 */
async function cajaBajoCandado(
  tx: Prisma.TransactionClient,
  venueId: string,
  sesionId: string,
  deviceUid: string,
  activada: { secreto: string | null } | null,
) {
  await tx.$queryRaw`SELECT "id" FROM "Session" WHERE "id" = ${sesionId} FOR SHARE`
  const sesion = await tx.session.findUnique({ where: { id: sesionId }, select: { revokedAt: true } })
  if (!sesion || sesion.revokedAt) throw errorDeHuella('HUELLA_APARATO')
  await tx.$queryRaw`SELECT "id" FROM "Terminal" WHERE "venueId" = ${venueId} AND "deviceUid" = ${deviceUid} FOR SHARE`
  return cajaDelAparato(tx, venueId, deviceUid, activada)
}

/**
 * La caja de esta sucursal donde corre la sesión: no retirada, con el lector activado y su secreto. Si no, HUELLA_APARATO; con una
 * sesión de otra sucursal, HUELLA_SESION.
 */
export async function cajaDeLaSucursal(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
}): Promise<{ terminalId: string }> {
  const { terminalId } = await leerCaja(p.venueId, p.sesionId, p.secreto, true)
  return { terminalId }
}

/**
 * ¿Quien autoriza (su ficha, de esta sucursal y activa) puede registrar huellas? Con `teams:update` EFECTIVO, el mismo cálculo de
 * `checkPermission` (también la dueña de la organización con una fila menor aquí). Sin ficha (`null`: la dueña de la organización
 * por su propia sesión), se revisa a la persona de la sesión.
 * 🔴 Con el cliente de la transacción de activar (Codex windows r2 #9): dentro de ella, otra conexión del pool podía no llegar.
 */
async function puedeAutorizar(db: Prisma.TransactionClient, venueId: string, autorizoStaffVenueId: string | null, sesionStaffId: string) {
  let staffId = sesionStaffId
  if (autorizoStaffVenueId) {
    const autorizo = await db.staffVenue.findUnique({
      where: { id: autorizoStaffVenueId },
      select: { staffId: true, venueId: true, active: true, staff: { select: { active: true } } },
    })
    if (!autorizo || autorizo.venueId !== venueId || !autorizo.active || !autorizo.staff.active) return false
    staffId = autorizo.staffId
  }
  return staffHasPermissionInVenue({ staffId, venueId, permission: 'teams:update' }, db)
}

/** Quién autoriza: el gerente de la autorización por PIN, o quien tiene la sesión (su ficha activa en esta sucursal). */
export async function quienAutoriza(p: { venueId: string; staffId: string; overrideAuthorizedBy?: string | null }): Promise<string | null> {
  if (p.overrideAuthorizedBy) return p.overrideAuthorizedBy
  const fila = await prisma.staffVenue.findFirst({
    where: { staffId: p.staffId, venueId: p.venueId, active: true, staff: { active: true } },
    select: { id: true },
  })
  return fila?.id ?? null
}

/**
 * ¿La petición trae una autorización de gerente VIVA para registrar huellas (sin gastarla)? Sólo para decidir si se puede comparar
 * el PIN de la persona antes de `checkPermission`: un encabezado inventado no abre esa puerta. Las mismas condiciones con que
 * `consumePermissionOverride` la gastaría después (de esta sucursal, `teams:update`, sin usar, sin llave de operación, vigente).
 */
export async function hayAutorizacionViva(p: { venueId: string; tokens: string[] }): Promise<boolean> {
  if (!p.tokens.length) return false
  const fila = await prisma.permissionOverride.findFirst({
    where: {
      token: { in: p.tokens.slice(0, 4) },
      venueId: p.venueId,
      permission: 'teams:update',
      consumedAt: null,
      operationKey: null,
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  })
  return !!fila
}

/**
 * Activa el lector en la caja de la sesión y le da su secreto (revisión final #2): 32 bytes al azar que la caja guarda y manda en
 * `X-Dactilar-Caja`; la base guarda sólo su sha256. Sale UNA vez, en esta respuesta. Activar otra vez (la respuesta se perdió, la
 * caja perdió su secreto) contesta la fecha de la primera activación con OTRO secreto: el anterior deja de servir.
 * 🔴 Quien autorizó (o la persona de la sesión) necesita `teams:update` efectivo (Codex código r2 #4), como al guardar un alta.
 * 🔴 Con el candado del aparato (el mismo de «Sacar aparato», Codex código r1 #1) y, ya con él, la sesión se vuelve a leer: si
 * «Sacar aparato» la cerró mientras esta petición esperaba, no se activa (escribir con la lectura de antes deshacía el «Sacar»).
 * Y ese permiso se revisa también ya con el candado, dentro de la transacción (Codex código r3 #2): quitarlo mientras la
 * activación esperaba la deja sin escribir.
 */
export async function activarCaja(p: {
  venueId: string
  sesionId: string | null
  autorizoStaffVenueId: string | null
}): Promise<{ activadaAt: string; secreto: string }> {
  const leida = await leerCaja(p.venueId, p.sesionId, null, false)
  const secreto = crypto.randomBytes(32).toString('base64url')
  const dactilarSecretoHash = hashDelSecreto(secreto).toString('hex')
  // Si la espera del candado vence la transacción (P2028), nada quedó escrito: 503 HUELLA_REINTENTA, como al guardar.
  const r = await reintentableComo503(() =>
    prisma.$transaction(async tx => {
      await tomarCandadoDelAparato(tx, leida.deviceId)
      const terminal = await cajaBajoCandado(tx, p.venueId, p.sesionId!, leida.deviceId, null)
      // El permiso de quien autorizó se revisa DESPUÉS de la espera (Codex código r3 #2): si se lo quitaron mientras esta
      // activación esperaba el candado, no se escribe nada ni se entrega un secreto. Son lecturas sin candado (no cambian el orden)
      // y van con la conexión de esta transacción (Codex windows r2 #9): no se espera otra del pool con los candados tomados.
      if (!(await puedeAutorizar(tx, p.venueId, p.autorizoStaffVenueId, leida.sesionStaffId))) throw errorDeHuella('HUELLA_AUTORIZO')
      const otraVez = !!terminal.dactilarActivadaAt
      const activadaAt = terminal.dactilarActivadaAt ?? new Date()
      await tx.terminal.update({
        where: { id: terminal.id, venueId: p.venueId },
        data: otraVez
          ? { dactilarSecretoHash }
          : { dactilarActivadaAt: activadaAt, dactilarActivadaPorStaffVenueId: p.autorizoStaffVenueId, dactilarSecretoHash },
      })
      return { activadaAt, terminalId: terminal.id, otraVez }
    }),
  )
  void logAction({
    action: 'DACTILAR_CAJA_ACTIVADA',
    entity: 'Terminal',
    entityId: r.terminalId,
    staffId: leida.sesionStaffId,
    venueId: p.venueId,
    data: { autorizoStaffVenueId: p.autorizoStaffVenueId, otraVez: r.otraVez }, // nunca el secreto
  })
  return { activadaAt: r.activadaAt.toISOString(), secreto }
}

/** La persona a registrar: de esta sucursal, activa y con su persona activa. Si no, 404. */
async function personaDeLaSucursal(venueId: string, staffVenueId: string) {
  const persona = await prisma.staffVenue.findFirst({
    where: { id: staffVenueId, venueId, active: true, staff: { active: true } },
    select: { id: true, staffId: true, pin: true, staff: { select: { firstName: true } } },
  })
  if (!persona) throw new NotFoundError('No encontramos a esa persona en esta sucursal.')
  return persona
}

/**
 * Lo que se revisa ANTES de gastar la autorización del gerente (middleware de la ruta), y sólo aquí: la caja, que el aviso que la
 * persona vio siga siendo el vigente, que la persona sea de esta sucursal y esté activa, que tenga PIN y que el PIN tecleado sea
 * el suyo. 🔴 El PIN se compara UNA vez (Codex código r1 #6): `empezarAlta` corre ya con la autorización gastada y no lo repite.
 * 🔴 El aviso (Codex código r1 #4): la caja manda el sha256 del texto que mostró (`GET …/permiso`); si el texto vigente ya es otro
 * (el dueño publicó el aviso de privacidad o corrigió la dirección mientras la persona leía), HUELLA_PERMISO_CAMBIO y la caja lo
 * vuelve a mostrar. Así la constancia guarda el texto que la persona vio, no uno armado después: devuelve ese texto para que la
 * ruta lo pase a `empezarAlta` (revisión final #3).
 */
export async function revisarPersonaDelAlta(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  staffVenueId: string
  pinDeLaPersona: string
  consentimientoVersion: string
  consentimientoSha256: string
}) {
  const { terminalId } = await cajaDeLaSucursal(p)
  const { texto, sha256 } = await textoDelPermiso(p.venueId, p.consentimientoVersion)
  if (sha256 !== p.consentimientoSha256) throw errorDeHuella('HUELLA_PERMISO_CAMBIO')
  const persona = await personaDeLaSucursal(p.venueId, p.staffVenueId)
  if (!persona.pin) throw errorDeHuella('HUELLA_SIN_PIN')
  if (persona.pin !== p.pinDeLaPersona) throw errorDeHuella('HUELLA_PIN_DE_LA_PERSONA', persona.staff.firstName)
  return { terminalId, persona, texto }
}

/**
 * Empezar el alta, ya con la autorización gastada (`checkPermission('teams:update')`) y la persona, su PIN y el aviso revisados
 * (`revisarPersonaDelAlta`): sella la llave de 3 min con la persona, quién autorizó, la caja y su activación, el texto aceptado
 * (el que la revisión comparó contra el sha256 de la caja, y ese sha256) y el número de cambio de su huella en este momento. No
 * escribe nada. Un texto que no es el de ese sha256 ⇒ HUELLA_PERMISO_CAMBIO: la constancia nunca junta un texto con otro hash.
 */
export async function empezarAlta(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  autorizoStaffVenueId: string | null
  staffVenueId: string
  consentimientoVersion: string
  consentimientoSha256: string
  consentimientoTexto: string
}): Promise<{ llave: string; revision: string; venceAt: string; version: number }> {
  const caja = await leerCaja(p.venueId, p.sesionId, p.secreto, true)
  if (crypto.createHash('sha256').update(p.consentimientoTexto, 'utf8').digest('hex') !== p.consentimientoSha256) {
    throw errorDeHuella('HUELLA_PERMISO_CAMBIO')
  }
  await personaDeLaSucursal(p.venueId, p.staffVenueId)
  if (p.autorizoStaffVenueId === p.staffVenueId) throw errorDeHuella('HUELLA_TU_MISMO')
  if (!p.autorizoStaffVenueId) throw errorDeHuella('HUELLA_AUTORIZO')
  const fila = await prisma.plantillaDactilar.findUnique({ where: { staffVenueId: p.staffVenueId }, select: { cambio: true } })
  const sucursal = await prisma.dactilarDeLaSucursal.findUnique({ where: { venueId: p.venueId }, select: { version: true } })

  const revision = cuid()
  const venceAt = Date.now() + VIGENCIA_DE_LA_LLAVE_MS
  const llave = sellarLlave({
    tipo: 'alta-dactilar',
    venueId: p.venueId,
    terminalId: caja.terminalId,
    cajaActivadaAt: caja.activadaAt!.getTime(), // `leerCaja(…, true)` ya exigió la activación
    staffVenueId: p.staffVenueId,
    revision,
    cambioAlEmpezar: fila?.cambio ?? 0,
    autorizoStaffVenueId: p.autorizoStaffVenueId,
    consentimientoVersion: p.consentimientoVersion,
    consentimientoSha256: p.consentimientoSha256,
    consentimientoTexto: p.consentimientoTexto,
    venceAt,
  })
  return { llave, revision, venceAt: new Date(venceAt).toISOString(), version: sucursal?.version ?? 0 }
}

/**
 * Guardar el alta con la llave. Reintentar con la misma llave es seguro: si su alta sigue vigente contesta lo guardado (sin
 * escribir); si alguien la quitó o la registró otra vez, HUELLA_CAMBIO. Si la lista de la sucursal cambió desde la que la caja
 * comparó, HUELLA_LISTA_VIEJA (la caja baja la lista, compara sola y reintenta).
 * 🔴 El permiso de quien autorizó se decide DENTRO de la transacción, ya con todos sus candados (Codex windows r1 #6): quitado
 * mientras el guardado esperaba ⇒ HUELLA_AUTORIZO.
 */
export async function guardarAlta(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  llave: string
  formato: string
  plantillas: string[]
  versionComparada: number
}): Promise<{ staffVenueId: string; staffId: string; revision: string; cambio: number; version: number; yaEstaba: boolean }> {
  const llave = abrirLlave(p.llave, Date.now())
  if (!llave || llave.venueId !== p.venueId) throw errorDeHuella('HUELLA_LLAVE')
  const caja = await leerCaja(p.venueId, p.sesionId, p.secreto, true)
  if (caja.terminalId !== llave.terminalId) throw errorDeHuella('HUELLA_LLAVE')
  if (p.formato !== FORMATO_DACTILAR) throw errorDeHuella('HUELLA_FORMATO')
  const tomas = p.plantillas.map(b => Buffer.from(b, 'base64'))
  if (tomas.length === 0 || tomas.some(t => t.length < 1 || t.length > BYTES_POR_TOMA || t[0] < 0xa0 || t[0] > 0xbf)) {
    throw errorDeHuella('HUELLA_FORMATO') // cada toma es un mapa CBOR (primer byte 0xA0–0xBF)
  }
  const plantillasCifradas = cifrador.encrypt(JSON.stringify(p.plantillas))

  const r = await reintentableComo503(() =>
    prisma.$transaction(async tx => {
      // El orden único (ver arriba): la sucursal, la sesión, la caja, la persona, su ficha, su huella y la versión de la sucursal.
      await tx.$queryRaw`SELECT 1 FROM "Venue" WHERE "id" = ${p.venueId} FOR KEY SHARE`
      // La sesión y la caja otra vez, con sus filas tomadas: sesión cerrada, caja retirada, mudada, con el lector apagado o con
      // otro secreto mientras esto esperaba ⇒ HUELLA_APARATO; otra caja, o la misma con otra activación ⇒ la llave ya no vale.
      const terminal = await cajaBajoCandado(tx, p.venueId, p.sesionId!, caja.deviceId, { secreto: p.secreto })
      if (terminal.id !== llave.terminalId || terminal.dactilarActivadaAt!.getTime() !== llave.cajaActivadaAt) {
        throw errorDeHuella('HUELLA_LLAVE')
      }
      await tx.$queryRaw`SELECT s."id" FROM "Staff" s JOIN "StaffVenue" sv ON sv."staffId" = s."id" WHERE sv."id" = ${llave.staffVenueId} FOR SHARE OF s`
      await tx.$queryRaw`SELECT "id" FROM "StaffVenue" WHERE "id" = ${llave.staffVenueId} FOR SHARE`
      const persona = await tx.staffVenue.findUnique({
        where: { id: llave.staffVenueId },
        select: { venueId: true, active: true, staffId: true, staff: { select: { active: true, firstName: true } } },
      })
      if (!persona || persona.venueId !== p.venueId || !persona.active || !persona.staff.active) {
        throw new NotFoundError('No encontramos a esa persona en esta sucursal.')
      }
      await tx.$queryRaw`SELECT "id" FROM "PlantillaDactilar" WHERE "staffVenueId" = ${llave.staffVenueId} FOR UPDATE`
      await tx.$executeRaw`INSERT INTO "DactilarDeLaSucursal" ("venueId", "version") VALUES (${p.venueId}, 0) ON CONFLICT ("venueId") DO NOTHING`
      const [{ version }] = await tx.$queryRaw<
        { version: number }[]
      >`SELECT "version" FROM "DactilarDeLaSucursal" WHERE "venueId" = ${p.venueId} FOR UPDATE`

      const fila = await tx.plantillaDactilar.findUnique({
        where: { staffVenueId: llave.staffVenueId },
        select: { revision: true, cambio: true, quitadaAt: true },
      })
      const nombre = persona.staff.firstName
      if (fila?.revision === llave.revision) {
        if (fila.quitadaAt) throw errorDeHuella('HUELLA_CAMBIO', nombre)
        return { staffId: persona.staffId, cambio: fila.cambio, version, plantillaId: null } // ya estaba guardada con esta llave
      }
      if (Date.now() >= llave.venceAt) throw errorDeHuella('HUELLA_LLAVE') // venció mientras esperaba el candado
      if ((fila?.cambio ?? 0) !== llave.cambioAlEmpezar) throw errorDeHuella('HUELLA_CAMBIO', nombre)
      if (version !== p.versionComparada) throw errorDeHuella('HUELLA_LISTA_VIEJA')
      // Quien autorizó, DESPUÉS de todos los candados y con la conexión de esta transacción (Codex windows r1 #6): si el DUEÑO le
      // quitó `teams:update` (o lo dieron de baja) mientras el guardado esperaba su turno, aquí ya se ve y no se guarda. Son
      // lecturas sin candado (no cambian el orden único); de aquí al commit ya no se espera a nadie.
      const autorizo = await tx.staffVenue.findUnique({
        where: { id: llave.autorizoStaffVenueId },
        select: { staffId: true, venueId: true, active: true, staff: { select: { active: true, firstName: true, lastName: true } } },
      })
      if (
        !autorizo ||
        autorizo.venueId !== p.venueId ||
        !autorizo.active ||
        !autorizo.staff.active ||
        !(await staffHasPermissionInVenue({ staffId: autorizo.staffId, venueId: p.venueId, permission: 'teams:update' }, tx))
      ) {
        throw errorDeHuella('HUELLA_AUTORIZO')
      }
      const otras = await tx.plantillaDactilar.count({
        where: { venueId: p.venueId, quitadaAt: null, staffVenueId: { not: llave.staffVenueId } },
      })
      if (otras >= TOPE_POR_SUCURSAL) throw errorDeHuella('HUELLA_TOPE')

      const datos = {
        staffId: persona.staffId,
        revision: llave.revision,
        formato: p.formato,
        plantillasCifradas,
        registradaAt: new Date(),
        registradaPorStaffVenueId: llave.autorizoStaffVenueId,
        registradaPorNombre: nombreCompleto(autorizo.staff),
        consentimientoVersion: llave.consentimientoVersion,
        consentimientoSha256: llave.consentimientoSha256,
        consentimientoTexto: llave.consentimientoTexto,
        aceptadaConPinAt: new Date(llave.venceAt - VIGENCIA_DE_LA_LLAVE_MS),
        registradaEnTerminalId: llave.terminalId,
        quitadaAt: null,
        quitadaPor: null,
        quitadaPorStaffVenueId: null,
      }
      const guardada = await tx.plantillaDactilar.upsert({
        where: { staffVenueId: llave.staffVenueId },
        create: { ...datos, venueId: p.venueId, staffVenueId: llave.staffVenueId, cambio: 1 },
        update: { ...datos, cambio: { increment: 1 } },
        select: { id: true, cambio: true },
      })
      const sucursal = await tx.dactilarDeLaSucursal.update({
        where: { venueId: p.venueId },
        data: { version: { increment: 1 } },
        select: { version: true },
      })
      return { staffId: persona.staffId, cambio: guardada.cambio, version: sucursal.version, plantillaId: guardada.id }
    }),
  )

  if (r.plantillaId) {
    void logAction({
      action: 'DACTILAR_REGISTRADA',
      entity: 'PlantillaDactilar',
      entityId: r.plantillaId,
      staffId: caja.sesionStaffId,
      venueId: p.venueId,
      data: {
        staffVenueId: llave.staffVenueId,
        revision: llave.revision,
        autorizoStaffVenueId: llave.autorizoStaffVenueId,
        consentimientoVersion: llave.consentimientoVersion,
      },
    })
  }
  return {
    staffVenueId: llave.staffVenueId,
    staffId: r.staffId,
    revision: llave.revision,
    cambio: r.cambio,
    version: r.version,
    yaEstaba: !r.plantillaId,
  }
}

export type HuellaDeLaSucursal = {
  staffVenueId: string
  staffId: string
  nombre: string
  rol: string
  revision: string
  formato: string
  plantillas: string[]
}

type ListaParaLaCaja = { version: number; sinCambios: true } | { version: number; total: number; huellas: HuellaDeLaSucursal[] }

/** La lista de la sucursal para la caja. Con la versión que ya tiene, «sin cambios» (unos bytes, sin descifrar nada). */
export async function huellasParaLaCaja(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  version?: number
}): Promise<ListaParaLaCaja> {
  const { deviceId } = await leerCaja(p.venueId, p.sesionId, p.secreto, true)
  // Versión y lista de la MISMA foto: una caja nunca guarda una versión con una lista de otra. En REPEATABLE READ, tomar la fila
  // de la sesión o de la caja mientras otra transacción la cambia (cierra la sesión; retira, muda o reactiva la caja, le apaga el
  // lector, o sólo su latido) termina en 40001 al soltarse: se repite, y la vuelta siguiente ya la ve como quedó. Tope de 3
  // vueltas; un 40001 en las tres, un bloqueo cruzado o la transacción vencida ⇒ 503 HUELLA_REINTENTA (revisión final, menor 2).
  return reintentableComo503(async () => {
    for (let vuelta = 1; ; vuelta++) {
      try {
        return await repartir({ ...p, sesionId: p.sesionId! }, deviceId)
      } catch (e) {
        if (vuelta >= 3 || !isSerializationFailure(e)) throw e
      }
    }
  }, 'No se pudo bajar la lista de huellas. Intenta otra vez.')
}

function repartir(
  p: { venueId: string; sesionId: string; secreto: string | null; version?: number },
  deviceId: string,
): Promise<ListaParaLaCaja> {
  return prisma.$transaction(
    async tx => {
      // El orden único: la sucursal, y la sesión y la caja otra vez, con sus filas tomadas (Codex código r1 #2, r2 #1): sesión
      // cerrada, o caja retirada, mudada o reactivada mientras esto esperaba ⇒ no recibe la lista.
      await tx.$queryRaw`SELECT 1 FROM "Venue" WHERE "id" = ${p.venueId} FOR KEY SHARE`
      await cajaBajoCandado(tx, p.venueId, p.sesionId, deviceId, { secreto: p.secreto })
      const version = (await tx.dactilarDeLaSucursal.findUnique({ where: { venueId: p.venueId }, select: { version: true } }))?.version ?? 0
      if (p.version === version) return { version, sinCambios: true as const }
      // Sólo las que tienen plantilla (revisión final, menor 1): una vigente sin plantilla no debería existir, y si existe no se
      // pide ni se cuenta.
      const where: Prisma.PlantillaDactilarWhereInput = {
        venueId: p.venueId,
        quitadaAt: null,
        plantillasCifradas: { not: null },
        staffVenue: { active: true, staff: { active: true } },
      }
      const filas = await tx.plantillaDactilar.findMany({
        where,
        orderBy: { staffVenueId: 'asc' },
        take: TOPE_POR_SUCURSAL + 1,
        select: {
          staffVenueId: true,
          staffId: true,
          revision: true,
          formato: true,
          plantillasCifradas: true,
          staffVenue: { select: { role: true, staff: { select: { firstName: true, lastName: true } } } },
        },
      })
      const contadas = await tx.plantillaDactilar.count({ where })
      // El tope del alta lo hace imposible; si pasa, se ve en el log y la caja recibe las primeras 500 con el total real.
      if (filas.length > TOPE_POR_SUCURSAL)
        logger.error('🚨 [DACTILAR] Más huellas vigentes que el tope en una sucursal', { total: contadas })
      // Una plantilla que no se descifra (dañada, otra llave) se salta: si tronara, ninguna caja volvería a bajar la lista. Se ve
      // en el log, sólo con ids. 🔴 Pero `total` la CUENTA (Codex código r3 #4): así `total != huellas.length` y la caja no sella una
      // lista incompleta como si estuviera al día; al arreglar la llave, su versión vieja pide la lista otra vez.
      const huellas = filas.slice(0, TOPE_POR_SUCURSAL).flatMap(f => {
        let plantillas: string[]
        try {
          plantillas = JSON.parse(cifrador.decrypt(Buffer.from(f.plantillasCifradas!))) as string[]
        } catch {
          logger.error('🚨 [DACTILAR] Una plantilla no se pudo descifrar: no se reparte', {
            venueId: p.venueId,
            staffVenueId: f.staffVenueId,
          })
          return []
        }
        return [
          {
            staffVenueId: f.staffVenueId,
            staffId: f.staffId,
            nombre: nombreCompleto(f.staffVenue.staff),
            rol: f.staffVenue.role,
            revision: f.revision,
            formato: f.formato ?? FORMATO_DACTILAR,
            plantillas,
          },
        ]
      })
      return { version, total: contadas, huellas }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}

/** Las personas activas de la sucursal para elegir a quién registrar: 50 por página, búsqueda por nombre en el SERVIDOR, sin PIN. */
export async function personasParaRegistrar(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  buscar?: string
  pagina?: number
}): Promise<{
  personas: Array<{ staffVenueId: string; nombre: string; rol: string; tieneHuella: boolean; revision: string | null }>
  total: number
  pagina: number
}> {
  await cajaDeLaSucursal(p)
  const pagina = Math.max(1, Math.floor(p.pagina ?? 1))
  const palabras = (p.buscar ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5)
  const where: Prisma.StaffVenueWhereInput = {
    venueId: p.venueId,
    active: true,
    staff: { active: true },
    ...(palabras.length
      ? {
          AND: palabras.map(w => ({
            OR: [
              { staff: { firstName: { contains: w, mode: 'insensitive' as const } } },
              { staff: { lastName: { contains: w, mode: 'insensitive' as const } } },
            ],
          })),
        }
      : {}),
  }
  const filas = await prisma.staffVenue.findMany({
    where,
    orderBy: [{ staff: { firstName: 'asc' } }, { staff: { lastName: 'asc' } }, { id: 'asc' }],
    skip: (pagina - 1) * POR_PAGINA,
    take: POR_PAGINA,
    select: {
      id: true,
      role: true,
      staff: { select: { firstName: true, lastName: true } },
      plantillaDactilar: { select: { revision: true, quitadaAt: true } },
    },
  })
  const total = await prisma.staffVenue.count({ where })
  return {
    personas: filas.map(f => {
      const vigente = f.plantillaDactilar && !f.plantillaDactilar.quitadaAt ? f.plantillaDactilar : null
      return {
        staffVenueId: f.id,
        nombre: nombreCompleto(f.staff),
        rol: f.role,
        tieneHuella: !!vigente,
        revision: vigente?.revision ?? null,
      }
    }),
    total,
    pagina,
  }
}

/**
 * Quitar la huella vista (`revision`): deja la constancia sin plantilla, sube su `cambio` y la versión de la sucursal. Nunca pinta
 * «quitada» si no se quitó: `cambio` si hay otra más nueva, `ya-no-estaba` si ya no había. La usan la caja, el DASHBOARD y el MCP.
 */
export async function quitarPlantillaDactilar(p: {
  venueId: string
  staffVenueId: string
  revision: string
  quitadaPorStaffVenueId: string | null
  /** Quien está en el panel o en la caja: la bitácora lo nombra si no tiene ficha en la sucursal (dueña de la organización). */
  actorStaffId?: string | null
  /**
   * Sólo al quitar DESDE LA CAJA: su sesión y su secreto. La caja se revisa dentro de la transacción, con la sesión y su fila
   * tomadas (Codex código r3 #5): «Sacar aparato», retirarla o reactivarla mientras esto esperaba ⇒ HUELLA_APARATO y no se quita.
   */
  caja?: { sesionId: string | null; secreto: string | null }
  /** El rol, en esta sucursal, de quien quita (el gerente que autorizó en la caja). A alguien de rango mayor no (hz:4f44541a:D3). */
  rolDeQuienQuita?: StaffRole | null
  por: 'pos' | 'dashboard' | 'mcp'
}): Promise<{ quitada: true } | { quitada: false; motivo: 'ya-no-estaba' | 'cambio' }> {
  try {
    await exigirRangoSobreMiembro(p.venueId, p.staffVenueId, p.rolDeQuienQuita, p.actorStaffId)
  } catch (e) {
    // Desde la caja, 422 con su texto (hz:abdd85a0:D5): la WINDOWS ya instalada pinta un 403 propio como «La autorización venció…»
    // y el gerente pedía otra autorización que también se negaba. El PERMISSION_DENIED ya quedó (lo escribe antes de lanzar). Sólo
    // si el rol que la caja ENSEÑA de esa persona ya lo explica: si lo explica un cargo que la caja no enseña (dueña de la
    // organización, superadmin en otra sucursal), sigue el 403 de antes para no delatarlo (Codex d5 r1 y r2).
    if (p.por === 'pos' && p.rolDeQuienQuita && e instanceof ForbiddenError) {
      // Si esta lectura falla, el 403 de antes (nunca un 500 que la caja pinta como «Sin conexión»; Codex d5 r3 #3).
      const ficha = await prisma.staffVenue
        .findFirst({ where: { id: p.staffVenueId, venueId: p.venueId }, select: { role: true } })
        .catch(() => null)
      if (ficha && !canAssignRole(p.rolDeQuienQuita, ficha.role)) throw errorDeHuella('HUELLA_RANGO')
    }
    throw e
  }
  // Antes de la transacción, para no abrirla a quien ni es una caja activada; el candado de verdad va dentro.
  const caja = p.caja ? await leerCaja(p.venueId, p.caja.sesionId, p.caja.secreto, true) : null
  const quien = p.quitadaPorStaffVenueId
    ? await prisma.staffVenue.findUnique({ where: { id: p.quitadaPorStaffVenueId }, select: { staffId: true } })
    : null

  const r = await reintentableComo503(() =>
    prisma.$transaction(async tx => {
      if (p.caja && caja) {
        // El orden único: la sucursal, la sesión y la caja primero; luego la huella y la versión.
        await tx.$queryRaw`SELECT 1 FROM "Venue" WHERE "id" = ${p.venueId} FOR KEY SHARE`
        await cajaBajoCandado(tx, p.venueId, p.caja.sesionId!, caja.deviceId, { secreto: p.caja.secreto })
      }
      await tx.$queryRaw`SELECT "id" FROM "PlantillaDactilar" WHERE "staffVenueId" = ${p.staffVenueId} AND "venueId" = ${p.venueId} FOR UPDATE`
      await tx.$executeRaw`INSERT INTO "DactilarDeLaSucursal" ("venueId", "version") VALUES (${p.venueId}, 0) ON CONFLICT ("venueId") DO NOTHING`
      await tx.$queryRaw`SELECT "version" FROM "DactilarDeLaSucursal" WHERE "venueId" = ${p.venueId} FOR UPDATE`
      const fila = await tx.plantillaDactilar.findFirst({
        where: { staffVenueId: p.staffVenueId, venueId: p.venueId },
        select: { id: true, revision: true, quitadaAt: true },
      })
      if (!fila || fila.quitadaAt) return { quitada: false as const, motivo: 'ya-no-estaba' as const }
      if (fila.revision !== p.revision) return { quitada: false as const, motivo: 'cambio' as const }
      await tx.plantillaDactilar.update({
        where: { id: fila.id },
        data: {
          plantillasCifradas: null,
          formato: null,
          quitadaAt: new Date(),
          quitadaPor: p.por,
          quitadaPorStaffVenueId: p.quitadaPorStaffVenueId,
          cambio: { increment: 1 },
        },
      })
      await tx.dactilarDeLaSucursal.update({ where: { venueId: p.venueId }, data: { version: { increment: 1 } } })
      return { quitada: true as const, plantillaId: fila.id }
    }),
  )
  if (!r.quitada) return r
  void logAction({
    action: 'DACTILAR_QUITADA',
    entity: 'PlantillaDactilar',
    entityId: r.plantillaId,
    staffId: quien?.staffId ?? p.actorStaffId ?? null,
    venueId: p.venueId,
    data: { staffVenueId: p.staffVenueId, revision: p.revision, por: p.por },
  })
  return { quitada: true }
}

/** El texto del permiso para mostrarlo en la caja, de una persona de la sucursal (sin su PIN), con su sha256. */
export async function permisoParaLaCaja(p: {
  venueId: string
  sesionId: string | null
  secreto: string | null
  staffVenueId: string
  version: string
}) {
  await cajaDeLaSucursal(p)
  const persona = await prisma.staffVenue.findFirst({
    where: { id: p.staffVenueId, venueId: p.venueId, active: true, staff: { active: true } },
    select: { id: true },
  })
  if (!persona) throw new NotFoundError('No encontramos a esa persona en esta sucursal.')
  const { texto, sha256 } = await textoDelPermiso(p.venueId, p.version)
  // La caja manda este sha256 al empezar el alta: así se sabe que la persona aceptó ESTE texto (Codex código r1 #4).
  return { version: p.version, texto, sha256 }
}
