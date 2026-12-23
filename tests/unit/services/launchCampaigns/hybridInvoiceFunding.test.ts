import { invoiceFunding } from '@/services/launchCampaigns/hybridInvoiceFunding'
const invoice = {
  status: 'paid',
  currency: 'mxn',
  total: 10000,
  starting_balance: 0,
  ending_balance: 0,
  post_payment_credit_notes_amount: 0,
}
const charge = { id: 'ch_test', amount: 10000, amount_refunded: 0, disputed: false, paid: true, currency: 'mxn' }
const payment = { status: 'paid', amount_paid: 10000, currency: 'mxn', payment: { type: 'charge', charge } }
describe('confirmed invoice funding in pesos', () => {
  it('requires actually observed funding rather than a paid status alone', () => {
    expect(invoiceFunding(invoice as any, [], [], '0')).toMatchObject({ funded: '0.00', refunded: '0.00' })
    expect(invoiceFunding(invoice as any, [payment as any], [], '0')).toMatchObject({ funded: '100.00' })
  })
  it('includes applied prepaid balance and transferred credit without attributing inherited debt to new service', () => {
    expect(
      invoiceFunding(
        { ...invoice, total: 7000, starting_balance: -2000, ending_balance: 0 } as any,
        [{ ...payment, amount_paid: 5000, payment: { type: 'charge', charge: { ...charge, amount: 5000 } } } as any],
        [],
        '30',
      ),
    ).toMatchObject({ funded: '100.00' })
    expect(
      invoiceFunding(
        { ...invoice, starting_balance: 1000 } as any,
        [{ ...payment, amount_paid: 11000, payment: { type: 'charge', charge: { ...charge, amount: 11000 } } } as any],
        [],
        '0',
      ),
    ).toMatchObject({ funded: '100.00' })
  })
  it('counts a refund linked to a credit note once and adds balance credits separately', () => {
    const refundedPayment = { ...payment, payment: { type: 'charge', charge: { ...charge, amount_refunded: 2500 } } }
    const note = { status: 'issued', post_payment_amount: 4000, refunds: [{ amount_refunded: 2500 }] }
    expect(
      invoiceFunding({ ...invoice, post_payment_credit_notes_amount: 4000 } as any, [refundedPayment as any], [note as any], '0'),
    ).toMatchObject({ refunded: '40.00' })
  })
  it('rejects a disputed, unresolved or split charge rather than guessing credit allocation', () => {
    expect(() =>
      invoiceFunding(invoice as any, [{ ...payment, payment: { type: 'charge', charge: { ...charge, disputed: true } } } as any], [], '0'),
    ).toThrow()
    expect(() =>
      invoiceFunding(invoice as any, [{ ...payment, payment: { type: 'charge', charge: 'ch_unexpanded' } } as any], [], '0'),
    ).toThrow()
    expect(() => invoiceFunding(invoice as any, [{ ...payment, amount_paid: 9000 } as any], [], '0')).toThrow()
  })
  const cobro = (amount: number, devuelto = 0) => ({
    ...payment,
    amount_paid: amount,
    payment: { type: 'charge', charge: { ...charge, amount, amount_refunded: devuelto } },
  })
  // B4 P6: con esto, y no con lo que también cubrió un crédito, se compara lo devuelto de una compra que no se entregó.
  it.each<[string, object, object[], object[], string, { funded: string; refunded: string; settled: string }]>([
    ['con tarjeta sola', {}, [cobro(10000)], [], '0', { funded: '100.00', refunded: '0.00', settled: '100.00' }],
    [
      'con crédito de su plan anterior',
      { total: 7000 },
      [cobro(7000, 7000)],
      [],
      '30',
      { funded: '100.00', refunded: '70.00', settled: '70.00' },
    ],
    ['con saldo a favor', { starting_balance: -2000 }, [cobro(8000)], [], '0', { funded: '100.00', refunded: '0.00', settled: '80.00' }],
    [
      'con una nota de crédito: lo devuelto no baja lo que se cobró',
      { post_payment_credit_notes_amount: 4000 },
      [cobro(10000, 2500)],
      [{ status: 'issued', post_payment_amount: 4000, refunds: [{ amount_refunded: 2500 }] }],
      '0',
      { funded: '100.00', refunded: '40.00', settled: '100.00' },
    ],
    ['sin pagar', { status: 'open' }, [cobro(10000)], [], '0', { funded: '0.00', refunded: '0.00', settled: '0.00' }],
  ])('lo que se le cobró a su tarjeta: %s', (_caso, cambios, pagos, notas, credito, leido) => {
    expect(invoiceFunding({ ...invoice, ...cambios } as any, pagos as any, notas as any, credito)).toEqual(leido)
  })
  // B4 P6, medido en Stripe de prueba: lo que falta por menos de $10 no se cobra; la factura queda pagada y se suma al siguiente cobro.
  describe('lo que Stripe pasó al siguiente cobro', () => {
    const renovacion = { ...invoice, total: 57884, starting_balance: -57500, ending_balance: 384 }

    it('cuenta como cubierto: una renovación con $575.00 a favor y una compra a la que su crédito le deja $0.01', () => {
      expect(invoiceFunding(renovacion as any, [], [], '0')).toEqual({ funded: '578.84', refunded: '0.00', settled: '0.00' })
      expect(invoiceFunding({ ...invoice, total: 1, ending_balance: 1 } as any, [], [], '578.83')).toEqual({
        funded: '578.84',
        refunded: '0.00',
        settled: '0.00',
      })
    })

    it('al mes siguiente se cobra junto (58268) y ese mes cubre lo suyo, no más', () => {
      const siguiente = { ...invoice, total: 57884, starting_balance: 384, ending_balance: 0 }
      expect(invoiceFunding(siguiente as any, [cobro(58268) as any], [], '0')).toMatchObject({ funded: '578.84' })
      // Lo que ya debía no cuenta otra vez: aquí sólo se pasaron $0.01.
      const otra = { ...invoice, total: 1, starting_balance: 384, ending_balance: 385 }
      expect(invoiceFunding(otra as any, [], [], '578.83')).toMatchObject({ funded: '578.84' })
      expect(invoiceFunding({ ...otra, total: 384, ending_balance: 385 } as any, [], [], '0')).toMatchObject({ funded: '0.01' })
    })

    it('con $10.00 o más de faltante sigue sin cubrirse', () => {
      const conFaltante = (centavos: number) => ({ ...renovacion, starting_balance: centavos - 57884, ending_balance: centavos })
      expect(invoiceFunding(conFaltante(999) as any, [], [], '0')).toMatchObject({ funded: '578.84' })
      expect(invoiceFunding(conFaltante(1000) as any, [], [], '0')).toMatchObject({ funded: '568.84' })
    })
  })
  it('gives no credit for an unpaid invoice and rejects currency mismatch', () => {
    expect(invoiceFunding({ ...invoice, status: 'open' } as any, [payment as any], [], '0')).toMatchObject({ funded: '0.00' })
    expect(() => invoiceFunding({ ...invoice, currency: 'usd' } as any, [payment as any], [], '0')).toThrow()
  })
})
