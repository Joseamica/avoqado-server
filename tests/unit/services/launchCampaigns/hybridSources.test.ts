import { prismaMock } from '../../../__helpers__/setup'
const retrieve = jest.fn()
const payments = jest.fn()
const notes = jest.fn()
const invoiceRetrieve = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    invoices: { retrieve: (...args: unknown[]) => invoiceRetrieve(...args) },
    subscriptions: { retrieve: (...args: unknown[]) => retrieve(...args) },
    invoicePayments: { list: (...args: unknown[]) => payments(...args) },
    creditNotes: { list: (...args: unknown[]) => notes(...args) },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
}))
import { readHybridCreditSource, tarjetaQueHereda } from '@/services/launchCampaigns/hybridSources'
const now = Math.floor(Date.now() / 1000)
const invoice = {
  id: 'in_source',
  customer: 'cus_test',
  status: 'paid',
  currency: 'mxn',
  total: 10000,
  starting_balance: 0,
  ending_balance: 0,
  post_payment_credit_notes_amount: 0,
  lines: {
    has_more: false,
    data: [
      {
        amount: 10000,
        parent: { subscription_item_details: { subscription_item: 'si_test' } },
        period: { start: now - 86400 * 10, end: now + 86400 * 10 },
      },
    ],
  },
}
beforeEach(() => {
  retrieve.mockReset().mockResolvedValue({
    id: 'sub_source',
    customer: 'cus_test',
    status: 'active',
    latest_invoice: invoice,
    items: { data: [{ id: 'si_test', current_period_start: now - 86400 * 10, current_period_end: now + 86400 * 10 }], has_more: false },
  })
  payments.mockReset().mockResolvedValue({
    has_more: false,
    data: [
      {
        status: 'paid',
        amount_paid: 10000,
        currency: 'mxn',
        payment: {
          type: 'charge',
          charge: { id: 'ch_test', amount: 10000, amount_refunded: 0, disputed: false, paid: true, currency: 'mxn' },
        },
      },
    ],
  })
  notes.mockReset().mockResolvedValue({ has_more: false, data: [] })
  prismaMock.hybridCreditAllocation.aggregate.mockResolvedValue({ _sum: { amount: null } })
  prismaMock.hybridPurchase.findUnique.mockResolvedValue(null)
})
describe('credit source verification', () => {
  it('does not prorate a one-time invoice fee as unused recurring service', async () => {
    const sub = await retrieve()
    retrieve.mockResolvedValue({
      ...sub,
      latest_invoice: {
        ...invoice,
        total: 20000,
        lines: { ...invoice.lines, data: [...invoice.lines.data, { amount: 10000, period: invoice.lines.data[0].period }] },
      },
    })
    payments.mockResolvedValue({
      has_more: false,
      data: [
        {
          status: 'paid',
          amount_paid: 20000,
          currency: 'mxn',
          payment: {
            type: 'charge',
            charge: { id: 'ch', amount: 20000, amount_refunded: 0, disputed: false, paid: true, currency: 'mxn' },
          },
        },
      ],
    })
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).resolves.toMatchObject({
      funded: '100.00',
      amount: '50.00',
    })
  })
  it('quotes only confirmed, funded unused coverage from the expected customer', async () => {
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).resolves.toMatchObject({
      sourceInvoiceId: 'in_source',
      amount: '50.00',
      funded: '100.00',
    })
  })
  it('does not transfer an unpaid invoice or another customer balance', async () => {
    retrieve.mockResolvedValueOnce({ customer: 'other', latest_invoice: invoice })
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).rejects.toThrow()
    retrieve.mockResolvedValueOnce({ id: 'sub_source', customer: 'cus_test', latest_invoice: { ...invoice, status: 'open' } })
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).rejects.toMatchObject({ code: 'HYBRID_SOURCE_UNPAID' })
  })
  it('fails closed if payments are truncated or a renewal can happen inside the payment window', async () => {
    payments.mockResolvedValueOnce({ data: [], has_more: true })
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).rejects.toThrow()
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now + 86400 * 10 - 3600)).rejects.toMatchObject({
      code: 'HYBRID_SOURCE_RENEWING',
    })
  })
  it('excludes this accepted attempt when rechecking its reserved credit', async () => {
    await readHybridCreditSource('venue', 'sub_source', 'cus_test', now, 'purchase')
    expect(prismaMock.hybridCreditAllocation.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ purchaseId: { not: 'purchase' } }) }),
    )
  })

  it('does not re-credit prepaid value already left in the customer balance', async () => {
    const source = await retrieve()
    retrieve.mockResolvedValue({ ...source, latest_invoice: { ...invoice, total: -5000, ending_balance: -5000 } })
    payments.mockResolvedValue({ has_more: false, data: [] })
    const oldInvoice = { ...invoice, id: 'in_origin', total: 30000 }
    invoiceRetrieve.mockResolvedValue(oldInvoice)
    const originPayment = {
      status: 'paid',
      currency: 'mxn',
      amount_paid: 30000,
      payment: {
        type: 'charge',
        charge: { id: 'ch_origin', amount: 30000, amount_refunded: 0, disputed: false, paid: true, currency: 'mxn' },
      },
    }
    payments.mockImplementation(async ({ invoice: id }: any) => ({ has_more: false, data: id === 'in_origin' ? [originPayment] : [] }))
    prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) =>
      where.initialInvoiceId === 'in_source'
        ? {
            id: 'previous',
            venueId: 'venue',
            stripeCustomerId: 'cus_test',
            quote: {
              credit: '150.00',
              effectiveAt: now,
              sources: [
                {
                  sourceInvoiceId: 'in_origin',
                  sourceCustomerId: 'cus_test',
                  amount: '150.00',
                  funded: '300.00',
                  refunded: '0.00',
                  alreadyCredited: '0.00',
                  startsAt: new Date((now - 86400 * 10) * 1000).toISOString(),
                  endsAt: new Date((now + 86400 * 10) * 1000).toISOString(),
                },
              ],
            },
          }
        : null,
    )
    prismaMock.hybridCreditAllocation.aggregate.mockImplementation(async ({ where }: any) => ({
      _sum: { amount: where.purchaseId === 'previous' ? '150' : null },
    }))
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).resolves.toMatchObject({
      funded: '100.00',
      amount: '50.00',
    })
    originPayment.payment.charge.amount_refunded = 30000
    await expect(readHybridCreditSource('venue', 'sub_source', 'cus_test', now)).resolves.toMatchObject({ funded: '0.00', amount: '0.00' })
  })
})

