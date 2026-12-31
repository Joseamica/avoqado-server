// src/services/mobile/switch-user.mobile.service.ts

/**
 * Cambiar de usuario por PIN en el POS móvil.
 *
 * Lo que pidió el founder (2026-08-29), textual: *«en lugar de que tenga que cerrar sesión, poner
 * su mail y contraseña nuevamente para cambiar el usuario —sin quitar eso de cerrar sesión— que
 * esté un nuevo apartado cambiar usuario y salga el pinpad»*, y **«es como un logout login pero
 * con pin»**.
 *
 * 🔑 Esa última frase es el contrato de este archivo: la respuesta tiene **la misma forma que el
 * login** (`accessToken`, `refreshToken`, `staff` con sus venues). El cliente reusa su mismo
 * camino de guardado y refresca la UI entera con los permisos nuevos. Si la forma difiriera, cada
 * app tendría que escribir un SEGUNDO camino — y ahí es donde aparece la pantalla que se queda
 * con los permisos del anterior.
 *
 * 🔴 Lo que hace segura esta operación NO es el PIN: son 4 a 10 dígitos. Es que el PIN sólo se
 * acepta **encima de una sesión ya viva en ese aparato**, y esa sesión nació de un login con
 * correo y contraseña. En una tablet donde nadie entró nunca, no hay sesión sobre la cual operar
 * y esto no existe como puerta de entrada.
 *
 * Y el matiz que define el riesgo real, para quien venga a endurecer esto: **cambiar de usuario ya
 * se puede hacer hoy** cerrando sesión y volviendo a entrar con contraseña. Esto no abre una
 * puerta nueva — cambia la llave de esa puerta, de contraseña a PIN, en un aparato de confianza.
 *
 * NO confundir con el selector «Vendiendo: X» de la pantalla de cobro: ése atribuye la venta a un
 * vendedor, no da permisos, es libre y **sigue siendo libre** (decisión del founder: cambiar de
 * vendedor rápido no puede pedir PIN). Son dos velocidades a propósito.
 */
import { AuthMethod, Prisma } from '@prisma/client'

import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { AuthenticationError, ForbiddenError, ValidationError } from '../../errors/AppError'
import { OPERATIONAL_VENUE_STATUSES, venueStatusMessage } from '../../lib/venueStatus.constants'
import { ALTA_DEL_ASISTENTE, ALTA_SIN_TERMINAR, altaSinTerminar } from './altaSinTerminar'
import { createSession, MOTIVO_RELEVO, revokeSession, tomarCandadoDelAparato } from '@/services/auth/session.service'
import { invalidateSession } from '@/services/auth/sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'
import { issueGrant } from '@/services/auth/refreshGrant.service'
import { refreshGrantExpiry } from './auth.mobile.service'
import { marcaDeCostos } from '../../lib/costosOcultos'
import { resolveStaffVenuePermissions } from '../../lib/resolveEffectivePermissions'
import { SELECT_FILA_DE_ROL } from '../../lib/permisosDelRol'
import { getRoleDisplayNamesForVenues } from '../dashboard/venueRoleConfig.dashboard.service'
import * as jwtService from '../../jwt.service'
import { firmarCredencialDeRelevo, leerCredencialDeRelevo } from '../../security'
import { logAction } from '../dashboard/activity-log.service'
import { ParaLaHuella, revisarPinDeLaHuella } from './dactilar/pinDeLaHuella'
import { versionAlMenos } from '../dashboard/receiptLayout/readiness.service'
import crypto from 'crypto'

/**
 * 🔴 UN SOLO mensaje para PIN inexistente, persona dada de baja, acceso desactivado y negocio no
 * operativo. Si el error distingue, el aparato se convierte en un buscador de PINes válidos: con
 * 10,000 combinaciones, un mensaje que dijera "ese PIN existe pero la persona está inactiva" es
 * media respuesta regalada.
 */
const ERROR_GENERICO = 'PIN incorrecto'

