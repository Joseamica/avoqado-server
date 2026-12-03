import prisma from '@/utils/prismaClient'
import { AuthMethod, Prisma, Session } from '@prisma/client'
import { invalidateSession } from './sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'

/** hz:5e806e4b:D7 · el motivo con que el relevo por PIN (`switchUserByPin`) cierra la sesión de quien sale. */
export const MOTIVO_RELEVO = 'switch_user'

/**
 * hz:5e806e4b:D7 (B′) · el `code` del 401 de una sesión cerrada: `SESSION_SWITCHED_USER` sólo si la cerró un relevo, para
 * que la app nueva no saque a nadie a «Iniciar sesión» por las consultas tardías de quien salió. Cualquier otro motivo
 * (sacar el aparato, salir, contraseña, baja) ⇒ `SESSION_CLOSED` (hz:4e87da3e:D5). Lo usan el middleware y la renovación móvil.
 */
export function codigoDeSesionCerrada(motivo: string | null | undefined): string {
  // hz:4e87da3e:D5: cualquier otro motivo (o ninguno) también lleva su marca, `SESSION_CLOSED`: la hoja de «Cambiar usuario» ya no
  // confunde «sacaron la tablet desde el panel» con «PIN incorrecto». Las apps viejas ignoran el campo.
  return motivo === MOTIVO_RELEVO ? 'SESSION_SWITCHED_USER' : 'SESSION_CLOSED'
}

/**
 * Crea una Session — el registro cuyo `id` viaja como claim `sid` dentro del JWT (ver
 * `src/jwt.service.ts`). Revocar esta fila es lo que hace que "cerrar sesión" signifique algo:
 * un token firmado y sin expirar deja de ser válido en cuanto su `sid` apunta a una Session
 * revocada (`estadoDeSesion` abajo).
 */
export async function createSession(
  input: {
    staffId: string
    venueId: string
    deviceId?: string | null
    authMethod: AuthMethod
    parentSessionId?: string | null
    strongAuthAt?: Date | null
  },
  client: Prisma.TransactionClient = prisma,
): Promise<Session> {
  return client.session.create({
    data: {
      staffId: input.staffId,
      venueId: input.venueId,
      // 🔴 `?? null` no basta: una cadena vacía es un valor válido para `??` y se guardaría tal
      // cual. Y `deviceId: ''` es peligroso, no sólo feo — revocar «las sesiones de este
      // aparato» con la cadena vacía alcanzaría a TODAS las sesiones sin aparato del venue, o
      // sea sacaría a gente de tablets que nadie tocó.
      deviceId: input.deviceId?.trim() || null,
      authMethod: input.authMethod,
      parentSessionId: input.parentSessionId ?? null,
      strongAuthAt: input.strongAuthAt ?? null,
    },
  })
}

/**
 * Idempotente: revocar dos veces no es un error. El `where` lleva `revokedAt: null` para que
 * la segunda llamada no toque nada (en vez de leer-y-luego-escribir), así que `count` puede
 * salir en 0 sin que eso sea una falla.
 *
 * 🔴 [Auditoría 2026-08-30, P1] Devuelve CUÁNTAS filas cerró, y ese número es un RECLAMO
 * atómico, no una estadística: `count === 1` significa «yo cerré esta sesión», `0` significa
 * «alguien más llegó primero». Quien releva un aparato (`switchUserByPin`) lo usa para no
 * crear una sesión nueva cuando perdió la carrera — sin eso, dos relevos simultáneos dejaban
 * DOS sesiones válidas nacidas de un solo cambio de manos. Los demás llamadores pueden seguir
 * ignorando el valor: para ellos el comportamiento es idéntico al de antes.
 *
 * 🔴 [Auditoría Task 9, hallazgo importante] Acepta un `Prisma.TransactionClient` opcional
 * para que quien revoca una Session por reutilización de refresh pueda meterla en la MISMA
 * transacción que revoca la familia de grants — ver `revocarFamilia`/`rotateGrant` en
 * `refreshGrant.service.ts`. Sin `client`, usa el `prisma` de siempre: comportamiento
 * idéntico al de antes de esta tarea para cualquier otro llamador.
 */
export async function revokeSession(sessionId: string, reason: string, client: Prisma.TransactionClient = prisma): Promise<number> {
  const result = await client.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  })
  return result.count
}

/**
 * hz:4e87da3e:D6 · candado por aparato (`pg_advisory_xact_lock`, se suelta al terminar la transacción; no usamos Redis). Lo
 * toman «Sacar aparato» y el relevo por PIN (cerrar a quien sale + crear a quien entra): uno espera al otro.
 */
