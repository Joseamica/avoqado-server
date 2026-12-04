import prisma from '@/utils/prismaClient'
import { AuthMethod, Prisma, Session } from '@prisma/client'
import { invalidateSession } from './sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'
import { logAction } from '@/services/dashboard/activity-log.service'

/** hz:5e806e4b:D7 · el motivo con que el relevo por PIN (`switchUserByPin`) cierra la sesión de quien sale. */
export const MOTIVO_RELEVO = 'switch_user'

/** hz:4e87da3e:D2 · el motivo con que se cierra la sesión de un relevo que nunca se usó (la hermana, o la que llegó tarde). */
export const MOTIVO_RELEVO_NO_USADO = 'relevo_no_usado'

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
    /** hz:4e87da3e:D2 · sesión de relevo que espera su primer uso para cerrar a la de `parentSessionId`. */
    pendienteDeUso?: boolean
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
      ...(input.pendienteDeUso ? { pendienteDeUso: true } : {}),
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
    const ahora = new Date()
    const directas = await tx.session.updateManyAndReturn({
      // hz:4e87da3e:D13: también la que nació en otra sucursal y ya recibió llave de ésta (el POS se cambió de sucursal).
      where: { deviceId, revokedAt: null, OR: [{ venueId: input.venueId }, { venuesConLlave: { has: input.venueId } }] },
      data: { revokedAt: ahora, revokedReason: input.reason },
      select: { id: true, pendienteDeUso: true, parentSessionId: true },
    })
    // hz:4e87da3e:D2 (Codex código r1 #1): una sesión de relevo PENDIENTE todavía no cerró a la de quien salía (que puede estar
    // anotada en otra sucursal si cambió de sucursal en el POS). Antes de D2 el PIN ya la había cerrado; sacar el aparato la cierra
    // también, sólo si vive en ESTE aparato.
    const padres = directas.filter(s => s.pendienteDeUso && s.parentSessionId).map(s => s.parentSessionId as string)
    const arrastradas = padres.length
      ? await tx.session.updateManyAndReturn({
          where: { id: { in: padres }, deviceId, revokedAt: null },
          data: { revokedAt: ahora, revokedReason: input.reason },
          select: { id: true },
        })
      : []
    // hz:45c542ef:D1 (Codex plan-c-r3 #8): sacar el aparato también apaga el lector de huellas de esa caja en esta sucursal (y borra
    // el hash de su secreto); hay que activarlo otra vez. Con o sin sesiones abiertas: una caja sacada no vuelve a recibir huellas
    // por otra cuenta. 🔴 Va DESPUÉS de cerrar las sesiones: el orden único de candados de las huellas es … → Session → Terminal
    // (Codex código r2 #1, `plantillaDactilar.service.ts`).
    await tx.terminal.updateMany({
      where: { venueId: input.venueId, deviceUid: deviceId, dactilarActivadaAt: { not: null } },
      data: { dactilarActivadaAt: null, dactilarActivadaPorStaffVenueId: null, dactilarSecretoHash: null },
    })
    return [...directas, ...arrastradas]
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
 * hz:4e87da3e:D2 (dirección F) · el primer uso de la sesión de quien entra cierra a quien sale.
 *
 * El relevo de ANDROID/WINDOWS ≥ 2.25.24 (`switchUserByPin`) crea a B «pendiente» y NO cierra a A: si la respuesta del PIN se
 * pierde, la tablet sigue con A, que sigue viva, y nadie sale a «Iniciar sesión». Cuando la tablet usa la llave de B por primera
 * vez (cualquier petición, socket, renovación o «Cerrar sesión»), esto cierra a A con «switch_user» y deja viva a B; las otras B
 * pendientes del mismo relevo (un PIN que se mandó dos veces) se cierran sin usarse. Si A ya estaba cerrada por otra cosa (salir,
 * contraseña, «Sacar aparato»), B muere aquí: nunca da acceso sin que A haya cedido el aparato.
 *
 * Con el candado del aparato (el mismo de «Sacar aparato» y del relevo): dos primeros usos a la vez, o un primer uso contra
 * «Sacar aparato», se esperan. No caduca (N2): una B que no se usó por falta de red no saca a nadie al volver. Nunca atrapa un
 * error (C3): un fallo de la base se propaga, jamás se contesta «viva» por defecto.
 */
/**
 * hz:4e87da3e:D2 · sin espera en memoria (Codex código r2, dirección A del founder, 3-dic): entre el commit y la lápida de A
 * (milisegundos) una petición de A que ya venía en camino todavía pasa, igual que en el relevo de siempre. Si se pierde la
 * confirmación del commit, A deja de servir al vencer su caché (60 s) y su socket al revalidarse.
 */
