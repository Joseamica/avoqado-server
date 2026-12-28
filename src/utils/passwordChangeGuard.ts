/**
 * Echar de las sesiones abiertas a quien ya no debe estar.
 *
 * DOS DISPARADORES, UN SOLO CORTE. El corte nacio con uno solo —cambiar la
 * contrasena— y hoy tiene dos: tambien lo mueve la propia persona con "cerrar
 * sesion en todos mis dispositivos" (`sessionsRevokedAt`), que es el caso de la
 * tablet olvidada en un taxi: hasta ahora el dueno tenia que cambiarse la
 * contrasena para salir de un aparato que ya no tiene. Se compara contra el MAS
 * RECIENTE de los dos; el resto del mecanismo no cambia.
 *
 * PROBLEMA: cambiar la contrasena no cerraba ninguna sesion. El caso caro no es
 * el prospecto nuevo — es el dueno que corre a un gerente, le cambia la
 * contrasena creyendo que lo dejo fuera, y el gerente sigue entrando desde su
 * celular hasta 90 dias (lo que dura el refresh token con "recordarme"), viendo
 * ventas y cortes de caja. Lo mismo con una cuenta que alguien cree robada.
 *
 * POR QUE ASI: los tokens son JWT autonomos — no hay tabla de sesiones ni
 * Redis, asi que no existe una lista de "sesiones activas" que revocar. Lo que
 * si existe es la marca de CUANDO se cambio la contrasena (`lastPasswordReset`,
 * que hasta hoy se escribia y nadie leia). Comparando esa fecha contra el `iat`
 * del token —cuando se emitio— se sabe si el token es de antes del cambio.
 *
 * COSTO: una lectura por staff cacheada unos segundos (ver `TTL_MS`), no una
 * consulta por request. El precio de la ventana: una sesion echada puede tardar
 * hasta ese TTL en enterarse. Es el intercambio a cambio de no meterle una
 * consulta a la base a CADA request autenticado del dashboard y de las TPV.
 */
import prisma from './prismaClient'
import type { Prisma } from '@prisma/client'
import logger from '../config/logger'
import { revokeAllSessionsForStaff } from '../services/auth/session.service'
import { invalidateSession } from '../services/auth/sessionCache'
import socketManager from '../communication/sockets/managers/socketManager'
import { retry, shouldRetryDbConnectionError } from './retry'

/**
 * Margen para relojes desfasados entre procesos. Sin el, alguien que cambia su
 * contrasena y entra en el mismo instante podria echarse a si mismo por un
 * redondeo de milisegundos.
 */
const MARGEN_RELOJ_MS = 5_000

/** Cuanto se recuerda la fecha de cambio de un staff antes de volver a leerla. */
const TTL_MS = 30_000

/**
 * Decision pura: ¿este token nacio antes del corte?
 *
 * Ante la duda NUNCA echa a nadie. Un token sin `iat`, o una cuenta que jamas
 * ha movido su corte (la enorme mayoria hoy), pasan. Equivocarse hacia el otro
 * lado significaria sacar a todos los clientes al mismo tiempo.
 */
export function tokenEmitidoAntesDelCambio(iatSegundos: number | undefined, cambio: Date | null | undefined): boolean {
  if (!cambio) return false
  if (typeof iatSegundos !== 'number' || !Number.isFinite(iatSegundos)) return false
  return iatSegundos * 1000 < cambio.getTime() - MARGEN_RELOJ_MS
}

/**
 * Por que se corto la sesion. Importa porque es lo que se le dice a la persona:
 * ensenarle "tu contrasena cambio" a quien acaba de tocar "cerrar mis sesiones"
 * lo manda a recuperar una contrasena que nadie toco.
 */
export type MotivoDeCorte = 'PASSWORD_CHANGED' | 'SESSIONS_REVOKED'

/** El mensaje que ven las tres rieles, para que no se separen. */
export function mensajeDeCorte(motivo: MotivoDeCorte): string {
  return motivo === 'SESSIONS_REVOKED'
    ? 'Cerraste la sesión en todos tus dispositivos. Vuelve a iniciar sesión.'
    : 'Tu contraseña cambió. Vuelve a iniciar sesión.'
}

const cache = new Map<string, { corte: Corte | null; expira: number }>()

interface Corte {
  fecha: Date
  motivo: MotivoDeCorte
}

