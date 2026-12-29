/**
 * hz:3d4be3d8:D3 · La ventana de días y horas de un descuento. La tabla `ventanaDeDescuento.json` es la MISMA, byte por byte, que corre
 * ANDROID (`AutomaticosDeCaja`): la caja y el SERVIDOR tienen que decir lo mismo del mismo instante. Se cambia en los dos repos a la vez.
 */
import { isWithinVenueSchedule } from '@/utils/datetime'
import casos from '../../fixtures/ventanaDeDescuento.json'

describe('ventana de un descuento: la tabla que comparte con ANDROID', () => {
  it('trae los 32 casos', () => expect(casos).toHaveLength(32))

  it.each(casos)('$caso', ({ regla, instanteUtc, zona, vigente }) => {
    expect(isWithinVenueSchedule(regla, new Date(instanteUtc), zona)).toBe(vigente)
  })
})
