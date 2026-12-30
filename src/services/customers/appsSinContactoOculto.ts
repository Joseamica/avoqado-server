/**
 * Qué apps todavía no saben qué hacer con un contacto oculto (hz:e255fb63:D1). Para ellas `phone: null` es «no tiene»: pedirían un teléfono
 * nuevo o no dejarían guardar. Por eso siguen recibiendo lo de siempre hasta actualizarse, y el editor de permisos dice cuántas quedan.
 *
 * `null` = esa app todavía no lo sabe (iOS va después): se fija al publicar su versión con este cambio, en el MISMO commit.
 */
import type { IncomingHttpHeaders } from 'http'
import type { TerminalType } from '@prisma/client'
import { versionAlMenos } from '@/services/dashboard/receiptLayout/readiness.service'
import { parsePlatform } from '@/utils/appHeaders'
import prisma from '@/utils/prismaClient'

const POS = '2.25.88'
const TPV = '2.25.4'
export const CONTACTO_OCULTO_MIN_APP_VERSION: Partial<Record<TerminalType, string | null>> = {
  POS_ANDROID: POS,
  POS_DESKTOP: POS, // WINDOWS es la misma app
  POS_IOS: null,
  TPV_ANDROID: TPV,
  TPV_IOS: null,
}

const texto = (v: string | string[] | undefined): string | undefined => (typeof v === 'string' ? v.trim() : undefined)

/**
 * Por el NOMBRE de la versión: el número de compilación de Play no es el de la app de Windows. La terminal no manda plataforma; se
 * reconoce por su número. Sin ninguna de las dos señales no es una de nuestras apps y se tapa.
 */
export function appQueNoSabeOcultar(headers: IncomingHttpHeaders | undefined): boolean {
  if (headers?.['x-device-platform'] !== undefined) {
    const plataforma = parsePlatform(texto(headers['x-device-platform']))
    return !!plataforma && !versionAlMenos(texto(headers['x-app-version']), CONTACTO_OCULTO_MIN_APP_VERSION[`POS_${plataforma}`])
  }
  return headers?.['x-app-version-code'] !== undefined && !versionAlMenos(texto(headers['x-app-version-name']), TPV)
}

/** Un aparato que no se ve hace 30 días ya no cobra: contarlo asusta sin informar (mismo criterio que la tarjeta de sellos). */
const VISTO_EN_MS = 30 * 24 * 60 * 60 * 1000

/** Cuántos aparatos en uso del negocio siguen enseñando el contacto a todos. Agrupado por versión: no trae los aparatos. */
export async function aparatosQueEnsenanElContacto(venueId: string, ahora = new Date()): Promise<number> {
  const grupos = await prisma.terminal.groupBy({
    by: ['type', 'version'],
    where: {
      venueId,
      type: { in: Object.keys(CONTACTO_OCULTO_MIN_APP_VERSION) as TerminalType[] },
      status: { not: 'RETIRED' },
      lastHeartbeat: { gte: new Date(ahora.getTime() - VISTO_EN_MS) },
    },
    _count: { _all: true },
  })
  return grupos
    .filter(g => !versionAlMenos(g.version, CONTACTO_OCULTO_MIN_APP_VERSION[g.type]))
    .reduce((suma, g) => suma + g._count._all, 0)
}