/** El corte es el MAS RECIENTE de los dos disparadores; null si ninguno se ha usado. */
function corteEfectivo(reset: Date | null | undefined, revocacion: Date | null | undefined): Corte | null {
  if (!reset && !revocacion) return null
  if (!reset) return { fecha: revocacion!, motivo: 'SESSIONS_REVOKED' }
  if (!revocacion) return { fecha: reset, motivo: 'PASSWORD_CHANGED' }
  // Empate: gana el cambio de contrasena. Es el mensaje mas util de los dos —
  // dice que la contrasena vieja ya no sirve.
  return reset.getTime() >= revocacion.getTime()
    ? { fecha: reset, motivo: 'PASSWORD_CHANGED' }
    : { fecha: revocacion, motivo: 'SESSIONS_REVOKED' }
}

/**
 * Olvida el corte cacheado de UNA persona, para que su corte nuevo se vea ya en esta instancia
 * (sin esto, las demás sesiones vivirían hasta `TTL_MS` más tras cambiar la contraseña).
 */
export function olvidarCorteEnCache(staffId: string): void {
  cache.delete(staffId)
}

/** Solo para tests: deja la cache como recien arrancada. */
export function _limpiarCacheDeCambiosDeContrasena(): void {
  cache.clear()
}

async function ultimoCambio(
  staffId: string,
  opciones: { fresco?: boolean; db?: Pick<Prisma.TransactionClient, 'staff'> } = {},
): Promise<Corte | null> {
  const ahora = Date.now()
  const enCache = cache.get(staffId)
  // `fresco`: las concesiones diferidas (canje de código/refresh del MCP, enlaces) NO pueden fiarse de
  // una caché de 30 s: en esa ventana, tras recuperar la cuenta, un refresh viejo rotaba en uno nuevo
  // con fecha posterior al corte y sobrevivía para siempre (Codex ronda 7, P1).
  if (!opciones.db && !opciones.fresco && enCache && enCache.expira > ahora) return enCache.corte

  const staff = await (opciones.db ?? prisma).staff.findUnique({
    where: { id: staffId },
    select: { lastPasswordReset: true, sessionsRevokedAt: true },
  })
  const corte = corteEfectivo(staff?.lastPasswordReset, staff?.sessionsRevokedAt)
  // An uncommitted transaction must neither borrow nor publish the process cache.
  if (!opciones.db) cache.set(staffId, { corte, expira: ahora + TTL_MS })

  // La cache crece con los usuarios activos, no sin limite; aun asi se poda
  // cuando se pasa de un tamano razonable para un proceso.
  if (cache.size > 5_000) {
    for (const [k, v] of cache.entries()) {
      if (v.expira <= ahora) cache.delete(k)
    }
  }
  return corte
}

/**
 * Como `sesionInvalidadaPorCambioDeContrasena`, pero dice POR QUE — para que el
 * mensaje que ve la persona sea el que de verdad le paso.
 */
export async function motivoDeSesionInvalidada(
  staffId: string | undefined,
  iatSegundos: number | undefined,
): Promise<MotivoDeCorte | null> {
  if (!staffId || typeof iatSegundos !== 'number') return null
  try {
    const corte = await ultimoCambio(staffId)
    return corte && tokenEmitidoAntesDelCambio(iatSegundos, corte.fecha) ? corte.motivo : null
  } catch {
    // Igual que abajo: la base caida NUNCA puede convertirse en un cierre de
    // sesion masivo de todos los clientes.
    return null
  }
}

/**
 * ¿Esta CONCESION diferida nacio antes del corte? Para lo que se guarda y se canjea despues:
 * codigos y refresh del MCP, enlaces de cambio de correo, el pase del selector de organizacion.
 *
 * Dos diferencias con `motivoDeSesionInvalidada`, las dos a proposito (Codex N1/H4, S4):
 *
 * - **Sin el margen de 5 s.** El margen existe porque el `iat` de un JWT va en segundos enteros y
 *   la sesion NUEVA que abre el propio cambio de contrasena nace en el mismo segundo que el corte.
 *   Nadie emite una concesion diferida dentro de ese flujo, asi que el margen solo servia para que
 *   un codigo emitido 4 s ANTES del cambio sobreviviera. Aqui la comparacion es estricta: lo que
 *   nacio antes del corte (o en el mismo instante) muere.
 * - **Falla CERRADO.** Si no se puede leer el corte, la concesion no se honra: la persona repite el
 *   paso (vuelve a pedir el enlace, vuelve a conectar el asistente). Con las sesiones es al reves,
 *   porque ahi fallar cerrado sacaria a todos los clientes a la vez.
 *
 * `emitida` puede ser una fecha (columna `createdAt`, ms) o el `iat` de un JWT en segundos.
 */
