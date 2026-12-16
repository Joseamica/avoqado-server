/**
 * Permisos 4c (hz:a3cf9914:D28, Codex r8 a r10) · guías que llevan a una sección del POS (Ventas, Inventario o Caja):
 *  1. A quien SÍ tiene la casilla, 4c no le quita los pasos: si la guía cabe entera con todos los permisos, cabe entera también
 *     con sólo los suyos, sin plan ni funciones prendidas (los avisos de siempre) y con el aviso de reenvío.
 *  2. A quien le falta SÓLO la casilla, la respuesta (entera o como tarjeta) siempre le dice cuál pedir. Los pasos lo llevarían
 *     a una pantalla que no puede abrir: la tarjeta con el aviso es la respuesta correcta (direccion.md, «Tras Codex r10»).
 * Con dos guías, que la segunda salga como tarjeta es el diseño de siempre (T-F6) y aquí no se mide.
 */
import type { HelpAccess } from '@/services/support/access.service'
import { literalSupportAnswer } from '@/services/support/hybrid.service'
import { loadSupportLibrary } from '@/services/support/knowledge.service'
import { SUPPORT_GUIDE_TOO_LONG, SUPPORT_GUIDE_TOO_LONG_MANUAL, SUPPORT_SEND_RETRY_NOTICE } from '@/services/support/texts'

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

describe('guías con casilla de sección en WhatsApp', () => {
  const guias = loadSupportLibrary().filter(g => g.requiredPermissions.some(p => p in NOMBRE))

  it('hay guías que revisar', () => expect(guias.length).toBeGreaterThan(20))

  it('la prueba reconoce las dos tarjetas (pública e interna)', () => {
    expect(tarjeta(`Título\n${SUPPORT_GUIDE_TOO_LONG_MANUAL}`)).toBe(true)
    expect(tarjeta(`Título\n${SUPPORT_GUIDE_TOO_LONG}`)).toBe(true)
  })

  it.each(['', SUPPORT_SEND_RETRY_NOTICE])('con la casilla, 4c no le quita los pasos (aviso previo: «%s»)', notice => {
    const pierden = guias
      .filter(g => !tarjeta(literalSupportAnswer([g], acceso(['*:*'], true), notice)))
      .filter(g => tarjeta(literalSupportAnswer([g], acceso(g.requiredPermissions, false), notice)))
      .map(g => g.id)
    expect(pierden).toEqual([])
  })

  it.each(['', SUPPORT_SEND_RETRY_NOTICE])('sin la casilla, la respuesta dice cuál pedir (aviso previo: «%s»)', notice => {
    const callan = guias
      .filter(g => {
        const sinCasilla = g.requiredPermissions.filter(p => !(p in NOMBRE))
        const casilla = g.requiredPermissions.find(p => p in NOMBRE)!
        return !literalSupportAnswer([g], acceso(sinCasilla, true), notice).includes(`la casilla «${NOMBRE[casilla]}»`)
      })
      .map(g => g.id)
    expect(callan).toEqual([])
  })
})
