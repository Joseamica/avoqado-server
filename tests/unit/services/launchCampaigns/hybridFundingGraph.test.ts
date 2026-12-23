import type Stripe from 'stripe'
import { prismaMock } from '../../../__helpers__/setup'
const invoices = new Map<string, any>()
const paid = new Map<string, any[]>()
const purchases = new Map<string, any>()
let balance: any[] = []
let truncated = false
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    invoices: { retrieve: async (id: string) => invoices.get(id) },
    invoicePayments: { list: async ({ invoice }: any) => ({ data: paid.get(invoice) ?? [], has_more: false }) },
    creditNotes: { list: async () => ({ data: [], has_more: false }) },
    customers: { listBalanceTransactions: async () => ({ data: [...balance].reverse(), has_more: truncated }) },
  },
  STRIPE_DENTRO_DEL_CANDADO: {},
}))
import { hybridFundingReader } from '@/services/launchCampaigns/hybridFundingGraph'
function invoice(id: string, total: number, charge = total) {
  const value = {
    id,
    customer: 'cus',
    currency: 'mxn',
    status: 'paid',
    total,
    starting_balance: 0,
    ending_balance: 0,
    post_payment_credit_notes_amount: 0,
  } as Stripe.Invoice
  invoices.set(id, value)
  paid.set(
    id,
    charge > 0
      ? [
          {
            status: 'paid',
            currency: 'mxn',
            amount_paid: charge,
            payment: {
              type: 'charge',
              charge: { id: `ch_${id}`, paid: true, currency: 'mxn', amount: charge, amount_refunded: 0, disputed: false },
            },
          },
        ]
      : [],
  )
  return value
}
function transfer(target: string, source: string, amount: string) {
  purchases.set(target, {
    venueId: 'venue',
    stripeCustomerId: 'cus',
    quote: {
      credit: amount,
      effectiveAt: 100,
      sources: [
        {
          sourceInvoiceId: source,
          sourceCustomerId: 'cus',
          amount,
          funded: String(Number(amount) * 2),
          alreadyCredited: '0.00',
          startsAt: new Date(0).toISOString(),
          endsAt: new Date(200_000).toISOString(),
        },
      ],
    },
  })
}
/** Un movimiento del saldo del cliente, en centavos; `ending_balance` es el saldo que deja. */
const mov = (type: string, amount: number, ending_balance: number, de?: string) => ({
  customer: 'cus',
  currency: 'mxn',
  type,
  amount,
  ending_balance,
  ...(de ? { invoice: de } : {}),
})
beforeEach(() => {
  invoices.clear()
  paid.clear()
  purchases.clear()
  balance = []
  truncated = false
  prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) => purchases.get(where.initialInvoiceId) ?? null)
})
it('revalidates transferred money through multiple invoices after a partial or full source refund', async () => {
  invoice('source', 20000)
  const target = invoice('target', 0)
  transfer('target', 'source', '100.00')
  expect(await hybridFundingReader('venue').invoice(target)).toMatchObject({ funded: '100.00', impaired: false })
  paid.get('source')![0].payment.charge.amount_refunded = 10000
  expect(await hybridFundingReader('venue').invoice(target)).toMatchObject({ funded: '50.00', impaired: true })
  const descendant = invoice('descendant', 0)
  transfer('descendant', 'target', '50.00')
  expect(await hybridFundingReader('venue').invoice(descendant)).toMatchObject({ funded: '25.00', impaired: true })
  paid.get('source')![0].payment.charge.amount_refunded = 20000
  expect(await hybridFundingReader('venue').invoice(descendant)).toMatchObject({ funded: '0.00', impaired: true })
})
it('tracks overflow credit into a later invoice while preserving service and unrelated cash-funded coverage', async () => {
  invoice('source', 30000)
  const overflow = invoice('overflow', -5000)
  overflow.ending_balance = -5000
  transfer('overflow', 'source', '150.00')
  const renewal = invoice('renewal', 8000, 3000)
  renewal.starting_balance = -5000
  balance = [
    {
      id: 'credit',
      customer: 'cus',
      currency: 'mxn',
      type: 'invoice_too_small',
      amount: -5000,
      ending_balance: -5000,
      invoice: 'overflow',
    },
    { id: 'use', customer: 'cus', currency: 'mxn', type: 'applied_to_invoice', amount: 5000, ending_balance: 0, invoice: 'renewal' },
  ]
  expect(await hybridFundingReader('venue').invoice(renewal)).toMatchObject({ funded: '80.00', impaired: false })
  paid.get('source')![0].payment.charge.amount_refunded = 6000
  expect(await hybridFundingReader('venue').invoice(overflow)).toMatchObject({ funded: '100.00', impaired: true })
  expect(await hybridFundingReader('venue').invoice(renewal)).toMatchObject({ funded: '50.00', impaired: true })
  expect(await hybridFundingReader('venue').invoice(invoice('cash', 8000))).toMatchObject({ funded: '80.00', impaired: false })
})
// B4 P6, medido en Stripe de prueba: la renovación de $578.84 con $575.00 a favor. Stripe apunta los $3.84 que no cobra ANTES de aplicar
// el saldo; no lo gastan.
describe('una renovación que el saldo a favor no alcanza a cubrir por menos de $10', () => {
  function renovacion() {
    const r = invoice('renovacion', 57884, 0)
    r.starting_balance = -57500
    r.ending_balance = 384
    return r
  }

  it('queda cubierta entera; la del mes siguiente cobra lo que faltó y cubre lo suyo', async () => {
    balance = [
      mov('adjustment', -57500, -57500),
      mov('invoice_too_small', 384, -57116, 'renovacion'),
      mov('applied_to_invoice', 57500, 384, 'renovacion'),
    ]
    expect(await hybridFundingReader('venue').invoice(renovacion())).toMatchObject({
      funded: '578.84',
      impaired: false,
      creditLoss: '0.00',
    })
    const siguiente = invoice('siguiente', 57884, 58268)
    siguiente.starting_balance = 384
    balance.push(mov('applied_to_invoice', -384, 0, 'siguiente'))
    expect(await hybridFundingReader('venue').invoice(siguiente)).toMatchObject({ funded: '578.84', impaired: false })
  })

  it('si la compra que dejó ese saldo se devolvió después, queda sin cubrir en lo que perdió', async () => {
    invoice('origen', 135000)
    const compra = invoice('compra', -57500)
    compra.ending_balance = -57500
    transfer('compra', 'origen', '675.00')
    balance = [
      mov('invoice_too_small', -57500, -57500, 'compra'),
      mov('invoice_too_small', 384, -57116, 'renovacion'),
      mov('applied_to_invoice', 57500, 384, 'renovacion'),
    ]
    expect(await hybridFundingReader('venue').invoice(renovacion())).toMatchObject({ funded: '578.84', impaired: false })
    paid.get('origen')![0].payment.charge.amount_refunded = 20000
    expect(await hybridFundingReader('venue').invoice(renovacion())).toMatchObject({
      funded: '478.84',
      impaired: true,
      creditLoss: '100.00',
    })
  })
})
// B4 P6, medido en Stripe de prueba: la PRIMERA factura de una compra trae siempre UN solo movimiento. Si lo que falta es menos de $10, es un
// `invoice_too_small` con el saldo y el faltante juntos; por no leerlo, la compra quedaba pagada en $0 y sin entregar.
describe('la primera factura de una compra', () => {
  function primera(saldo: number, total: number, pagado: number, queda: number) {
    const compra = invoice('compra', total, pagado)
    compra.starting_balance = saldo
    compra.ending_balance = queda
    return compra
  }

  // En centavos: su saldo al empezar (negativo, a favor), el total y lo que pagó; luego el movimiento: tipo, monto y saldo que deja.
  it.each<[string, number, number, number, string, number, number]>([
    ['$3.00 a favor y son $8.00', -300, 800, 0, 'invoice_too_small', 800, 500],
    ['$8.00 a favor y son $13.00', -800, 1300, 0, 'invoice_too_small', 1300, 500],
    ['$575.00 a favor y son $578.84', -57500, 57884, 0, 'invoice_too_small', 57884, 384],
    ['$0.01 a favor y son $10.00', -1, 1000, 0, 'invoice_too_small', 1000, 999],
    ['sin saldo y son $5.00', 0, 500, 0, 'invoice_too_small', 500, 500],
    ['debía $3.84 y son $5.00', 384, 500, 0, 'invoice_too_small', 500, 884],
    ['debía $3.84 y son $8.00: los paga juntos', 384, 800, 1184, 'applied_to_invoice', -384, 0],
    ['su saldo alcanza y sobra', -2000, 800, 0, 'applied_to_invoice', 800, -1200],
    ['su saldo alcanza exacto', -800, 800, 0, 'applied_to_invoice', 800, 0],
    ['paga los $78.84 que faltan', -50000, 57884, 7884, 'applied_to_invoice', 50000, 0],
    ['paga los $10.00 que faltan', -56884, 57884, 1000, 'applied_to_invoice', 56884, 0],
  ])('%s: queda cubierta entera', async (_caso, saldo, total, pagado, tipo, monto, queda) => {
    balance = [...(saldo ? [mov('initial', saldo, saldo)] : []), mov(tipo, monto, queda, 'compra')]
    expect(await hybridFundingReader('venue').invoice(primera(saldo, total, pagado, queda))).toEqual({
      funded: (total / 100).toFixed(2),
      refunded: '0.00',
      settled: (pagado / 100).toFixed(2),
      disputed: false,
      impaired: false,
      creditLoss: '0.00',
    })
  })

  it('si la compra que dejó ese saldo se devolvió después, queda sin cubrir en lo que perdió', async () => {
    invoice('origen', 135000)
    const anterior = invoice('anterior', -57500)
    anterior.ending_balance = -57500
    transfer('anterior', 'origen', '675.00')
    balance = [
      mov('applied_to_invoice', 500, 0, 'vieja'), // De un saldo que empezó antes de los 100 movimientos que da Stripe: no la paga.
      mov('invoice_too_small', -57500, -57500, 'anterior'),
      mov('invoice_too_small', 57884, 384, 'compra'),
      mov('applied_to_invoice', -384, 0, 'siguiente'), // Su renovación ya cobró lo que faltó.
    ]
    const compra = primera(-57500, 57884, 0, 384)
    expect(await hybridFundingReader('venue').invoice(compra)).toMatchObject({ funded: '578.84', impaired: false })
    paid.get('origen')![0].payment.charge.amount_refunded = 20000
    expect(await hybridFundingReader('venue').invoice(compra)).toMatchObject({ funded: '478.84', impaired: true, creditLoss: '100.00' })
  })
})
it('rejects cross-tenant, cyclic, and incomplete balance evidence rather than manufacturing funding', async () => {
  const target = invoice('target', 0)
  transfer('target', 'target', '100.00')
  await expect(hybridFundingReader('venue').invoice(target)).rejects.toMatchObject({ code: 'HYBRID_FUNDING_UNVERIFIED' })
  purchases.get('target').venueId = 'other'
  await expect(hybridFundingReader('venue').invoice(target)).rejects.toMatchObject({ code: 'HYBRID_FUNDING_UNVERIFIED' })
  const renewal = invoice('renewal', 5000, 0)
  renewal.starting_balance = -5000
  balance = [
    { id: 'use', customer: 'cus', currency: 'mxn', type: 'applied_to_invoice', amount: 5000, ending_balance: 0, invoice: 'renewal' },
  ]
  truncated = true
  await expect(hybridFundingReader('venue').invoice(renewal)).rejects.toMatchObject({ code: 'HYBRID_FUNDING_UNVERIFIED' })
})