/**
 * La emisión de una concesión firmada: su `emitidoMs` (milisegundos, lo que firmamos desde el 25-sep)
 * o, en un enlace anterior, su `iat` en segundos. Con sólo el `iat`, un enlace emitido en el MISMO
 * segundo que el corte pero DESPUÉS se rechazaba para siempre (Codex ronda 7, P2).
 */
export function emisionDelToken(token: { iat?: number; emitidoMs?: unknown }): Date | number | undefined {
  return typeof token.emitidoMs === 'number' && Number.isFinite(token.emitidoMs) ? new Date(token.emitidoMs) : token.iat
}

export async function motivoDeConcesionInvalidada(
  staffId: string | undefined,
  emitida: Date | number | undefined,
  db?: Pick<Prisma.TransactionClient, 'staff'>,
): Promise<MotivoDeCorte | null> {
  if (!staffId) return 'SESSIONS_REVOKED'
  const emitidaMs = emitida instanceof Date ? emitida.getTime() : typeof emitida === 'number' ? emitida * 1000 : NaN
  if (!Number.isFinite(emitidaMs)) return 'SESSIONS_REVOKED'
  try {
    const corte = await ultimoCambio(staffId, { fresco: true, db })
    return corte && emitidaMs <= corte.fecha.getTime() ? corte.motivo : null
  } catch {
    return 'SESSIONS_REVOKED'
  }
}

/**
 * ¿Lo que se le dio a esta persona en `emitidaSegundos` (el `iat`) es anterior a su corte? Igual que `motivoDeConcesionInvalidada`, pero un
 * error de la base LANZA: para la cola de la terminal un «no» es definitivo (rechaza un cobro ya hecho) y un error es «vuelve a intentar».
 */
export async function concesionCortada(staffId: string, emitidaSegundos: number): Promise<boolean> {
  const corte = await ultimoCambio(staffId, { fresco: true })
  return corte !== null && emitidaSegundos * 1000 <= corte.fecha.getTime()
}

/**
 * ¿Hay que echar esta sesion? Se usa en el middleware de autenticacion.
 *
 * Si la consulta falla, deja pasar: la base caida no puede convertirse en un
 * cierre de sesion masivo de todos los clientes.
 */
export async function sesionInvalidadaPorCambioDeContrasena(
  staffId: string | undefined,
  iatSegundos: number | undefined,
): Promise<boolean> {
  return (await motivoDeSesionInvalidada(staffId, iatSegundos)) !== null
}

/**
 * "Cerrar sesion en todos mis dispositivos": mueve el corte de esta persona a
 * AHORA, asi que todo token vivo suyo —dashboard, TPV, Android, iOS— muere en
 * la siguiente peticion.
 *
 * 🔴 Mata TAMBIEN la sesion desde la que se pidio, a proposito. Es lo que hace
 * Square (al cerrar sesion te deja elegir "esta" o "todas", y "todas" incluye
 * el dashboard, el POS y el KDS) y es lo unico honesto: si el motivo es que la
 * cuenta pudo quedar expuesta, dejar viva una sesion —justo la que un intruso
 * podria estar usando para pedirlo— seria dejar el hueco abierto.
 *
 * 🔴 Vive AQUI, junto a la cache, y no en un servicio: sin borrar la entrada
 * cacheada el corte nuevo tarda hasta `TTL_MS` en verse, y la persona que
 * acaba de tocar el boton es justo la que tiene su entrada recien calentada.
 * Serian 30 segundos mas de vida para la tablet que se quiere apagar.
 */
export async function revokeAllSessions(staffId: string): Promise<Date> {
  const ahora = new Date()
  await prisma.staff.update({ where: { id: staffId }, data: { sessionsRevokedAt: ahora } })
  cache.delete(staffId)
  return ahora
}

