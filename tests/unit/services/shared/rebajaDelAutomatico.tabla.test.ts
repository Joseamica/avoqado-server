// hz:2eb4740a:D14 — la misma tabla corre en los tres repos: caja y SERVIDOR sacan la misma rebaja y eligen la misma regla.
import tabla from '../../../fixtures/rebajaDelAutomatico.json'
import { compararReglas, rebajaDelAutomaticoCents, ReglaQueCompite, Rebaja } from '@/services/shared/descuentoSoloEnLaCaja'

describe('rebaja del descuento automático', () => {
  it.each(tabla.rebaja as unknown as [Rebaja, number, number, number | null, number][])(
    '%j sobre %i ¢ (%i piezas, %s g) → %i ¢',
    (regla, base, piezas, gramos, rebaja) => {
      expect(rebajaDelAutomaticoCents(regla, base, { piezas, gramos })).toBe(rebaja)
    },
  )

  it.each(tabla.gana as unknown as [number, ReglaQueCompite[], string][])('a %i ¢, de %j gana %s', (precio, lista, gana) => {
    // En los dos órdenes: el ganador no depende de cómo llegaron.
    for (const orden of [lista, [...lista].reverse()]) {
      expect([...orden].sort((a, b) => compararReglas(a, b, precio))[0].id).toBe(gana)
    }
  })
})
