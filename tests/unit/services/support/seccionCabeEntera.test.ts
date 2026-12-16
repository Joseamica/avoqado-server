/**
 * Permisos 4c (hz:a3cf9914:D28, Codex r8 a r11) · guías que llevan a una sección del POS (Ventas, Inventario o Caja):
 *  1. A quien puede abrir la sección (tiene la casilla y lo demás que pide la guía, como el POS), 4c no le quita los pasos: si la
 *     guía cabe entera con todos los permisos, cabe entera también con sólo los suyos, sin plan ni funciones prendidas, con cada
 *     aviso previo (reenvío, versión vieja, versión vieja con la oferta de una persona). A quien tiene la casilla pero le falta
 *     otro permiso de la guía el POS tampoco le abre la sección: es el caso 2 (Codex r11 #1, direccion.md).
 *  2. A quien le falta SÓLO la casilla, la respuesta (entera o como tarjeta) siempre le dice cuál pedir. Los pasos lo llevarían
 *     a una pantalla que no puede abrir: la tarjeta con el aviso es la respuesta correcta (direccion.md, «Tras Codex r10»).
 * Con dos guías, que la segunda salga como tarjeta es el diseño de siempre (T-F6) y aquí no se mide.
 */
import type { HelpAccess } from '@/services/support/access.service'
import { literalSupportAnswer } from '@/services/support/hybrid.service'
import { loadSupportLibrary } from '@/services/support/knowledge.service'
import type { LibraryGuide } from '@/services/support/knowledge.service'
import {
  SUPPORT_GUIDE_TOO_LONG,
  SUPPORT_GUIDE_TOO_LONG_MANUAL,
  SUPPORT_HANDOFF_OFFER,
  SUPPORT_SEND_RETRY_NOTICE,
  supportOldVersion,
} from '@/services/support/texts'

const todo = new Proxy({}, { get: () => ({ included: true }) }) as HelpAccess['features']
const prendidas = new Proxy({}, { get: () => true }) as HelpAccess['activations']
const acceso = (permissions: string[], conPlan: boolean): HelpAccess => ({
  permissions,
  features: conPlan ? todo : {},
  activations: conPlan ? prendidas : {},
  fingerprint: 'x',
  role: 'CASHIER',
})
const tarjeta = (texto: string) => texto.includes(SUPPORT_GUIDE_TOO_LONG) || texto.includes(SUPPORT_GUIDE_TOO_LONG_MANUAL)
const NOMBRE: Record<string, string> = {
  'payments:pos-section': 'Ventas',
  'inventory:pos-section': 'Inventario',
  'cash-drawer:pos-section': 'Caja',
}
/** Los avisos que pueden ir antes de la guía (worker.service: reenvío y versión vieja, con o sin la oferta de una persona). */
const AVISOS: [string, (g: LibraryGuide) => string | null][] = [
  ['ninguno', () => ''],
  ['reenvío', () => SUPPORT_SEND_RETRY_NOTICE],
  ['versión vieja', g => (g.versionMin ? supportOldVersion(g.versionMin) : null)],
  ['versión vieja y persona', g => (g.versionMin ? `${supportOldVersion(g.versionMin)}\n\n${SUPPORT_HANDOFF_OFFER}` : null)],
]

describe('guías con casilla de sección en WhatsApp', () => {
  const guias = loadSupportLibrary().filter(g => g.requiredPermissions.some(p => p in NOMBRE))

  it('hay guías que revisar', () => expect(guias.length).toBeGreaterThan(20))

  it('la prueba reconoce las dos tarjetas (pública e interna)', () => {
    expect(tarjeta(`Título\n${SUPPORT_GUIDE_TOO_LONG_MANUAL}`)).toBe(true)
    expect(tarjeta(`Título\n${SUPPORT_GUIDE_TOO_LONG}`)).toBe(true)
  })

  it.each(AVISOS)('con la sección abierta, 4c no le quita los pasos (aviso previo: %s)', (_nombre, aviso) => {
    const pierden = guias
      .filter(g => aviso(g) !== null)
      .filter(g => !tarjeta(literalSupportAnswer([g], acceso(['*:*'], true), aviso(g)!)))
      .filter(g => tarjeta(literalSupportAnswer([g], acceso(g.requiredPermissions, false), aviso(g)!)))
      .map(g => g.id)
    expect(pierden).toEqual([])
  })

  it.each(AVISOS)('sin la casilla, la respuesta dice cuál pedir (aviso previo: %s)', (_nombre, aviso) => {
    const callan = guias
      .filter(g => aviso(g) !== null)
      .filter(g => {
        const sinCasilla = g.requiredPermissions.filter(p => !(p in NOMBRE))
        const casilla = g.requiredPermissions.find(p => p in NOMBRE)!
        return !literalSupportAnswer([g], acceso(sinCasilla, true), aviso(g)!).includes(`la casilla «${NOMBRE[casilla]}»`)
      })
      .map(g => g.id)
    expect(callan).toEqual([])
  })

  it('hay guías de sección con versión mínima, así el aviso de versión vieja sí se prueba', () =>
    expect(guias.some(g => g.versionMin)).toBe(true))
})