/** hz:e5b93316:D6: cuándo se puede dejar un plan, y qué se le dice a la dueña cuando todavía no. */
describe('dejar un plan', () => {
  const FIN = Math.floor(Date.UTC(2027, 0, 12, 14, 44) / 1000)
  const cuando = { deHoy: FIN - 10 * 3600, antes: FIN - 5 * 86400 }
  const suscripcion = (mas: object = {}, factura: object = {}) => {
    const period = { start: FIN - 30 * 86400, end: FIN }
    retrieve.mockResolvedValue({
      id: 'sub_source',
      customer: 'cus_test',
      status: 'active',
      cancel_at: null,
      latest_invoice: { ...invoice, lines: { has_more: false, data: [{ ...invoice.lines.data[0], period }] }, ...factura },
      items: { data: [{ id: 'si_test', current_period_start: period.start, current_period_end: period.end }], has_more: false },
      ...mas,
    })
  }
  const leer = (effectiveAt: number) => readHybridCreditSource('venue', 'sub_source', 'cus_test', effectiveAt)
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    esPlanNuevo(false)
  })
  const esPlanNuevo = (si: boolean) =>
    prismaMock.hybridContract.findFirst.mockResolvedValue(si ? ({ planId: 'PRO', planTier: null } as any) : null)

  it('un plan nuevo con la baja puesta se deja hasta el último minuto, y también si ya terminó mientras se pagaba', async () => {
    esPlanNuevo(true)
    suscripcion({ cancel_at: FIN })
    await expect(leer(cuando.deHoy)).resolves.toMatchObject({ amount: '1.38' })
    // La entrega lo vuelve a leer: debe dar lo mismo aunque Stripe ya la haya terminado.
    suscripcion({ cancel_at: FIN, status: 'canceled' })
    await expect(leer(cuando.deHoy)).resolves.toMatchObject({ amount: '1.38' })
  })

  it.each([
    [
      'un plan nuevo que se va a cobrar',
      true,
      null,
      'Tu plan se cobra otra vez el 12 de enero a las 8:44 a.m. Haz el cambio después de ese cobro, o quita tu tarjeta y hazlo cuando termine tu plan.',
    ],
    [
      'un plan de antes que se va a cobrar',
      false,
      null,
      'Tu plan se cobra otra vez el 12 de enero a las 8:44 a.m. Haz el cambio después de ese cobro.',
    ],
    [
      'un plan de antes que ya canceló',
      false,
      FIN,
      'Tu plan termina el 12 de enero a las 8:44 a.m. Desde esa hora elige aquí tus funciones.',
    ],
  ])('en sus últimas 24 horas, %s: no, y dice la hora', async (_caso, nuevo, cancel_at, message) => {
    esPlanNuevo(nuevo)
    suscripcion({ cancel_at })
    await expect(leer(cuando.deHoy)).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_SOURCE_RENEWING', message })
    await expect(leer(cuando.antes)).resolves.toMatchObject({ sourceInvoiceId: 'in_source' })
  })

  // Ensayo E-2: la renovación pasa cerca de una hora en borrador; todavía no hay factura que pagar ni cobro que fallara.
  it.each([true, false])('mientras se cobra su renovación (¿plan nuevo? %s): que lo haga después', async nuevo => {
    esPlanNuevo(nuevo)
    suscripcion({}, { status: 'draft' })
    await expect(leer(cuando.antes)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_SOURCE_UNPAID',
      message: 'Estamos cobrando tu plan; puede tardar cerca de una hora. Haz el cambio después.',
    })
  })

  it.each([
    [true, 'No pudimos cobrar tu plan. Págalo, o quita tu tarjeta, y después haz el cambio.'],
    [false, 'Paga primero la factura pendiente. Al hacer el cambio se te descuenta lo que no uses.'],
  ])('con su renovación rechazada (¿plan nuevo? %s): qué hacer primero', async (nuevo, message) => {
    esPlanNuevo(nuevo)
    suscripcion({ status: 'past_due' }, { status: 'open' })
    await expect(leer(cuando.antes)).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_SOURCE_UNPAID', message })
  })

  it('una función comprada aparte no se llama «tu plan»', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ planId: null, planTier: null } as any)
    suscripcion()
    await expect(leer(cuando.deHoy)).rejects.toMatchObject({
      message: 'Esta suscripción se cobra otra vez el 12 de enero a las 8:44 a.m. Haz el cambio después de ese cobro.',
    })
  })

  it('con un ajuste a medio mes: desde cuándo se puede', async () => {
    const lineas = [
      { ...invoice.lines.data[0], period: { start: FIN - 30 * 86400, end: FIN } },
      { ...invoice.lines.data[0], period: { start: FIN - 12 * 86400, end: FIN } },
    ]
    suscripcion({}, { lines: { has_more: false, data: lineas } })
    await expect(leer(cuando.antes)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_FUNDING_UNVERIFIED',
      message: 'Tu plan tuvo un ajuste este mes. Puedes hacer el cambio a partir del 12 de enero a las 8:44 a.m.',
    })
  })
})