export async function tomarCandadoDelAparato(tx: Prisma.TransactionClient, deviceId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`sesiones-del-aparato:${deviceId}`}))::text`
}

/** Revoca todas las sesiones vivas de una persona (ej. tras cambiar su contraseña). Devuelve cuántas cerró. */
export async function revokeAllSessionsForStaff(staffId: string, reason: string): Promise<number> {
  const result = await prisma.session.updateMany({
    where: { staffId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  })
  return result.count
}

/**
 * Cierra las sesiones abiertas en UN aparato — «sacar esta tablet» desde el dashboard.
 *
 * Por qué hace falta, y por qué no basta con lo que ya había: hoy se puede cerrar la sesión de una
 * PERSONA (`revokeAllSessionsForStaff`, que dispara «cerrar sesión en todos mis dispositivos» y el
 * cambio de contraseña). Pero lo que se pierde o se roba es el APARATO, y echar a la persona la
 * saca también de su propio teléfono, que no tiene nada que ver con la tablet extraviada.
 *
 * 🔴 Un `deviceId` vacío NO revoca nada. Sin esta guarda, «sacar el aparato sin id» alcanzaría a
 * todas las sesiones del venue que nacieron sin aparato — es decir, sacaría a gente de tablets que
 * nadie tocó. Es el mismo motivo por el que `createSession` normaliza la cadena vacía a null.
 *
 * La caché se invalida DESPUÉS de escribir en la base y sesión por sesión: sin eso el token sigue
 * sirviendo hasta 60 s, que es justo lo que se midió en vivo con el cambio de usuario. Una tablet
 * robada que sigue cobrando un minuto no es una tablet sacada.
 *
 * 🔴 hz:5e806e4b:D7 · se publican SÓLO las que cerró ESTA llamada, las que devuelve su propio UPDATE. Leer las vivas
 * ANTES publicaba también una que un relevo cerró en medio: su lápida diría «device_removed» y el SERVIDOR dejaría de
 * decir «fue un relevo».
 */
export async function revokeSessionsForDevice(input: { venueId: string; deviceId: string; reason: string }): Promise<number> {
  const deviceId = input.deviceId?.trim()
  if (!deviceId) return 0

  // El mismo UPDATE devuelve qué filas cerró (Codex código r1 #1): una segunda lectura podía fallar después del commit
  // y dejar la llave «viva» en la caché hasta 60 s. Son las vivas de UN aparato: unas cuantas (cada relevo cierra la anterior).
  // hz:4e87da3e:D6: con el candado del aparato, el mismo que toma el relevo por PIN entre cerrar la sesión de quien sale y crear
  // la de quien entra; sin él, «Sacar aparato» justo en medio no encontraba nada vivo y la sesión nueva nacía viva.
  const cerradas = await prisma.$transaction(async tx => {
    await tomarCandadoDelAparato(tx, deviceId)
    return tx.session.updateManyAndReturn({
      // hz:4e87da3e:D13: también la que nació en otra sucursal y ya recibió llave de ésta (el POS se cambió de sucursal).
      where: { deviceId, revokedAt: null, OR: [{ venueId: input.venueId }, { venuesConLlave: { has: input.venueId } }] },
      data: { revokedAt: new Date(), revokedReason: input.reason },
      select: { id: true },
    })
  })
  if (cerradas.length === 0) return 0

  // Best-effort y después del commit, como el resto de los revocadores de la casa. El socket
  // también: cortar el acceso HTTP y dejar la conexión abierta significaría que la tablet que
  // acabas de sacar sigue recibiendo los eventos del negocio en tiempo real.
  for (const s of cerradas) {
    await invalidateSession(s.id, input.reason)
    socketManager.disconnectBySession(s.id)
  }

  return cerradas.length
}

/**
 * hz:5e806e4b:D7 · con qué motivo quedó cerrada una sesión (`null` si sigue viva o no existe). Para quien perdió el cierre contra
 * otro (su `revokeSession` dio 0) y aun así debe publicar la lápida y decir el motivo verdadero, dentro de su transacción.
 */
export async function motivoDelCierre(sessionId: string, client: Prisma.TransactionClient = prisma): Promise<string | null> {
  const s = await client.session.findUnique({ where: { id: sessionId }, select: { revokedReason: true } })
  return s?.revokedReason ?? null
}

/**
 * ¿Sigue viva, y si no, por qué se cerró? Una sola lectura (hz:5e806e4b:D7: el motivo viaja en la MISMA consulta).
 * Una sesión inexistente nunca cuenta como viva — mismo resultado que una ya revocada, sin motivo.
 */
export async function estadoDeSesion(sessionId: string): Promise<{ viva: boolean; motivo: string | null }> {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { revokedAt: true, revokedReason: true } })
  if (!session) return { viva: false, motivo: null }
  return { viva: session.revokedAt === null, motivo: session.revokedAt === null ? null : (session.revokedReason ?? null) }
}
