import bcrypt from 'bcryptjs'
import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'

/** A los 5 fallos la cuenta se bloquea 60 minutos (con 30 alcanzaba para 240 intentos al día). */
const FALLOS_PARA_BLOQUEAR = 5
const MINUTOS_DE_BLOQUEO = 60

const cuentaBloqueada = (minutos: number) =>
  new ForbiddenError(
    `Tu cuenta está bloqueada por demasiados intentos fallidos. Intenta de nuevo en ${minutos} minuto${minutos === 1 ? '' : 's'} o crea otra contraseña en «¿Olvidaste tu contraseña?».`,
  )

/**
 * ¿Es ésta la contraseña de la persona? Cada fallo cuenta contra SU cuenta, venga del panel, del POS, de Claude/ChatGPT o de aceptar
 * una invitación (hz:99e19f75:D13). Bloqueada, lanza 403 aunque sea la buena. Nadie más suma ni
 * compara por su lado: quien escribe «lo que leí + 1» borra los fallos que otra puerta acaba de contar.
 *
 * 🔴 La base decide en UNA escritura, DESPUÉS de comparar: de muchos intentos a la vez sólo los primeros 5 dicen algo; los demás
 * encuentran la cuenta ya bloqueada, también el que le atinó. Leer y luego escribir contaba uno solo. Y se llama FUERA de la
 * transacción de quien la use: si ésa se deshace, el fallo se queda contado.
 */
export async function comprobarContrasena(
  cuenta: { id: string; password: string; lockedUntil: Date | null },
  contrasena: string,
  venueId: string | null,
): Promise<boolean> {
  const faltan = cuenta.lockedUntil ? Math.ceil((cuenta.lockedUntil.getTime() - Date.now()) / 60_000) : 0
  if (faltan > 0) throw cuentaBloqueada(faltan)

  const correcta = await bcrypt.compare(contrasena, cuenta.password)
  const [fila] = correcta
    ? await prisma.$queryRaw<{ fallos: number }[]>`
        UPDATE "Staff" SET "failedLoginAttempts" = 0, "lockedUntil" = NULL
        WHERE "id" = ${cuenta.id} AND ("lockedUntil" IS NULL OR "lockedUntil" <= (NOW() AT TIME ZONE 'UTC'))
        RETURNING "failedLoginAttempts" AS "fallos"`
    : await prisma.$queryRaw<{ fallos: number }[]>`
        UPDATE "Staff" SET
          "failedLoginAttempts" = "failedLoginAttempts" + 1,
          "lockedUntil" = CASE WHEN "failedLoginAttempts" + 1 >= ${FALLOS_PARA_BLOQUEAR}
            THEN (NOW() AT TIME ZONE 'UTC') + ${MINUTOS_DE_BLOQUEO} * INTERVAL '1 minute' END
        WHERE "id" = ${cuenta.id} AND ("lockedUntil" IS NULL OR "lockedUntil" <= (NOW() AT TIME ZONE 'UTC'))
        RETURNING "failedLoginAttempts" AS "fallos"`

  if (!fila) throw cuentaBloqueada(MINUTOS_DE_BLOQUEO) // otro intento la bloqueó mientras éste comparaba
  if (fila.fallos >= FALLOS_PARA_BLOQUEAR) {
    // El bloqueo sí va a la bitácora del dueño; los fallos sueltos son ruido. No se espera: nunca frena la entrada.
    void logAction({
      staffId: cuenta.id,
      venueId,
      action: 'ACCOUNT_LOCKED',
      entity: 'Staff',
      entityId: cuenta.id,
      data: { reason: 'too_many_failed_logins', failedAttempts: fila.fallos },
    })
    throw cuentaBloqueada(MINUTOS_DE_BLOQUEO)
  }
  return correcta
}
