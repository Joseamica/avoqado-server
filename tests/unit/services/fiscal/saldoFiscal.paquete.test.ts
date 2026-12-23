/**
 * hz:433063d4:D18 · la nota de crédito NO cambia con un paquete en la cuenta (dirección B del founder): `saldoFiscal` queda como estaba.
 * Esto sólo LEE esa regla con la fila que deja «Devolver paquete»: su asiento es por renglones, así que la nota sale por el renglón del
 * paquete con su importe; una devolución por importe se reparte como en cualquier venta.
 */
import { refundedItemsDe } from '@/services/fiscal/cfdiCreditNote.service'
import { repartoDeLaDevolucion } from '@/services/fiscal/saldoFiscal'

// Shake $100 al 0 % y paquete $1,000 al 16 %: con tasas distintas se ve a cuál se va la nota.
const ctx = {
  montosPorRenglon: new Map([
    ['shake', { totalCents: 10000, porTratamiento: { IVA_0: 10000 } }],
    ['pk', { totalCents: 100000, porTratamiento: { IVA_16: 100000 } }],
  ]),
  acreditadoPorRenglon: new Map(),
  saldo: {
    IVA_0: { baseCents: 10000, ivaCents: 0, totalCents: 10000 },
    IVA_16: { baseCents: 86207, ivaCents: 13793, totalCents: 100000 },
  },
}
/** La fila REFUND como la escribe la puerta (`issueRefund` con `paquete`). */
const filaDeLaPuerta = {
  originalPaymentId: 'cobro',
  refundedItems: [{ orderItemId: 'pk', productId: null, productName: '10 clases', quantity: 1, amount: 700, amountCents: 70000 }],
}

describe('la nota de una cuenta con paquete', () => {
  it('nota de la puerta (renglón del paquete, 70000) → ese renglón', () => {
    const reparto = repartoDeLaDevolucion({ salesRefundCents: 70000, refundedItems: refundedItemsDe(filaDeLaPuerta), congelado: null }, ctx)
    expect(reparto).toEqual({
      modalidad: 'POR_ARTICULOS',
      brutoPorTratamiento: { IVA_16: 70000 },
      porRenglon: [{ orderItemId: 'pk', totalCents: 70000, porTratamiento: { IVA_16: 70000 } }],
    })
  })

  it('por importe: en proporción a lo que queda de cada tasa, como en cualquier venta', () => {
    const reparto = repartoDeLaDevolucion({ salesRefundCents: 11000, refundedItems: refundedItemsDe({}), congelado: null }, ctx)
    expect(reparto).toEqual({ modalidad: 'POR_IMPORTE', brutoPorTratamiento: { IVA_0: 1000, IVA_16: 10000 } })
  })
})