describe('B4 P6 · la tarjeta que hereda una compra que el crédito cubre entera', () => {
  const tarjetas: Record<string, object | null> = {
    sub_sin: null,
    sub_borrada: { id: 'pm_borrada', customer: null },
    sub_suya: { id: 'pm_suya', customer: 'cus_test', card: { brand: 'visa', last4: '4242' } },
    sub_otra: { id: 'pm_otra', customer: 'cus_test', card: { brand: 'mastercard', last4: '4444' } },
  }
  const suya = { id: 'pm_suya', brand: 'visa', last4: '4242', deLaSuscripcion: 'sub_suya' }
  const de = (...ids: string[]) => tarjetaQueHereda(ids.map(sourceSubscriptionId => ({ sourceSubscriptionId })))
  beforeEach(() => retrieve.mockReset().mockImplementation(async (id: string) => ({ id, default_payment_method: tarjetas[id] })))

  it('la de la primera suscripción que reemplaza y traiga una, con la suscripción de la que viene y sin leer las que siguen', async () => {
    await expect(de('sub_sin', 'sub_suya', 'sub_otra')).resolves.toEqual(suya)
    const lectura = [{ expand: ['default_payment_method'] }, { timeout: 15000, maxNetworkRetries: 0 }]
    expect(retrieve.mock.calls).toEqual([
      ['sub_sin', ...lectura],
      ['sub_suya', ...lectura],
    ])
  })

  it('la que ya borró de sus métodos de pago no cuenta: Stripe no dejaría ponerla', async () => {
    await expect(de('sub_borrada')).resolves.toBeNull()
    await expect(de('sub_borrada', 'sub_suya')).resolves.toEqual(suya)
  })

  it('ninguna trae, o no reemplaza nada: null', async () => {
    await expect(de('sub_sin')).resolves.toBeNull()
    await expect(de()).resolves.toBeNull()
  })
})
