/**
 * Permisos 4c (hz:a3cf9914:D28, Codex r8 y r9): una guía que lleva a una sección del POS (Ventas, Inventario o Caja) y cabe
 * entera en WhatsApp sigue cabiendo entera con TODOS sus avisos (la casilla que falta, el plan y la función apagada) y con el aviso
 * de reenvío. Si un aviso o un renglón nuevo la saca del tope, a quien justo le falta la casilla le llega la tarjeta sin los pasos.
 * Con dos guías, que la segunda salga como tarjeta es el diseño de siempre (T-F6) y aquí no se mide.
 */
import type { HelpAccess } from '@/services/support/access.service'
import { literalSupportAnswer } from '@/services/support/hybrid.service'
import { loadSupportLibrary } from '@/services/support/knowledge.service'
import { SUPPORT_GUIDE_TOO_LONG, SUPPORT_SEND_RETRY_NOTICE } from '@/services/support/texts'

const conTodo: HelpAccess = {
  permissions: ['*:*'],
  features: new Proxy({}, { get: () => ({ included: true }) }) as HelpAccess['features'],
  activations: new Proxy({}, { get: () => true }) as HelpAccess['activations'],
  fingerprint: 'con-todo',
  role: 'OWNER',
}
const sinNada: HelpAccess = { permissions: [], features: {}, activations: {}, fingerprint: 'sin-nada', role: 'CASHIER' }
const tarjeta = (texto: string) => texto.includes(SUPPORT_GUIDE_TOO_LONG)

describe('guías con casilla de sección: los avisos no les quitan los pasos', () => {
  const guias = loadSupportLibrary().filter(g => g.requiredPermissions.some(p => p.endsWith(':pos-section')))

  it('hay guías que revisar', () => expect(guias.length).toBeGreaterThan(20))

  it.each(['', SUPPORT_SEND_RETRY_NOTICE])('si cabe entera con todo, cabe con todos sus avisos (aviso previo: «%s»)', notice => {
    const pierden = guias
      .filter(g => !tarjeta(literalSupportAnswer([g], conTodo, notice)))
      .filter(g => tarjeta(literalSupportAnswer([g], sinNada, notice)))
      .map(g => g.id)
    expect(pierden).toEqual([])
  })
})