/**
 * Cuando se cambia la contrasena, tambien hay que cerrar las `Session` NUEVAS
 * (T1-T6) — si no, el corte de arriba (basado en `lastPasswordReset`) y las
 * Session dejan de decir lo mismo. Un token que trae `sid` (los que emite el
 * login movil desde la Task 6) YA muere en el refresco por el `iat` viejo,
 * pero la fila `Session` que ese `sid` senala se quedaria con
 * `revokedAt: null`, y `isSessionAliveCached` seguiria sirviendo "viva" en
 * OTRA instancia hasta por el TTL de la cache (ver `sessionCache.ts`).
 *
 * Best-effort a proposito: el corte de `lastPasswordReset` YA protege en cada
 * request, sincrónicamente — esto es defensa en profundidad para las Session
 * con `sid`. Un tropiezo aqui (Postgres o Redis caidos) NUNCA puede bloquear
 * el cambio de contrasena en si, que es la operacion que de verdad importa.
 *
 * 🔴 Primero se leen las Session vivas, LUEGO se revocan (`revokeAllSessionsForStaff`,
 * que ya commitea su propio UPDATE atomico), y SOLO DESPUES se invalida cada
 * una en la cache — invalidar antes del commit dejaria una ventana donde una
 * lectura concurrente repuebla "viva" justo antes de que la base la marque
 * revocada. Vive AQUI y no dentro de `session.service` porque `sessionCache`
 * ya importa `session.service`: si `session.service` importara la cache
 * habria un ciclo de imports (decision de la Task 4).
 */
export async function cerrarSesionesNuevasPorCambioDeContrasena(staffId: string): Promise<void> {
  // Los TRES caminos que cambian la contraseña (perfil, recuperación por correo, superadmin) pasan por
  // aquí: olvidar el corte cacheado AQUÍ hace que las sesiones viejas mueran en la siguiente petición y
  // no hasta 30 s después, sin depender de que cada llamador se acuerde (Codex ronda 7, P1).
  olvidarCorteEnCache(staffId)
  return cerrarSesionesDeStaff(staffId, 'password_changed')
}

/**
 * El mismo cierre, con el MOTIVO como parámetro.
 *
 * 🔴 [Auditoría 2026-08-30, P1] Nació al arreglar el logout del dashboard, que necesitaba
 * exactamente esta secuencia —leer las vivas, revocarlas, invalidar caché, cortar sockets— pero
 * con otro motivo. Copiarla habría dejado dos versiones del mismo procedimiento delicado, y la
 * copia es justo donde después se olvida uno de los cuatro pasos.
 *
 * `revokedReason` es lo que alguien lee cuando audita por qué se cayó una sesión: escribir
 * «password_changed» en un cierre de sesión voluntario sería una bitácora que miente.
 */
export async function cerrarSesionesDeStaff(staffId: string, motivo: string): Promise<void> {
  // 🔴 «No se rinde» (19-oct): este cierre es lo ÚNICO que mata un token con `sid` emitido dentro del margen de 5 s
  // anterior al corte (`MARGEN_RELOJ_MS`). Un tropiezo de conexión ya no lo deja a medias en silencio: se reintenta.
  // Primero se cierra y DESPUÉS se leen las que cerró ESTA llamada (motivo y desde `inicio`), no las vivas de antes:
  // así entra una sesión que nació a media operación (el UPDATE la alcanza aunque nadie la leyó) y la vuelta cuya
  // respuesta se perdió (la base sí cerró; la siguiente vuelta ya no las vería vivas). Sin eso su caché seguiría
  // diciendo «viva» hasta el TTL (Codex r1 de este trabajo).
  const inicio = new Date()
  let cerradas: { id: string }[]
  try {
    cerradas = await retry(
      async () => {
        await revokeAllSessionsForStaff(staffId, motivo)
        return prisma.session.findMany({
          where: { staffId, revokedReason: motivo, revokedAt: { gte: inicio } },
          select: { id: true },
        })
      },
      { retries: 2, initialDelay: 150, shouldRetry: shouldRetryDbConnectionError, context: 'cerrarSesionesDeStaff' },
    )
  } catch (err) {
    // error, no warn: pudieron quedar filas Session vivas tras un corte y el monitor tiene que verlo.
    logger.error('[AUTH] No se pudieron cerrar las Session del staff tras el corte', { staffId, motivo, err })
    return
  }
  try {
    await Promise.all(cerradas.map(s => invalidateSession(s.id, motivo)))
    // Sesiones revocables (Parte A, Task 11): además de invalidar la caché, cerrar los
    // sockets que ya estaban abiertos con esas Session — si no, quien tenía el socket
    // abierto sigue recibiendo eventos en tiempo real con una sesión que ya no vive, hasta
    // que algo más lo desconecte. Nunca truena (best-effort por diseño, ver su docstring).
    cerradas.forEach(s => socketManager.disconnectBySession(s.id))
  } catch (err) {
    logger.warn('[AUTH] Las Session quedaron cerradas, pero no se pudo limpiar su caché o sus sockets', { staffId, motivo, err })
  }
}
