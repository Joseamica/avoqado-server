/**
 * hz:4c6cc82a:D1 · la entrada de una persona SUPERADMIN vale sólo con su propia sesión guardada (`Session`), viva.
 *
 * A los demás puestos no se les pide nada nuevo: la TPV y las apps viejas siguen sin `sid`. La regla va por PERSONA y no por el puesto
 * escrito en la entrada, porque muchas puertas le preguntan a la base si la persona es superadmin (`esSuperadminReal`).
 */
import { StaffRole } from '@prisma/client'
import type { Request } from 'express'
import logger from '../../config/logger'
import { MASTER_ADMIN_PRINCIPAL_ID } from '../../lib/authPrincipals'
import { ipDelCliente } from '../../utils/clientIp'
import prisma from '../../utils/prismaClient'
import { sendOpsAlert } from '../alerts/opsAlert.service'

const TTL_MS = 60_000
const REINTENTO_MS = 5_000
const UN_AVISO_CADA_MS = 60 * 60_000
const REPETIR_AVISO_MS = 5 * 60_000

let superadmins: Set<string> | null = null
let leidosEn = 0
let enVuelo: Promise<void> | null = null
const ultimoAviso = new Map<string, number>()

async function leerSuperadmins(): Promise<void> {
  // Una fila por persona; el tope sólo evita una lectura sin límite.
  const personas = await prisma.staff.findMany({
    where: { active: true, venues: { some: { active: true, role: StaffRole.SUPERADMIN } } },
    select: { id: true },
    take: 1000,
  })
  superadmins = new Set(personas.map(p => p.id))
  leidosEn = Date.now()
}

/**
 * ¿La persona es SUPERADMIN en la base? Con una lista de 60 s, para poder preguntarlo en cada petición sin consultar. Si la base falla se usa
 * la última; si nunca se pudo leer, LANZA: quien llama contesta «intenta de nuevo» sin cerrar la sesión.
 */
export async function esPersonaSuperadmin(staffId: string): Promise<boolean> {
  if (!superadmins || Date.now() - leidosEn >= TTL_MS) {
    enVuelo ??= leerSuperadmins().finally(() => (enVuelo = null))
    try {
      await enVuelo
    } catch (error) {
      if (!superadmins) throw error
      leidosEn = Date.now() - TTL_MS + REINTENTO_MS // con la base caída no se vuelve a intentar en cada petición
      logger.warn('[AUTH] No se pudo releer quién es superadmin; se usa la última lista', { error: (error as Error)?.message })
    }
  }
  return superadmins!.has(staffId)
}

/** ¿Esta entrada es de una persona SUPERADMIN y NO trae su sesión viva? Entonces no abre (y se avisa). Puede lanzar: ver arriba. */
export async function superadminSinSesion(
  token: { sub: string; role?: string; sid?: string; act?: { sub: string } },
  req?: Request,
): Promise<boolean> {
  const quienActua = token.act?.sub ?? token.sub
  // La entrada de emergencia (código TOTP) no tiene fila ni sesión: vale sólo mientras su secreto esté configurado.
  if (quienActua === MASTER_ADMIN_PRINCIPAL_ID) {
    if (process.env.TOTP_MASTER_SECRET) return false
  } else {
    const deSuperadmin =
      (await esPersonaSuperadmin(quienActua)) || (token.act ? await esPersonaSuperadmin(token.sub) : token.role === StaffRole.SUPERADMIN)
    if (!deSuperadmin) return false
    const suya =
      token.sid &&
      (await prisma.session.findFirst({ where: { id: token.sid, staffId: quienActua, revokedAt: null }, select: { id: true } }))
    if (suya) return false
  }
  avisarEntradaRechazada(quienActua, req)
  return true
}

/** Un renglón en el registro por intento y un correo por persona y hora. Nunca detiene ni tira la petición. `pidio`: si no hay petición. */
export function avisarEntradaRechazada(staffId: string, req?: Request, pidio = 'renovar su entrada'): void {
  const ruta = req?.originalUrl?.split('?')[0] ?? pidio
  const programa = req?.headers['user-agent']?.slice(0, 200)
  const ip = req && ipDelCliente(req)
  logger.warn('[AUTH] Entrada de SUPERADMIN sin su sesión guardada: rechazada', { staffId, ip, userAgent: programa, ruta })

  const ahora = Date.now()
  if (ahora - (ultimoAviso.get(staffId) ?? -Infinity) < UN_AVISO_CADA_MS) return
  ultimoAviso.set(staffId, ahora)
  void (async () => {
    const salio = await sendOpsAlert({
      subject: 'Rechacé una entrada con tu cuenta de SUPERADMIN',
      lines: [
        `Alguien usó la cuenta de SUPERADMIN ${staffId} con una entrada que el SERVIDOR no tiene guardada. No se le abrió.`,
        'Si eras tú (una terminal o un asistente de IA donde ya habías entrado antes de la última actualización), no pasa nada: la terminal te pide el PIN otra vez y el asistente se vuelve a conectar solo.',
        'Si no eras tú, revísalo hoy mismo.',
        `Desde: ${ip ?? 'sin dirección'} · Programa: ${programa ?? 'no lo dijo'} · Pidió: ${ruta}`,
        'Sólo mando un correo por hora de cada cuenta; los demás intentos quedan en el registro.',
      ],
    })
    if (!salio) ultimoAviso.set(staffId, ahora - UN_AVISO_CADA_MS + REPETIR_AVISO_MS) // no salió: el siguiente intento, en 5 min
  })()
}

/** Sólo para pruebas: como recién arrancado. */
export function _olvidarSuperadmins(): void {
  superadmins = null
  leidosEn = 0
  enVuelo = null
  ultimoAviso.clear()
}
