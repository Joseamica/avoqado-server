/**
 * D19 · rumbo A (hz:a3cf9914:D19, founder 6-dic): en «Cobrar», el CARRITO de las apps nuevas decide la «Compra mínima» del descuento de
 * cuenta (lo que la CAJERA ve es lo que se cobra) y el SERVIDOR sólo la revisa a las cajas que no saben de ella. Mismo corte por
 * cabeceras que `storeCredit/posSinSoloSaldo.ts`.
 *
 * La revisan: ANDROID (y WINDOWS, que manda ANDROID con el mismo número que Play le dio a Android) con un build mayor al último publicado
 * sin D19. No la revisan: iOS (va después), la TPV (no manda plataforma), y cualquier petición sin cabeceras, con otra plataforma o con una
 * versión ilegible. Un build local o un WINDOWS que no recibió el número de Play mandan el `versionCode` del archivo (73): cuentan como
 * viejos, y así sólo los revisa también el SERVIDOR.
 */
import type { IncomingHttpHeaders } from 'http'
import { parsePlatform, parseVersionCode } from '@/utils/appHeaders'

/**
 * 🔴 El último build de ANDROID publicado SIN D19: v2.25.72-143 (6-dic). Es el número que Play inyecta al compilar, no el `versionCode`
 * de `app/build.gradle.kts`. ANDROID publica varias veces al día: si sale otra versión SIN D19 antes que la que lo trae, súbelo a esa
 * antes de publicar el SERVIDOR (si se queda bajo, esa versión vieja cobra el descuento bajo el mínimo, como antes de D19).
 */
const ULTIMO_BUILD_ANDROID_SIN_COMPRA_MINIMA = 143

export function esPosConCompraMinima(headers: IncomingHttpHeaders | undefined): boolean {
  const raw = headers?.['x-device-platform']
  const platform = parsePlatform(typeof raw === 'string' ? raw.trim() : undefined)
  const build = parseVersionCode(headers?.['x-app-version-code'])
  return platform === 'ANDROID' && build !== undefined && build > ULTIMO_BUILD_ANDROID_SIN_COMPRA_MINIMA
}