/**
 * El «PIN rechazado» de la búsqueda (no la sesión): mismo 401 y mismo texto de siempre para `switch-user`. Existe sólo para que
 * el destape del bloqueo de pantalla (`screenUnlock.mobile.service.ts`) lo distinga de una sesión muerta y lo conteste 422.
 */
export class PinIncorrectoError extends AuthenticationError {
  constructor() {
    super(ERROR_GENERICO)
  }
}

/** hz:45c542ef:D4 · 422 y no 401: la sesión de la caja sigue viva; lo que ya no vale es lo que guardaba de esa persona. */
function credencialYaNoVale(venueId: string) {
  logger.warn(`🔐 [SWITCH-USER] Credencial rechazada | venue=${venueId}`)
  return new ValidationError('Escribe tu PIN para entrar.', 'CREDENCIAL_YA_NO_VALE')
}

export interface SwitchUserParams {
  venueId: string
  /** Lo que se tecleó. Va éste o `credencial`, nunca los dos. */
  pin?: string | null
  /** hz:45c542ef:D4 · en lugar del PIN: la credencial que ESTE aparato guardó de alguien que ya había entrado aquí con su PIN. La caja la
   *  manda al volver la red, cuando esa persona entró sin internet. Si ya no vale: 422 `CREDENCIAL_YA_NO_VALE`. */
  credencial?: string | null
  /** hz:45c542ef:D4 · la caja todavía tiene algo de quien sale por subir: su sesión NO se cierra (cada quien sube lo suyo con la suya, y la
   *  caja la cierra con `auth/logout` cuando termina). Con `credencial` siempre es así. */
  conservar?: boolean | null
  /** `sid` de la sesión que está abierta AHORA en este aparato. Sin ella no se cambia de usuario. */
  sesionActualId?: string | null
  /** Quién estaba operando, sólo para la bitácora. */
  staffSalienteId?: string | null
  /** El aparato (`X-Device-Id`). Se hereda a la sesión entrante: el relevo ocurre en la MISMA
   *  tablet, así que sacar ese aparato desde el dashboard tiene que alcanzar también a quien
   *  entró por PIN. */
  deviceId?: string | null
  /** Bloqueo de pantalla: la persona que NO puede entrar por esta búsqueda (la titular de la sesión). Si su PIN cambió a la
   *  mitad, sin esto la búsqueda la encontraría a ella misma y la «relevaría». */
  excluirStaffId?: string | null
  /** Huella en lugar del PIN (hz:45c542ef:D1): la caja reconoció un dedo y manda el PIN guardado de ESA persona. El PIN sólo vale como
   *  ella y con su huella vigente (`revisarPinDeLaHuella`); un PIN ajeno o inexistente da `HUELLA_PIN_VIEJO` (422), nunca el 401 de
   *  «PIN incorrecto». Sin ella (o `null`): la búsqueda, el estado y el texto de siempre. */
  huella?: ParaLaHuella | null
  /** hz:4e87da3e:D2 · la app que pide el relevo (`x-device-platform`, `x-app-version`, tal como llegan). OBLIGATORIO para que
   *  ningún llamador olvide el corte (C1): decide si la sesión de quien sale se cierra ya o al primer uso de quien entra. */
  app: { plataforma: unknown; version: unknown }
  /** Desde dónde se tecleó el PIN, sólo para la bitácora. */
  ipAddress?: string
}

/**
 * hz:4e87da3e:D2 (dirección F) · ¿la sesión de quien sale se cierra al PRIMER USO de quien entra, en vez de en el PIN?
 *
 * Sólo ANDROID (WINDOWS también manda ANDROID) desde 2.25.24: antes de esa versión la app guardaba una renovación tardía de A
 * encima de la llave de B sin revisar quién estaba en la tablet (revisor F r1), y con A viva eso dejaba a B operando como A.
 * iOS, las viejas, sin cabecera o ilegibles: el camino de hoy. La misma forma que `esColaConDefectoH1`
 * (`order.mobile.controller.ts`); no el número `x-app-version-code`, que se repite entre 2.25.21 y 2.25.25.
 */
