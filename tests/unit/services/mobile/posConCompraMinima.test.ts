/**
 * D19 · rumbo A (hz:a3cf9914:D19, founder 6-dic): ¿la caja que llama ya revisa la «Compra mínima» en su carrito? Sólo ANDROID (y
 * WINDOWS, que manda ANDROID) con un build mayor al 143 (v2.25.72-143, el último publicado sin D19). iOS todavía no lo revisa (va
 * después); sin cabeceras, con otra plataforma o con una versión ilegible, cuenta como caja que no lo revisa.
 */
import { esPosConCompraMinima } from '@/services/mobile/posConCompraMinima'

const pos = (platform?: string, versionCode?: string) => ({
  ...(platform === undefined ? {} : { 'x-device-platform': platform }),
  ...(versionCode === undefined ? {} : { 'x-app-version-code': versionCode }),
})

it.each([
  ['ANDROID', '73', false], // el `versionCode` del archivo: un build local o un WINDOWS sin el número de Play
  ['ANDROID', '143', false],
  ['ANDROID', '144', true],
  ['android', '144', true],
  ['IOS', '500', false], // iOS va después
  ['DESKTOP', '500', false],
  ['ANDROID', 'abc', false],
  ['ANDROID', undefined, false],
  [undefined, '144', false], // la TPV no manda plataforma
] as const)('%s build %s → revisa el mínimo en su carrito: %s', (platform, versionCode, revisa) => {
  expect(esPosConCompraMinima(pos(platform, versionCode))).toBe(revisa)
})

it('sin cabeceras → no lo revisa', () => {
  expect(esPosConCompraMinima({})).toBe(false)
  expect(esPosConCompraMinima(undefined)).toBe(false)
})
