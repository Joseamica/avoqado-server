/**
 * Huella en lugar del PIN (hz:45c542ef:D1, Codex plan-c-r3 #11): el permiso que la persona acepta tecleando su PIN. Texto fijo y
 * versionado de Avoqado, lleno con el negocio, la dirección de la sucursal y su aviso de privacidad publicado, con la versión de ese
 * aviso: la liga abre siempre la última, así que publicar otra cambia el texto y su sha256 y la caja lo vuelve a mostrar (Codex
 * código r2 #3). La constancia guarda la versión, el texto ya lleno y su sha256. Una versión nueva se AGREGA (las cajas viejas
 * mandan la suya); nunca se edita una publicada. La `2026-12-03b` nunca se publicó: la reemplaza la `2026-12-04`, cuyo aviso
 * lleva su versión.
 * ⚠️ Lo debería revisar un abogado antes de venderlo en general (spec §10.2).
 */
import crypto from 'crypto'
import prisma from '@/utils/prismaClient'
import { BadRequestError } from '@/errors/AppError'

export const VERSION_VIGENTE_DEL_PERMISO = '2026-12-04'

export const TEXTOS_DEL_PERMISO: Readonly<Record<string, string>> = {
  '2026-12-04':
    'Para entrar, autorizar y checar con tu huella en las cajas de {negocio}, {negocio} guarda, con Avoqado, una plantilla de tu ' +
    'huella (unos números sacados de ella, nunca la foto), cifrada, en los servidores de Avoqado y en las cajas de esta ' +
    'sucursal{direccion}. Es voluntario: puedes seguir usando tu PIN. Se borra cuando le pidas a tu gerente que la quite o cuando ' +
    'dejes de trabajar aquí. {aviso}',
}

export const esVersionDelPermiso = (v: string) => Object.prototype.hasOwnProperty.call(TEXTOS_DEL_PERMISO, v)

/** El texto lleno de esa versión para esta sucursal, y su sha256. */
export async function textoDelPermiso(venueId: string, version: string): Promise<{ texto: string; sha256: string }> {
  if (!esVersionDelPermiso(version)) throw new BadRequestError('Esta versión del permiso ya no existe. Actualiza la caja.')
  const [venue, aviso] = await Promise.all([
    prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, address: true, city: true, state: true, zipCode: true } }),
    // La versión publicada que abre la liga: la última, como el aviso público (`getCurrentPrivacyNotice`).
    prisma.privacyNoticeVersion.findFirst({ where: { venueId }, orderBy: { createdAt: 'desc' }, select: { id: true } }),
  ])
  const direccion = [venue?.address, venue?.city, venue?.state, venue?.zipCode]
    .map(x => x?.trim())
    .filter(Boolean)
    .join(', ')
  const base = (process.env.BASE_URL || 'https://api.avoqado.io').replace(/\/$/, '')
  const valores: Record<string, string> = {
    negocio: venue?.name ?? '',
    direccion: direccion ? ` (${direccion})` : '',
    aviso: aviso
      ? `Aviso de privacidad (versión ${aviso.id}): ${base}/api/v1/public/venues/${venueId}/privacy-notice`
      : 'Pídele el aviso de privacidad completo a tu gerente.',
  }
  // Una sola pasada: lo que trae el nombre del negocio (p. ej. «{aviso}») no se vuelve a rellenar.
  const texto = TEXTOS_DEL_PERMISO[version].replace(/\{(negocio|direccion|aviso)\}/g, (_, k: string) => valores[k])
  return { texto, sha256: crypto.createHash('sha256').update(texto, 'utf8').digest('hex') }
}