export function relevoAlPrimerUso(plataforma: unknown, version: unknown): boolean {
  if (typeof plataforma !== 'string' || plataforma.trim().toUpperCase() !== 'ANDROID') return false
  return versionAlMenos(typeof version === 'string' ? version : null, '2.25.24')
}

/**
 * La sesión que pide un relevo (o destapar el bloqueo de pantalla): viva, de ESTE venue (si entró por PIN), CON aparato y el MISMO
 * del header. Devuelve la sesión, el aparato y de quién y de qué sucursal es la sesión saliente, ya comprobados. Los textos y los códigos son los de `switch-user` desde la auditoría del 30-ago.
 */
export async function validarSesionDelAparato(p: {
  venueId: string
  sesionActualId?: string | null
  deviceId?: string | null
}): Promise<{ sesionId: string; aparato: string; saliente: { staffId: string; venueId: string } }> {
  const { venueId, sesionActualId, deviceId } = p

  // 🔴 Sin sesión viva no hay cambio de usuario. Esta línea ES el modelo de seguridad de esta
  // feature: el PIN nunca abre una tablet fría, sólo releva a quien ya estaba dentro.
  if (!sesionActualId) {
    throw new AuthenticationError(ERROR_GENERICO)
  }

  // 🔴 [Auditoría 2026-08-30, P1] Y no basta con que el `sid` exista: hay que MIRAR la sesión que
  // nombra. Antes se exigía el claim y nunca se leía la fila, así que la comprobación vivía sólo
  // en el comentario de arriba. Tres cosas se validan aquí, y ninguna es opcional:
  //
  //   · viva y de ESTE venue — un `sid` de otro local no releva nada aquí;
  //   · CON aparato registrado — es lo que cierra la puerta grande: la ruta sólo pide token
  //     válido + membresía, así que una sesión del dashboard web (que jamás manda `X-Device-Id`)
  //     podía inventarse el header y acuñarse una sesión de POS por PIN. Exigir que la SALIENTE
  //     tenga aparato lo hace imposible por construcción, sin listar qué carril puede y cuál no;
  //   · el MISMO aparato que dice el header — si no, la tablet A se declara tablet B y «sacar la
  //     tablet B» desde el dashboard mata una sesión que corre en otro mostrador.
  const aparato = deviceId?.trim() || null
  //
  // ⚠️ «De ESTE venue» vale para una sesión que entró por PIN, que está anclada a su sucursal (la renovación
  // tampoco la deja cambiarse). Una sesión de contraseña (o passkey, o Google) SÍ puede cambiarse de sucursal al
  // renovar; su fila se queda donde nació a propósito y anota en `venuesConLlave` a dónde se cambió (D13: «sacar esta
  // tablet» la encuentra en las dos sucursales). Exigirle a ésa
  // la sucursal de entrada dejaba a un dueño con varias sucursales sin poder «Cambiar usuario» en la que se cambió
  // (decía «PIN incorrecto» con el PIN correcto, 30-nov). La ruta ya exige que quien llama pertenezca a ESTE venue
  // (`requireVenueMembership`), así que relevar aquí es lo mismo que ya podía hacer renovando.
  const saliente = await prisma.session.findUnique({
    where: { id: sesionActualId },
    select: { id: true, staffId: true, venueId: true, deviceId: true, revokedAt: true, authMethod: true },
  })
  if (!saliente || saliente.revokedAt !== null || (saliente.authMethod === AuthMethod.PIN && saliente.venueId !== venueId)) {
    logger.warn(`🔐 [SWITCH-USER] Relevo rechazado: sesión saliente inválida | venue=${venueId}`)
    throw new AuthenticationError(ERROR_GENERICO)
  }

  // Una sesión SIN aparato no puede relevar, pero eso no es un PIN equivocado y decírselo así
  // sería cruel: la persona teclea bien, ve «PIN incorrecto», y lo repite convencida de que la
  // máquina se equivoca. Le pasa a la sesión del dashboard web (que nunca manda el header) y a
  // cualquiera nacida antes de que su app estampara el aparato. El camino de salida —volver a
  // entrar con contraseña en este aparato— sí se le dice, que es la regla de la casa: lo que no
  // se puede hacer se VE y se EXPLICA.
  if (!saliente.deviceId) {
    logger.warn(`🔐 [SWITCH-USER] Relevo rechazado: la sesión saliente no tiene aparato | venue=${venueId}`)
    throw new ForbiddenError(
      'Vuelve a iniciar sesión con tu contraseña en este aparato para poder cambiar de usuario.',
      'SESSION_WITHOUT_DEVICE',
    )
  }

  // Un aparato que NO coincide sí es sospechoso —alguien inventando el header— y ahí el mensaje
  // vuelve a ser el genérico: no se le confirma a nadie qué parte adivinó bien.
  if (saliente.deviceId !== aparato) {
    logger.warn(`🔐 [SWITCH-USER] Relevo rechazado: el aparato no coincide con el de la sesión | venue=${venueId}`)
    throw new AuthenticationError(ERROR_GENERICO)
  }
  return { sesionId: sesionActualId, aparato: saliente.deviceId, saliente: { staffId: saliente.staffId, venueId: saliente.venueId } }
}