export async function activarSiPendiente(sessionId: string): Promise<{ viva: boolean; motivo: string | null }> {
  const fila = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { deviceId: true, pendienteDeUso: true, revokedAt: true, revokedReason: true },
  })
  if (!fila) return { viva: false, motivo: null }
  if (fila.revokedAt) return { viva: false, motivo: fila.revokedReason ?? null }
  if (!fila.pendienteDeUso) return { viva: true, motivo: null }

  const r = await prisma.$transaction(async tx => {
    if (fila.deviceId) await tomarCandadoDelAparato(tx, fila.deviceId)
    const b = await tx.session.findUnique({
      where: { id: sessionId },
      select: {
        staffId: true,
        venueId: true,
        deviceId: true,
        parentSessionId: true,
        pendienteDeUso: true,
        revokedAt: true,
        revokedReason: true,
      },
    })
    if (!b) return { viva: false, motivo: null }
    if (b.revokedAt) return { viva: false, motivo: b.revokedReason ?? null }
    if (!b.pendienteDeUso) return { viva: true, motivo: null } // otro primer uso ganó mientras se esperaba el candado

    // Codex código r1 #3: B se TOMA con CAS antes de tocar a A. «Cerrar todas mis sesiones» no toma el candado del aparato: si la
    // cerró entre la lectura de arriba y aquí, A no se toca y B queda muerta con su motivo.
    const tomada = await tx.session.updateMany({
      where: { id: sessionId, revokedAt: null, pendienteDeUso: true },
      data: { pendienteDeUso: false },
    })
    if (tomada.count === 0) {
      const ahoraB = await tx.session.findUnique({ where: { id: sessionId }, select: { revokedAt: true, revokedReason: true } })
      return ahoraB?.revokedAt ? { viva: false, motivo: ahoraB.revokedReason ?? null } : { viva: true, motivo: null }
    }

    const ahora = new Date()
    const saliente = b.parentSessionId
      ? await tx.session.updateManyAndReturn({
          where: { id: b.parentSessionId, revokedAt: null },
          data: { revokedAt: ahora, revokedReason: MOTIVO_RELEVO },
          select: { id: true, staffId: true },
        })
      : []
    if (saliente.length === 0) {
      await tx.session.updateMany({
        where: { id: sessionId, revokedAt: null },
        data: { revokedAt: ahora, revokedReason: MOTIVO_RELEVO_NO_USADO },
      })
      return { viva: false, motivo: MOTIVO_RELEVO_NO_USADO, cerradas: [sessionId] }
    }
    // N3: del MISMO aparato (índice [deviceId, revokedAt]) y del MISMO relevo. Unas cuantas: un PIN mandado varias veces.
    const hermanas = b.deviceId
      ? await tx.session.updateManyAndReturn({
          where: {
            deviceId: b.deviceId,
            revokedAt: null,
            pendienteDeUso: true,
            parentSessionId: b.parentSessionId,
            id: { not: sessionId },
          },
          data: { revokedAt: ahora, revokedReason: MOTIVO_RELEVO_NO_USADO },
          select: { id: true },
        })
      : []
    return {
      viva: true,
      motivo: null,
      relevo: { saliente: saliente[0], entrante: b },
      cerradas: hermanas.map(h => h.id),
    }
  })

  // Después del commit, lo que hacía el relevo al cerrar a A (hz:5e806e4b:D7: la lápida la publica quien cerró, con su motivo).
  for (const id of 'cerradas' in r ? (r.cerradas ?? []) : []) await invalidateSession(id, MOTIVO_RELEVO_NO_USADO)
  if ('relevo' in r && r.relevo) {
    const { saliente, entrante } = r.relevo
    await invalidateSession(saliente.id, MOTIVO_RELEVO)
    socketManager.disconnectBySession(saliente.id)
    // N6: la bitácora del relevo va aquí: un PIN bueno cuya respuesta se perdió no cambió de manos el aparato.
    void logAction({
      action: 'POS_USER_SWITCHED',
      entity: 'Session',
      entityId: sessionId,
      staffId: entrante.staffId,
      venueId: entrante.venueId,
      data: { sesionSaliente: saliente.id, staffSaliente: saliente.staffId, method: 'pin' },
    })
  }
  return { viva: r.viva, motivo: r.motivo }
}

/**
 * ¿Sigue viva, y si no, por qué se cerró? Una sola lectura (hz:5e806e4b:D7: el motivo viaja en la MISMA consulta).
 * Una sesión inexistente nunca cuenta como viva — mismo resultado que una ya revocada, sin motivo.
 * hz:4e87da3e:D2: una sesión de relevo pendiente se activa aquí, en su primer uso (HTTP, sockets, panel, sesión de campo).
 */
export async function estadoDeSesion(sessionId: string): Promise<{ viva: boolean; motivo: string | null }> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { revokedAt: true, revokedReason: true, pendienteDeUso: true },
  })
  if (!session) return { viva: false, motivo: null }
  if (session.revokedAt === null && session.pendienteDeUso) return activarSiPendiente(sessionId)
  return { viva: session.revokedAt === null, motivo: session.revokedAt === null ? null : (session.revokedReason ?? null) }
}
