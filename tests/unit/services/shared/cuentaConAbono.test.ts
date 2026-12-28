/**
 * D1 (hz:bfdfe409:D1): `abonoDeLaCuentaEnTx` lee el abono con la MISMA lectura que el saldo (`summarizeRefunds`). Codex r7 #6: si
 * todo lo cobrado ya se devolvió sin reabrir la cuenta (devolución por artículos, o un reembolso de antes de D19), el rechazo no dice
 * «primero devuelve el pago», porque ya no queda pago que devolver.
 */
import { Prisma } from '@prisma/client'
import { assertNoLiveTerminalCharge } from '@/services/shared/orderCancelGuard'
import {
  CUENTA_CON_ABONO,
  CUENTA_CON_ABONO_SIN_DESCUENTOS,
  CUENTA_CON_DEVOLUCION_SIN_REABRIR,
  CUENTA_DEBAJO_DE_LO_COBRADO,
  abonoDeLaCuentaEnTx,
  alBajarElTotalEnTx,
  rechazarQuitarConAbonoEnTx,
  rechazarSiTieneAbonoEnTx,
  tieneAbonoEnTx,
  totalSinPropinaDeLaCabecera,
} from '@/services/shared/cuentaConAbono'

jest.mock('@/services/shared/orderCancelGuard', () => ({ assertNoLiveTerminalCharge: jest.fn() }))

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

/** D3 «D · una sola puerta» (Codex r6): todo lo que baja el total pasa por aquí; «antes» y «nuevo» van sin propina. */
describe('alBajarElTotalEnTx', () => {
  type Cabecera = Parameters<typeof alBajarElTotalEnTx>[1]['cabecera']
  const sinPago: Cabecera = { paymentStatus: 'PENDING', paidAmount: 0, tipAmount: 0 }
  const puerta = (t: any, antes: number, nuevo: number, cabecera: Cabecera = sinPago) =>
    alBajarElTotalEnTx(t, { venueId: 'v', orderId: 'o', cabecera, antesSinPropina: antes, nuevoSinPropina: nuevo })
  beforeEach(() => (assertNoLiveTerminalCharge as jest.Mock).mockReset())

  it('si el total no baja, no consulta nada (rondas y agregar pasan como hoy)', async () => {
    const t = tx([fila('REGULAR', 999)])
    await expect(puerta(t, 100, 102)).resolves.toBeUndefined()
    await expect(puerta(t, 100, 100)).resolves.toBeUndefined()
    expect(t.payment.groupBy).not.toHaveBeenCalled()
    expect(assertNoLiveTerminalCharge).not.toHaveBeenCalled()
  })

  it('con cobros: lo cobrado es SIN propina; quedar EXACTAMENTE en lo cobrado también se rechaza (Codex r6 #2)', async () => {
    const t = tx([{ type: 'REGULAR', _sum: { amount: 30, tipAmount: 20, reopenedAmount: null, reopenedTipAmount: null } }])
    await expect(puerta(t, 100, 30)).rejects.toMatchObject({ code: CUENTA_CON_ABONO, message: CUENTA_DEBAJO_DE_LO_COBRADO })
    expect(assertNoLiveTerminalCharge).not.toHaveBeenCalled()
    await expect(puerta(t, 100, 30.01)).resolves.toBeUndefined()
    expect(assertNoLiveTerminalCharge).toHaveBeenCalledTimes(1)
  })

  it('cuenta vieja con el pago sólo en la cabecera: lo cobrado es pagado − propina (Codex r6 #4)', async () => {
    const cabecera = { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(105), tipAmount: new Prisma.Decimal(35) }
    await expect(puerta(tx([]), 100, 70, cabecera)).rejects.toMatchObject({ code: CUENTA_CON_ABONO })
    await expect(puerta(tx([]), 100, 71, cabecera)).resolves.toBeUndefined()
  })

  it('sin dinero cobrado, sólo decide la terminal', async () => {
    ;(assertNoLiveTerminalCharge as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('terminal'), { statusCode: 409 }))
    await expect(puerta(tx([]), 100, 50)).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('totalSinPropinaDeLaCabecera', () => {
  const base = { subtotal: 100, discountAmount: 10, serviceChargeAmount: 5, status: 'PENDING' }
  it('mercancía + cargo + IVA aparte, sin la propina', () => {
    expect(totalSinPropinaDeLaCabecera({ ...base, contratoDePrecio: null, taxAmount: 16 }).toNumber()).toBe(111)
    expect(totalSinPropinaDeLaCabecera({ ...base, contratoDePrecio: 'IVA_INCLUIDO', taxAmount: 16 }).toNumber()).toBe(95)
  })
})

describe('hz:97e5caff:D4: quitar lo agregado a la cuenta de una cita (`sinElAnticipo`)', () => {
  /** Un `tx` que contesta distinto si le piden dejar fuera lo «Pagado en línea» (el filtro `OR` de `reservationPrepaymentMarks`). */
  const cobros = (deLaCaja: unknown[], conAnticipo: unknown[]) =>
    ({ payment: { groupBy: jest.fn(async ({ where }: any) => (where.OR ? deLaCaja : conAnticipo)) } }) as any
  const cabecera = (paidAmount: number) => ({ paymentStatus: 'PARTIAL', paidAmount, tipAmount: 0 })
  const cuenta = { venueId: 'v', orderId: 'o' }
  const anticipo = fila('REGULAR', 100)

  it('sólo el anticipo: se deja; sin la bandera (Mesas, TPV) ese mismo cobro sigue frenando', async () => {
    const t = cobros([], [anticipo])
    await expect(rechazarQuitarConAbonoEnTx(t, { ...cuenta, sinElAnticipo: true }, cabecera(100))).resolves.toBeUndefined()
    await expect(rechazarQuitarConAbonoEnTx(t, cuenta, cabecera(100))).rejects.toMatchObject({ code: CUENTA_CON_ABONO })
  })

  it('anticipo y además un abono de la caja: no', async () => {
    const t = cobros([fila('REGULAR', 50)], [fila('REGULAR', 150)])
    await expect(rechazarQuitarConAbonoEnTx(t, { ...cuenta, sinElAnticipo: true }, cabecera(150))).rejects.toMatchObject({
      code: CUENTA_CON_ABONO,
    })
  })

  it('el resumen dice más de lo que explican los cobros (un pago anotado sólo ahí): no', async () => {
    const t = cobros([], [anticipo])
    await expect(rechazarQuitarConAbonoEnTx(t, { ...cuenta, sinElAnticipo: true }, cabecera(130))).rejects.toMatchObject({
      code: CUENTA_CON_ABONO,
    })
  })
})