/** Lo que se lee de quien entra: con esto se arma la respuesta del login ([usuarioDeLaCaja]) y se decide si su negocio opera. */
const QUIEN_ENTRA = {
  permissionSet: true,
  staff: { select: { id: true, firstName: true, lastName: true, email: true, photoUrl: true, phone: true, createdAt: true } },
  venue: {
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      type: true,
      status: true,
      kycStatus: true,
      organizationId: true,
      timezone: true,
      // hz:ddfcd1d0:D5: quien entra por PIN en un almacén tampoco vende sin red.
      operationalRole: true,
      salesEnabled: true,
      organization: ALTA_DEL_ASISTENTE,
    },
  },
} satisfies Prisma.StaffVenueInclude

type QuienEntra = Prisma.StaffVenueGetPayload<{ include: typeof QUIEN_ENTRA }>

/** El `user` de la respuesta del login para una caja: la persona y SÓLO esta sucursal, con sus permisos de hoy. */
const usuarioDeLaCaja = (staffVenue: QuienEntra, permissions: string[], roleDisplayNames: Map<string, string>) => ({
  id: staffVenue.staff.id,
  email: staffVenue.staff.email,
  firstName: staffVenue.staff.firstName,
  lastName: staffVenue.staff.lastName,
  organizationId: staffVenue.venue.organizationId,
  photoUrl: staffVenue.staff.photoUrl,
  phone: staffVenue.staff.phone,
  createdAt: staffVenue.staff.createdAt,
  // 🔴 SÓLO este negocio, aunque la forma sea la del login: el relevo es de ESTE mostrador y
  // no tiene por qué revelar en qué otras sucursales trabaja la persona que acaba de entrar.
  venues: [
    {
      id: staffVenue.venue.id,
      name: staffVenue.venue.name,
      slug: staffVenue.venue.slug,
      logo: staffVenue.venue.logo,
      type: staffVenue.venue.type,
      role: staffVenue.role,
      roleDisplayName: roleDisplayNames.get(`${staffVenue.venueId}:${staffVenue.role}`),
      status: staffVenue.venue.status,
      kycStatus: staffVenue.venue.kycStatus,
      timezone: staffVenue.venue.timezone,
      operationalRole: staffVenue.venue.operationalRole,
      salesEnabled: staffVenue.venue.salesEnabled,
      permissions,
      ...marcaDeCostos(permissions),
      // Esta lista es la efectiva de ESTE servidor e incluye los permisos nuevos (las apps la distinguen de una guardada vieja).
      permisosVigentes: true,
    },
  ],
})

/** «<id de StaffVenue>:<versión>», como la ve el POS, en condiciones de búsqueda; `null` si no tiene esa forma. */
function filaDelPin(pinVersion: string): { id: string; pinVersion: number } | null {
  const [id, version, sobra] = pinVersion.split(':')
  return id && /^\d{1,9}$/.test(version ?? '') && sobra === undefined ? { id, pinVersion: Number(version) } : null
}

