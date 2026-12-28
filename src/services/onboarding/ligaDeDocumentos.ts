/**
 * La liga privada de los correos para subir los documentos de un negocio sin entrar al panel (hz:7ec64f51:D4). Promesa:
 * docs/audit/2026-12-24-documentos-desde-el-correo/ del workspace.
 *
 *   <panel>/documentos/<base64url({v,s,e})>#token=<HMAC en hex>
 *
 * No se guarda en la base: está firmada con una llave derivada de ACCESS_TOKEN_SECRET (como la liga de baja), así que no sirve de sesión ni
 * una sesión sirve de liga. La clave va en el fragmento y viaja en la cabecera `X-Document-Token`: nunca en una URL que se registre.
 * Lo que deja hacer, y cuándo deja de servir, se decide al usarla (`documentosPorLiga.service.ts`).
 */
import crypto from 'crypto'
import { ACCESS_TOKEN_SECRET, FRONTEND_URL } from '@/config/env'
import { GoneError, NotFoundError } from '@/errors/AppError'
import { mismoCorreo } from '@/utils/mismoNombre'
import prisma from '@/utils/prismaClient'

const DIAS = 30
export const LIGA_VENCIDA = 'LIGA_VENCIDA'

const llave = () => crypto.createHmac('sha256', ACCESS_TOKEN_SECRET).update('avoqado-liga-de-documentos-v1').digest()
const firmar = (liga: string) => crypto.createHmac('sha256', llave()).update(liga).digest('hex')

/** El dueño al que le llegan los avisos de sus documentos y los correos de su prueba. */
export const duenoDeLosAvisos = (venueId: string) =>
  prisma.staffVenue.findFirst({ where: { venueId, role: 'OWNER', active: true }, select: { staffId: true } })

/** Para `staffId`, el dueño al que se le manda: si deja de serlo, su liga deja de servir. */
export function ligaDeDocumentos(venueId: string, staffId: string, ahora = new Date()): string {
  const vence = Math.floor(ahora.getTime() / 1000) + DIAS * 86_400
  const liga = Buffer.from(JSON.stringify({ v: venueId, s: staffId, e: vence })).toString('base64url')
  return `${FRONTEND_URL.replace(/\/$/, '')}/documentos/${liga}#token=${firmar(liga)}`
}

/** La liga para ese correo, sólo si es el de un dueño activo del negocio; el de contacto del negocio puede ser de cualquiera. */
export async function ligaParaElCorreo(venueId: string, correo: string): Promise<string | null> {
  const dueno = await prisma.staffVenue.findFirst({
    where: { venueId, role: 'OWNER', active: true, staff: { active: true, email: mismoCorreo(correo) } },
    select: { staffId: true },
  })
  return dueno && ligaDeDocumentos(venueId, dueno.staffId)
}

/** De qué negocio y de quién es. Lanza 404 si no es nuestra y 410 si ya venció. */
export function leerLiga(liga: string, token: string): { venueId: string; staffId: string } {
  const noSirve = new NotFoundError('Esta liga no está disponible')
  if (!/^[a-f0-9]{64}$/.test(token) || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(firmar(liga)))) throw noSirve
  const { v, s, e } = JSON.parse(Buffer.from(liga, 'base64url').toString('utf8'))
  if (e * 1000 <= Date.now()) throw new GoneError('Esta liga ya venció', LIGA_VENCIDA)
  return { venueId: v, staffId: s }
}
