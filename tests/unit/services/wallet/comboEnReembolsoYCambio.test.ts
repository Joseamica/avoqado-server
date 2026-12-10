/**
 * S3 (hz:ca384958:D3): el reembolso por artículos y el Cambio sobre una venta con la fila de un combo. Límite declarado (r7 #10):
 * la fila del combo pesa sobre el RENGLÓN, no sobre las piezas regaladas; devolver una pieza devuelve su parte de lo cobrado por el
 * renglón, igual que hoy con el premio de una parte.
 */
import { cobradoPorRenglon, type RenglonDeMezcla } from '../../../../src/services/fiscal/mezclaDeOrden'
import { nuevoRepartoDirigido } from '../../../../src/services/shared/repartoDescuento'
import { parteDeUnidades } from '../../../../src/services/shared/parteDeUnidades'
import { pieceValuesCents } from '../../../../src/services/exchanges/exchangeCalculator'

/** Un renglón de 3 cafés de $45. */
const cafes: RenglonDeMezcla = {
  id: 'cafe',
  quantity: 3,
  unitPrice: 45,
  total: 135,
  discountAmount: 0,
  orderPromotionId: null,
  isCortesia: false,
  ivaTratamiento: null,
  product: { taxRate: 0.16, ivaTratamiento: 'IVA_16' as const },
}

/** Lo que cobró el renglón con la fila del premio (`regaladoPesos` dirigidos al renglón). */
function cobradoDelRenglon(regaladoPesos: number): number {
  const reparto = nuevoRepartoDirigido(regaladoPesos, { cafe: regaladoPesos }, { espejo: false, regalo: true })
  const c = cobradoPorRenglon([cafes], { discountAmount: regaladoPesos, orderDiscounts: [{ amount: regaladoPesos, reparto }] })
  expect(c.atribuible).toBe(true)
  return c.renglones[0].cents
}

describe('S3 · la fila del combo en el reembolso por artículos y el Cambio', () => {
  it('reembolsar un café de un renglón de 3 cafés con 2 regalados por un combo devuelve un tercio de lo cobrado por el renglón, como hoy con el premio de una parte', () => {
    const conCombo = cobradoDelRenglon(90)
    expect(conCombo).toBe(4500)
    expect(parteDeUnidades(conCombo, 3, 0, 1)).toBe(1500)

    const conUnaParte = cobradoDelRenglon(45)
    expect(conUnaParte).toBe(9000)
    expect(parteDeUnidades(conUnaParte, 3, 0, 1)).toBe(3000)
  })

  it('el Cambio de ese café, lo mismo', () => {
    expect(pieceValuesCents(cobradoDelRenglon(90), 3, 0, 0, 1)).toEqual([1500])
    expect(pieceValuesCents(cobradoDelRenglon(45), 3, 0, 0, 1)).toEqual([3000])
  })
})