const PERSONA_ACTIVA = { active: true, pin: { not: null }, staff: { active: true } } satisfies Prisma.StaffVenueWhereInput

/**
 * hz:45c542ef:D4 · De las personas que una caja recuerda (para dejarlas entrar sin internet), las que HOY siguen pudiendo entrar con ese mismo
 * PIN, con su puesto y sus permisos de hoy. La que falta en la respuesta ya no entra sin internet.
 */
export async function personasVigentes(venueId: string, personas: { staffId: string; pinVersion: string }[]) {
  const pedidas = personas.flatMap(p => {
    const fila = filaDelPin(p.pinVersion)
    return fila ? [{ ...fila, staffId: p.staffId }] : []
  })
  if (pedidas.length === 0) return []
  const filas = await prisma.staffVenue.findMany({
    where: { venueId, ...PERSONA_ACTIVA, OR: pedidas },
    include: QUIEN_ENTRA,
    take: pedidas.length,
  })
  const roles = [...new Set(filas.map(f => f.role))]
  const [propios, nombres] = await Promise.all([
    prisma.venueRolePermission.findMany({
      where: { venueId, role: { in: roles } },
      select: { ...SELECT_FILA_DE_ROL, role: true },
      take: roles.length,
    }),
    getRoleDisplayNamesForVenues(roles.map(role => ({ venueId, role }))),
  ])
  return filas.map(f => ({
    pinVersion: `${f.id}:${f.pinVersion}`,
    user: usuarioDeLaCaja(f, resolveStaffVenuePermissions(f, propios.find(p => p.role === f.role) ?? null), nombres),
  }))
}

