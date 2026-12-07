/**
 * D1 (hz:bfdfe409:D1): `abonoDeLaCuentaEnTx` lee el abono con la MISMA lectura que el saldo (`summarizeRefunds`). Codex r7 #6: si
 * todo lo cobrado ya se devolvió sin reabrir la cuenta (devolución por artículos, o un reembolso de antes de D19), el rechazo no dice
 * «primero devuelve el pago», porque ya no queda pago que devolver.
 */
import {
  CUENTA_CON_ABONO,
  CUENTA_CON_ABONO_SIN_DESCUENTOS,
  CUENTA_CON_DEVOLUCION_SIN_REABRIR,
  abonoDeLaCuentaEnTx,
  rechazarSiTieneAbonoEnTx,
  tieneAbonoEnTx,
} from '@/services/shared/cuentaConAbono'

const fila = (type: string, amount: number, reopenedAmount: number | null = null) => ({
  type,
  _sum: { amount, tipAmount: 0, reopenedAmount, reopenedTipAmount: reopenedAmount === null ? null : 0 },
})
const tx = (grupos: unknown[]) => ({ payment: { groupBy: jest.fn().mockResolvedValue(grupos) } }) as any

describe('abonoDeLaCuentaEnTx', () => {
  it('sin cobros: no hay abono', async () => {
    await expect(abonoDeLaCuentaEnTx(tx([]), 'v', { id: 'o' })).resolves.toBeNull()
  })

  it('un cobro sin devolver: ABONO, con «primero devuelve el pago»', async () => {
    const t = tx([fila('REGULAR', 40)])
    await expect(abonoDeLaCuentaEnTx(t, 'v', { id: 'o' })).resolves.toBe('ABONO')
    await expect(rechazarSiTieneAbonoEnTx(t, 'v', { id: 'o' })).rejects.toMatchObject({
      message: CUENTA_CON_ABONO_SIN_DESCUENTOS,
      code: CUENTA_CON_ABONO,
    })
  })

  it('abono devuelto que reabre la cuenta (D19): sin abono, acepta descuentos', async () => {
    const t = tx([fila('REGULAR', 40), fila('REFUND', -40, 40)])
    await expect(abonoDeLaCuentaEnTx(t, 'v', { id: 'o' })).resolves.toBeNull()
    await expect(tieneAbonoEnTx(t, 'v', { id: 'o' })).resolves.toBe(false)
    await expect(rechazarSiTieneAbonoEnTx(t, 'v', { id: 'o' })).resolves.toBeUndefined()
  })

  it('Codex r7 #6: todo devuelto POR ARTÍCULOS (no reabre): sigue rechazado, pero con el texto que no pide devolver otra vez', async () => {
    const t = tx([fila('REGULAR', 40), fila('REFUND', -40, null)])
    await expect(abonoDeLaCuentaEnTx(t, 'v', { id: 'o' })).resolves.toBe('DEVUELTO_SIN_REABRIR')
    await expect(rechazarSiTieneAbonoEnTx(t, 'v', { id: 'o' })).rejects.toMatchObject({
      message: CUENTA_CON_DEVOLUCION_SIN_REABRIR,
      code: CUENTA_CON_ABONO,
    })
  })

  it('una parte devuelta por artículos y otro cobro vivo: ABONO (todavía hay un pago que devolver)', async () => {
    const t = tx([fila('REGULAR', 70), fila('REFUND', -40, null)])
    await expect(abonoDeLaCuentaEnTx(t, 'v', { id: 'o' })).resolves.toBe('ABONO')
  })
})
