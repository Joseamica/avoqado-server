import { Prisma } from '@prisma/client'

import { CUENTA_CON_ABONO_SIN_SEPARAR, CUENTA_DEVUELTA_SIN_SEPARAR, textoAlPartirCuentaConPagoEnTx } from '@/services/shared/cuentaConAbono'

/**
 * hz:26a49023:D7: con un abono, «Separar» y «dividir por puesto» decían «ya pagada» aunque la cuenta todavía debe. Sólo cambia el
 * texto: lo que se rechaza sigue igual.
 */
const textos = {
  pagada: 'No se puede separar una cuenta ya pagada',
  conAbono: CUENTA_CON_ABONO_SIN_SEPARAR,
  devuelto: CUENTA_DEVUELTA_SIN_SEPARAR,
}

function txCon(cobros: Array<{ type: string; amount: number; reopenedAmount?: number }>) {
  const groupBy = jest.fn().mockResolvedValue(
    cobros.map(c => ({
      type: c.type,
      _sum: {
        amount: new Prisma.Decimal(c.amount),
        tipAmount: new Prisma.Decimal(0),
        reopenedAmount: new Prisma.Decimal(c.reopenedAmount ?? 0),
        reopenedTipAmount: new Prisma.Decimal(0),
      },
    })),
  )
  return { tx: { payment: { groupBy } } as unknown as Prisma.TransactionClient, groupBy }
}

describe('textoAlPartirCuentaConPagoEnTx', () => {
  it('cuenta PAGADA: sigue diciendo «ya pagada» y no consulta los cobros', async () => {
    const { tx, groupBy } = txCon([])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PAID', paidAmount: 150 }, textos)
    expect(texto).toBe(textos.pagada)
    expect(groupBy).not.toHaveBeenCalled()
  })

  it('cuenta con un abono de $20 que todavía debe: dice que ya tiene un pago, no «ya pagada»', async () => {
    const { tx } = txCon([{ type: 'REGULAR', amount: 20 }])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PARTIAL', paidAmount: 20 }, textos)
    expect(texto).toBe(CUENTA_CON_ABONO_SIN_SEPARAR)
    expect(texto).not.toMatch(/ya pagada/)
  })

  it('abono registrado que la cabecera aún no refleja (PENDING con cobro): también «ya tiene un pago»', async () => {
    const { tx } = txCon([{ type: 'REGULAR', amount: 20 }])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PENDING', paidAmount: 0 }, textos)
    expect(texto).toBe(CUENTA_CON_ABONO_SIN_SEPARAR)
  })

  it('cuenta vieja con el pago sólo en la cabecera (PARTIAL $20, sin cobros): «ya tiene un pago»', async () => {
    const { tx } = txCon([])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PARTIAL', paidAmount: 20 }, textos)
    expect(texto).toBe(CUENTA_CON_ABONO_SIN_SEPARAR)
  })

  it('abono devuelto y la cuenta vuelve a deber (PARTIAL $0): dice que el pago ya se devolvió', async () => {
    const { tx } = txCon([
      { type: 'REGULAR', amount: 20 },
      { type: 'REFUND', amount: -20, reopenedAmount: 20 },
    ])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PARTIAL', paidAmount: 0 }, textos)
    expect(texto).toBe(CUENTA_DEVUELTA_SIN_SEPARAR)
  })

  it('pago devuelto sin reabrir (por artículos): dice que el pago ya se devolvió', async () => {
    const { tx } = txCon([
      { type: 'REGULAR', amount: 20 },
      { type: 'REFUND', amount: -20 },
    ])
    const texto = await textoAlPartirCuentaConPagoEnTx(tx, 'v', { id: 'o', paymentStatus: 'PARTIAL', paidAmount: 20 }, textos)
    expect(texto).toBe(CUENTA_DEVUELTA_SIN_SEPARAR)
  })

  it('ningún texto con abono pide «primero devuelve el pago»: devolverlo no destraba separar', () => {
    expect(CUENTA_CON_ABONO_SIN_SEPARAR).not.toMatch(/devuelve el pago/)
    expect(CUENTA_DEVUELTA_SIN_SEPARAR).not.toMatch(/devuelve el pago/)
  })
})