export async function switchUserByPin(params: SwitchUserParams) {
  const { venueId, pin, credencial, staffSalienteId, excluirStaffId, huella } = params
  const { sesionId: sesionActualId, aparato, saliente } = await validarSesionDelAparato(params)

  // Si el relevo cruza de sucursal (sesión de contraseña que nació en otra), quien entrega la tablet tiene que estar
  // dado de alta y activo AQUÍ: lo mismo que exige la renovación para cambiarse de sucursal. `requireVenueMembership`
  // deja pasar también al dueño sólo por organización, y ése no puede renovar hacia aquí (Codex r2, 30-nov).
  if (saliente.venueId !== venueId) {
    const miembroAqui = await prisma.staffVenue.findFirst({
      where: { staffId: saliente.staffId, venueId, active: true, staff: { active: true } },
      select: { id: true },
    })
    if (!miembroAqui) {
      logger.warn(`🔐 [SWITCH-USER] Relevo rechazado: quien entrega la tablet no está activo en esta sucursal | venue=${venueId}`)
      throw new AuthenticationError(ERROR_GENERICO)
    }
  }

  // Mismo patrón que el checador (`identifyByPin`): acotado a ESTE venue, con el acceso y la
  // persona activos. Comprobar `staff.active` aquí no es adorno — `validateStaffVenue()` no lo
  // hace, y sin él alguien dado de baja sigue entrando mientras su StaffVenue siga activo.
  //
  // Con `credencial` (hz:45c542ef:D4) la persona sale de lo que firmó el SERVIDOR y su PIN tiene que seguir siendo el mismo (`pinVersion`).
  const de = credencial ? leerCredencialDeRelevo(credencial, { venueId, deviceUid: aparato }) : null
  const suFila = de && filaDelPin(de.pinVersion)
  if (credencial && !suFila) throw credencialYaNoVale(venueId)
  // Sin PIN ni credencial no se busca: un `pin` ausente encontraría a cualquiera.
  if (!suFila && !pin) throw new PinIncorrectoError()
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      venueId,
      ...PERSONA_ACTIVA,
      ...(suFila ? { ...suFila, staffId: de!.staffId } : { pin: pin! }),
      ...(excluirStaffId ? { staffId: { not: excluirStaffId } } : {}),
      // Con huella, el PIN sólo vale si es de ESA persona: la búsqueda ya no encuentra a otra con el mismo PIN.
      ...(huella ? { id: huella.paraStaffVenueId } : {}),
    },
    include: QUIEN_ENTRA,
  })

  // Huella en lugar del PIN: el MISMO rechazo para el PIN ajeno, el inexistente, la huella quitada y la revisión vieja.
  if (huella) await revisarPinDeLaHuella({ venueId, ...huella, encontrado: staffVenue ? { staffVenueId: staffVenue.id } : null })

  if (!staffVenue && credencial) throw credencialYaNoVale(venueId)
  if (!staffVenue) {
    logger.warn(`🔐 [SWITCH-USER] PIN rechazado | venue=${venueId}`)
    throw new PinIncorrectoError()
  }

  // 🔴 [Auditoría 2026-08-30, P1] `venue.status` se leía en el `select` y no se comparaba con
  // nada. El login móvil sí lo aplica (`pickOperationalVenueForLogin`), así que un local cortado
  // por falta de pago no puede entrar por la puerta principal — pero sí por ésta, que es la misma
  // puerta con otra llave. Se reusa `OPERATIONAL_VENUE_STATUSES`: una segunda lista aquí se
  // separaría de aquélla el día que alguien agregue un estado, y nadie se enteraría.
  //
  // El mensaje NO es el genérico del PIN a propósito: quien está tecleando ya está autenticado en
  // este venue, así que su estado no es un secreto que proteger — y la regla de la casa es que lo
  // apagado se VE y se EXPLICA, nunca un rechazo mudo que parece un PIN mal tecleado.
  // Alta sin terminar (D7): una tablet con sesión de antes del arreglo no consigue sesiones nuevas cambiando de usuario.
  if (altaSinTerminar(staffVenue.venue)) {
    logger.warn(`🔐 [SWITCH-USER] Alta sin terminar | venue=${venueId}`)
    throw new ForbiddenError(ALTA_SIN_TERMINAR, 'ALTA_SIN_TERMINAR')
  }
  if (!OPERATIONAL_VENUE_STATUSES.includes(staffVenue.venue.status)) {
    logger.warn(`🔐 [SWITCH-USER] Venue no operativo (${staffVenue.venue.status}) | venue=${venueId}`)
    throw new ForbiddenError(venueStatusMessage(staffVenue.venue.status), 'VENUE_NOT_OPERATIONAL')
  }

  // Permisos EFECTIVOS de quien entra: conjunto asignado si lo tiene, si no el rol con las
  // personalizaciones del venue. Es el mismo resolutor del login, para que la app no pueda
  // acabar con un conjunto distinto según por dónde entró.
  const customPerms = await prisma.venueRolePermission.findFirst({
    where: { venueId, role: staffVenue.role },
    select: SELECT_FILA_DE_ROL,
  })
  const permissions = resolveStaffVenuePermissions(staffVenue, customPerms)

  // 🔴 [Auditoría 2026-08-30, P1] RECLAMAR el relevo antes de crear nada. El orden anterior era
  // crear-y-luego-revocar sin mirar el resultado: dos peticiones simultáneas pasaban ambas la
  // autenticación, ambas creaban su sesión y ambas revocaban la misma saliente, y quedaban DOS
  // sesiones válidas de un solo cambio de manos — dos personas cobrando con identidades distintas
  // desde una tablet que sólo cambió de manos una vez. `revokeSession` es un `updateMany` con
  // `revokedAt: null` en el `where`, o sea un compare-and-swap: exactamente uno se lleva la fila.
  // Mismo patrón que el canje de premios de sellos, por la misma razón (dos cajeros, un premio).
  //
  // 🔑 Y va DESPUÉS de validar el PIN, no antes: reclamar primero convertiría cada dedazo del
  // pinpad en un cierre de sesión, y el cajero acabaría buscando su contraseña a media fila.
  //
  //
  // hz:4e87da3e:D6: reclamar y crear van en UNA transacción con el candado del aparato (el mismo de «Sacar aparato»). Antes, si
  // el DUEÑO sacaba el aparato justo entre las dos, no encontraba nada vivo y la sesión de quien entraba nacía viva. Ahora uno
  // espera al otro: o «Sacar aparato» cierra antes a quien sale (y el reclamo pierde) o cierra después a quien entró. De paso, si
  // crear falla, el reclamo se deshace y quien estaba sigue adentro.
  //
  // hz:4e87da3e:D2 (dirección F): con la app nueva (`relevoAlPrimerUso`) A NO se cierra aquí. Se comprueba viva bajo el candado y
  // B nace «pendiente»: A se cierra cuando B se usa por primera vez (`activarSiPendiente`). Si esta respuesta se pierde, A sigue
  // viva y la tablet no sale a «Iniciar sesión»; la B que nunca llegó jamás se activa. Con la app vieja, el camino de siempre.
  //
  // hz:45c542ef:D4: con `conservar` A no se cierra nunca aquí y B nace viva. Si esta respuesta se pierde queda una B sin dueño (nadie
  // tiene su llave): no estorba, la caja pide otra y «Sacar aparato» también la cierra.
  const conservar = Boolean(credencial) || params.conservar === true
  const alPrimerUso = !conservar && relevoAlPrimerUso(params.app?.plataforma, params.app?.version)
  const session = await prisma.$transaction(async tx => {
    if (aparato) await tomarCandadoDelAparato(tx, aparato)
    if (conservar || alPrimerUso) {
      const viva = await tx.session.findFirst({
        where: { id: sesionActualId, revokedAt: null },
        select: { id: true, venueId: true, venuesConLlave: true },
      })
      if (!viva) {
        logger.warn(`🔐 [SWITCH-USER] Relevo rechazado: la sesión saliente se cerró antes del candado | venue=${venueId}`)
        throw new AuthenticationError(ERROR_GENERICO)
      }
      // Codex código r3 #1: quien sale queda anotada en ESTA sucursal (aquí opera la tablet). Si se cambió antes de D13 su lista
      // quedó vacía, y con B ya cerrada sin usarse «Sacar aparato» aquí no la encontraba.
      if (viva.venueId !== venueId && !viva.venuesConLlave.includes(venueId)) {
        await tx.session.update({ where: { id: sesionActualId }, data: { venuesConLlave: { push: venueId } } })
      }
    } else {
      const reclamada = await revokeSession(sesionActualId, MOTIVO_RELEVO, tx)
      if (reclamada === 0) {
        logger.warn(`🔐 [SWITCH-USER] Relevo perdido: otra petición ya tomó esta sesión | venue=${venueId}`)
        throw new AuthenticationError(ERROR_GENERICO)
      }
    }

    // La sesión entrante cuelga de la saliente (`parentSessionId`): así la bitácora puede
    // reconstruir la cadena de relevos de un aparato durante un turno.
    return createSession(
      {
        staffId: staffVenue.staffId,
        venueId,
        authMethod: AuthMethod.PIN,
        parentSessionId: sesionActualId,
        deviceId: aparato,
        ...(alPrimerUso ? { pendienteDeUso: true } : {}),
      },
      tx,
    )
  })

  // 🔴 Invalidar la caché NO es opcional, y esto se encontró EN VIVO: revocar escribe en la base,
  // pero el middleware pregunta a una caché de 60 s (`isSessionAliveCached`). Sin esta línea el
  // token del anterior seguía devolviendo 200 durante un minuto entero después del relevo — en un
  // mostrador, tiempo de sobra para justo lo que esta feature viene a cerrar.
  // hz:5e806e4b:D7: con su motivo: las consultas tardías de quien salió oyen «fue un relevo» (`SESSION_SWITCHED_USER`).
  // hz:4e87da3e:D2: al primer uso, la lápida, el socket y la bitácora los pone `activarSiPendiente` (A sigue sirviendo hasta entonces).
  const cerrada = !conservar && !alPrimerUso
  if (cerrada) await invalidateSession(sesionActualId, MOTIVO_RELEVO)

  // 🔴 Y el socket. Revocar corta el acceso HTTP, pero una conexión ya abierta vive aparte: sin
  // esto el aparato sigue recibiendo eventos en tiempo real bajo la identidad de quien acaba de
  // salir, hasta que la revalidación periódica lo cace — hasta 10 minutos. Mismo patrón que usan
  // el cambio de contraseña y la detección de reúso del refresh. Nunca lanza (ver su docstring),
  // así que no necesita su propio try/catch: un socket que no se pudo cerrar no puede impedir
  // que alguien tome el aparato.
  if (cerrada) socketManager.disconnectBySession(sesionActualId)

  // Tokens con el MISMO criterio que el login móvil: `pos: true` (access corto, este carril lo
  // usan sólo avoqado-android y avoqado-ios) y el `sid` de la sesión recién creada en ambos.
  const accessToken = jwtService.generateAccessToken(
    staffVenue.staffId,
    staffVenue.venue.organizationId,
    venueId,
    staffVenue.role,
    undefined,
    { sid: session.id, pos: true },
  )
  const refreshToken = jwtService.generateRefreshToken(staffVenue.staffId, staffVenue.venue.organizationId, undefined, venueId, {
    sid: session.id,
  })

  // Sin este grant, el PRIMER refresco de la sesión nueva se leería como reutilización y echaría
  // a la persona que acaba de entrar. Una familia nueva por sesión.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry())

  // Bitácora: un relevo de aparato es exactamente lo que un dueño audita cuando algo no cuadra en
  // un turno. Fire-and-forget FUERA de cualquier transacción, como manda la regla del repo: que
  // la bitácora falle no puede impedir que alguien tome posesión de la caja.
  // hz:4e87da3e:D2 N6: al primer uso, la deja `activarSiPendiente` (un PIN cuya respuesta se perdió no cambió de manos el aparato).
  if (!alPrimerUso)
    void logAction({
      action: 'POS_USER_SWITCHED',
      entity: 'Session',
      entityId: session.id,
      staffId: staffVenue.staffId,
      venueId,
      data: {
        sesionSaliente: sesionActualId,
        staffSaliente: staffSalienteId ?? null,
        method: credencial ? 'credencial' : 'pin',
        ...(conservar ? { conservaLaSaliente: true } : {}),
      },
      ipAddress: params.ipAddress,
    })

  logger.info(`🔐 [SWITCH-USER] ${staffVenue.staff.email} tomó el aparato | venue=${venueId}`)

  // 🔑 La forma es la MISMA del login, y esto se verificó LLAMANDO al endpoint real, no leyendo
  // el código: el login móvil responde `{ success, message, user, accessToken, refreshToken }` —
  // con `user`, NO con `staff`, y con `lastLogin` y `roleDisplayName` dentro de cada venue. La
  // primera versión de este servicio devolvía `staff` y le faltaban esos dos campos; la app
  // habría recibido `undefined` donde espera el nombre del rol, y sin un solo error de por medio.
  //
  // Por eso tampoco se envuelve en `{ data: ... }`, que es la convención general de la casa: aquí
  // manda el contrato que puso el founder — «es como un logout login pero con pin» —, y eso sólo
  // se cumple si el cliente puede reusar EXACTAMENTE su camino de guardado del login.
  const roleDisplayNames = await getRoleDisplayNamesForVenues([{ venueId, role: staffVenue.role }])

  const pinVersion = `${staffVenue.id}:${staffVenue.pinVersion}`
  return {
    success: true,
    message: 'Usuario cambiado',
    accessToken,
    refreshToken,
    // Bloqueo de pantalla (aditivo y opcional): la versión del PIN de quien entra, «<id de StaffVenue>:<versión>», la misma forma que
    // `sessionPinVersion` de `/settings`. El POS escribe con ella su verificador local en el mismo paso que instala la sesión.
    pinVersion,
    // hz:45c542ef:D4 · con ésta la caja abre su sesión otra vez si entra sin internet. Las apps viejas la ignoran.
    credencialDeRelevo: firmarCredencialDeRelevo({ staffId: staffVenue.staffId, venueId, deviceUid: aparato, pinVersion }),
    user: { ...usuarioDeLaCaja(staffVenue, permissions, roleDisplayNames), lastLogin: new Date() },
  }
}
