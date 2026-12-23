import type Stripe from 'stripe'
import { prismaMock } from '../../../__helpers__/setup'
const invoices = new Map<string, any>()
const paid = new Map<string, any[]>()
const purchases = new Map<string, any>()
let balance: any[] = []
let truncated = false
let disputas: Array<{ status: string }> = []
/** Las facturas que el lector pidió para saber de dónde salió un saldo. */
const leidas: string[] = []
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    invoices: { retrieve: async (id: string) => (leidas.push(id), invoices.get(id)) },
    invoicePayments: { list: async ({ invoice }: any) => ({ data: paid.get(invoice) ?? [], has_more: false }) },
    creditNotes: { list: async () => ({ data: [], has_more: false }) },
    disputes: { list: async () => ({ data: disputas, has_more: false }) },
    customers: { listBalanceTransactions: async () => ({ data: [...balance].reverse(), has_more: truncated }) },
  },
  STRIPE_DENTRO_DEL_CANDADO: {},
}))
import { assertHybridBalanceUsable, hybridFundingReader } from '@/services/launchCampaigns/hybridFundingGraph'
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
/** El crédito que `source` le dio a la compra `target`. Al cotizar, su pago era de `funded` y ya se había devuelto `refunded`. */
function transfer(target: string, source: string, amount: string, { funded = String(Number(amount) * 2), refunded = '0.00' } = {}) {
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
          funded,
          refunded,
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
  id: `cbtxn_${de ?? type}`,
  customer: 'cus',
  currency: 'mxn',
  type,
  amount,
  ending_balance,
  ...(de ? { invoice: de } : {}),
})
const devolver = (factura: string, centavos: number) => (paid.get(factura)![0].payment.charge.amount_refunded = centavos)
beforeEach(() => {
  invoices.clear()
  paid.clear()
  purchases.clear()
  balance = []
  truncated = false
  disputas = []
  leidas.length = 0
  prismaMock.moneyAnomaly.createMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) => purchases.get(where.initialInvoiceId) ?? null)
})
it('revalidates transferred money through multiple invoices after a partial or full source refund', async () => {
  invoice('source', 20000)
  const target = invoice('target', 0)
  transfer('target', 'source', '100.00')
  expect(await hybridFundingReader('venue').invoice(target)).toMatchObject({ funded: '100.00', impaired: false })
  paid.get('source')![0].payment.charge.amount_refunded = 3000
  expect(await hybridFundingReader('venue').invoice(target)).toMatchObject({ funded: '70.00', impaired: true })
  const descendant = invoice('descendant', 0)
  transfer('descendant', 'target', '50.00')
  expect(await hybridFundingReader('venue').invoice(descendant)).toMatchObject({ funded: '20.00', impaired: true })
  paid.get('source')![0].payment.charge.amount_refunded = 20000
  expect(await hybridFundingReader('venue').invoice(descendant)).toMatchObject({ funded: '0.00', impaired: true })
})
it.each([
  ['lo mismo que ya se había devuelto al cotizar: no se descuenta otra vez', 5000, '175.00'],
  ['$30.00 más que al cotizar: salen enteros, no sólo la parte de sus días', 8000, '145.00'],
  ['todo: pierde su crédito, no lo que pagó con tarjeta', 30000, '100.00'],
  ['nada, porque la devolución falló y ese dinero volvió: su crédito no sube', 0, '175.00'],
])('pagó $100.00 con tarjeta y $75.00 con el crédito de otro pago, del que se devolvió %s', async (_caso, devuelto, cubre) => {
  invoice('source', 30000) // Con $100.00 de otra cosa: su crédito sólo cuenta los $200.00 de su plan.
  const target = invoice('target', 10000)
  transfer('target', 'source', '75.00', { funded: '200.00', refunded: '50.00' })
  devolver('source', devuelto)
  expect((await hybridFundingReader('venue').invoice(target)).funded).toBe(cubre)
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
      type: 'applied_to_invoice',
      amount: -5000,
      ending_balance: -5000,
      invoice: 'overflow',
    },
    { id: 'use', customer: 'cus', currency: 'mxn', type: 'applied_to_invoice', amount: 5000, ending_balance: 0, invoice: 'renewal' },
  ]
  expect(await hybridFundingReader('venue').invoice(renewal)).toMatchObject({ funded: '80.00', impaired: false })
  paid.get('source')![0].payment.charge.amount_refunded = 6000
  expect(await hybridFundingReader('venue').invoice(overflow)).toMatchObject({ funded: '90.00', impaired: true })
  expect(await hybridFundingReader('venue').invoice(renewal)).toMatchObject({ funded: '30.00', impaired: true })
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
      mov('applied_to_invoice', -57500, -57500, 'compra'),
      mov('invoice_too_small', 384, -57116, 'renovacion'),
      mov('applied_to_invoice', 57500, 384, 'renovacion'),
    ]
    expect(await hybridFundingReader('venue').invoice(renovacion())).toMatchObject({ funded: '578.84', impaired: false })
    paid.get('origen')![0].payment.charge.amount_refunded = 20000
    expect(await hybridFundingReader('venue').invoice(renovacion())).toMatchObject({
      funded: '378.84',
      impaired: true,
      creditLoss: '200.00',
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
      mov('applied_to_invoice', -57500, -57500, 'anterior'),
      mov('invoice_too_small', 57884, 384, 'compra'),
      mov('applied_to_invoice', -384, 0, 'siguiente'), // Su renovación ya cobró lo que faltó.
    ]
    const compra = primera(-57500, 57884, 0, 384)
    expect(await hybridFundingReader('venue').invoice(compra)).toMatchObject({ funded: '578.84', impaired: false })
    paid.get('origen')![0].payment.charge.amount_refunded = 20000
    expect(await hybridFundingReader('venue').invoice(compra)).toMatchObject({ funded: '378.84', impaired: true, creditLoss: '200.00' })
  })
})
// Planes libres B4, medido en Stripe de prueba: lo que sobra de un cambio de plan, Stripe lo apunta en la factura de la compra como un
// `applied_to_invoice` NEGATIVO. Por buscarlo con otro tipo, el saldo de un pago ya devuelto seguía pagando meses.
describe('el saldo a favor que sobra de un cambio de plan', () => {
  /** Recorrido c22: 12 meses de $5,788.40 → a los 6 días, un mes de $926.84. Le sobran $4,766.40. */
  const compraDeC22 = () => {
    invoice('anual', 578840)
    const compra = invoice('compra', -476640)
    compra.ending_balance = -476640
    transfer('compra', 'anual', '5693.24', { funded: '5788.40' })
    balance = [mov('applied_to_invoice', -476640, -476640, 'compra')]
    return compra
  }
  /** Sus seis renovaciones: el saldo al empezar, lo que usa y lo que deja. La sexta paga con tarjeta los $794.64 que faltan. */
  const renovacionesDeC22 = () =>
    [
      [-476640, 92684, -383956],
      [-383956, 92684, -291272],
      [-291272, 92684, -198588],
      [-198588, 92684, -105904],
      [-105904, 92684, -13220],
      [-13220, 13220, 0],
    ].map(([empieza, usa, deja], i) => {
      const renovacion = invoice(`r${i + 1}`, 92684, 92684 - usa)
      renovacion.starting_balance = empieza
      renovacion.ending_balance = deja
      balance.push(mov('applied_to_invoice', usa, deja, renovacion.id))
      return renovacion
    })
  /** Stripe deja el cobro marcado aunque la disputa ya se haya ganado: lo que cuenta es su estado. */
  const disputar = (factura: string, status: string) => {
    paid.get(factura)![0].payment.charge.disputed = true
    disputas = [{ status }]
  }

  it.each<[string, number | string, string[]]>([
    ['sigue con Avoqado: las seis quedan cubiertas', 0, ['926.84', '926.84', '926.84', '926.84', '926.84', '926.84']],
    ['se devolvió entero: sólo cuenta lo que pagó con tarjeta', 578840, ['0.00', '0.00', '0.00', '0.00', '0.00', '794.64']],
    ['se devolvió en parte: gasta primero lo que tiene respaldo', 300000, ['926.84', '839.56', '0.00', '0.00', '0.00', '794.64']],
    ['está en disputa: deja de contar entero', 'needs_response', ['0.00', '0.00', '0.00', '0.00', '0.00', '794.64']],
    ['estuvo en disputa y Avoqado la ganó: vuelve a contar', 'won', ['926.84', '926.84', '926.84', '926.84', '926.84', '926.84']],
  ])('c22, y el pago de donde salió %s', async (_caso, devueltoODisputa, cubre) => {
    const compra = compraDeC22()
    const renovaciones = renovacionesDeC22()
    if (typeof devueltoODisputa === 'number') devolver('anual', devueltoODisputa)
    else disputar('anual', devueltoODisputa)
    const leer = (factura: Stripe.Invoice) => hybridFundingReader('venue').invoice(factura)
    const leido = []
    for (const renovacion of renovaciones) leido.push(await leer(renovacion))
    expect(leido.map(r => r.funded)).toEqual(cubre)
    expect(leido.map(r => r.impaired)).toEqual(cubre.map(monto => monto !== '926.84'))
    // El mes que compró se cubre primero: sólo se pierde si se devuelve más de lo que le sobró.
    expect((await leer(compra)).funded).toBe(cubre[0])
  })

  it('c31, sus tres movimientos tal cual: al bajar y regresar, la compra de regreso y su renovación siguen cubiertas', async () => {
    invoice('grande', 92684)
    const baja = invoice('baja', -34542)
    baja.ending_balance = -34542
    transfer('baja', 'grande', '924.26', { funded: '926.84' })
    const regreso = invoice('regreso', 34961, 0)
    regreso.starting_balance = -34542
    regreso.ending_balance = 419
    transfer('regreso', 'baja', '577.23', { funded: '578.84' })
    const renovacion = invoice('renovacion', 92684, 93103)
    renovacion.starting_balance = 419
    balance = [
      mov('applied_to_invoice', -34542, -34542, 'baja'),
      mov('invoice_too_small', 34961, 419, 'regreso'),
      mov('applied_to_invoice', -419, 0, 'renovacion'), // Paga su deuda: no deja saldo a favor.
    ]
    for (const factura of [regreso, renovacion])
      expect(await hybridFundingReader('venue').invoice(factura)).toMatchObject({ funded: '926.84', impaired: false })
  })

  describe('el saldo entero de un cliente', () => {
    const leer = async () => {
      const { nominal, valid, ultimo } = await hybridFundingReader('venue').balance('cus')
      return { saldo: nominal.toFixed(2), conRespaldo: valid.toFixed(2), ultimo, leidas: [...leidas] }
    }

    it('sin movimientos: cero, sin leer de dónde salió nada', async () => {
      expect(await leer()).toEqual({ saldo: '0.00', conRespaldo: '0.00', ultimo: undefined, leidas: [] })
    })

    it('ya gastado: cero, sin leer de dónde salió', async () => {
      compraDeC22()
      renovacionesDeC22()
      devolver('anual', 578840)
      expect(await leer()).toEqual({ saldo: '0.00', conRespaldo: '0.00', ultimo: 'cbtxn_r6', leidas: [] })
    })

    it('de un pago que se devolvió: lo que hay, lo que tiene respaldo y su último movimiento', async () => {
      compraDeC22()
      expect(await leer()).toEqual({ saldo: '4766.40', conRespaldo: '4766.40', ultimo: 'cbtxn_compra', leidas: ['compra', 'anual'] })
      devolver('anual', 300000)
      expect(await leer()).toMatchObject({ saldo: '4766.40', conRespaldo: '1766.40' })
      devolver('anual', 578840)
      expect(await leer()).toMatchObject({ saldo: '4766.40', conRespaldo: '0.00' })
    })

    it('se devolvió justo lo que le sobró: ese saldo se queda sin respaldo y el mes que compró sigue cubierto; con un centavo más, ya no', async () => {
      const compra = compraDeC22()
      const mesQueCompro = async () => (await hybridFundingReader('venue').invoice(compra)).funded
      devolver('anual', 476640)
      expect(await leer()).toMatchObject({ saldo: '4766.40', conRespaldo: '0.00' })
      expect(await mesQueCompro()).toBe('926.84')
      devolver('anual', 476641)
      expect(await mesQueCompro()).toBe('926.83')
    })

    // B4 P6, medido en Stripe de prueba (c22): al anular una factura, el saldo que usó vuelve como un `unapplied_from_invoice`.
    it('de un cambio de plan que no pagó y Stripe anuló: es suyo, aunque después se devuelva el pago de su plan anterior', async () => {
      invoice('anterior', 57884)
      const cambio = invoice('cambio', 63742, 0)
      Object.assign(cambio, { status: 'void', starting_balance: -13220 })
      transfer('cambio', 'anterior', '289.42')
      balance = [
        mov('adjustment', -13220, -13220),
        mov('applied_to_invoice', 13220, 0, 'cambio'),
        mov('unapplied_from_invoice', -13220, -13220, 'cambio'),
      ]
      devolver('anterior', 57884)
      expect(await leer()).toMatchObject({ saldo: '132.20', conRespaldo: '132.20' })
    })

    it('de una renovación que Stripe anuló: lo que ya no tenía respaldo vuelve igual, sin respaldo', async () => {
      compraDeC22()
      renovacionesDeC22().at(-1)!.status = 'void'
      paid.set('r6', []) // Stripe sólo anula una factura sin pagar.
      balance.push(mov('unapplied_from_invoice', -13220, -13220, 'r6'))
      expect(await leer()).toMatchObject({ saldo: '132.20', conRespaldo: '132.20' })
      devolver('anual', 578840)
      expect(await leer()).toMatchObject({ saldo: '132.20', conRespaldo: '0.00' })
    })

    it('agregado a mano o por una nota de crédito: vale entero, sin leer de dónde salió', async () => {
      invoice('r1', 92684)
      devolver('r1', 92684)
      balance = [mov('adjustment', -5000, -5000), mov('credit_note', -3000, -8000, 'r1')]
      expect(await leer()).toEqual({ saldo: '80.00', conRespaldo: '80.00', ultimo: 'cbtxn_r1', leidas: [] })
    })

    it('de un cambio de plan de antes, cuya factura no es de una compra nuestra: vale entero', async () => {
      invoice('prorrateo', -3000).ending_balance = -3000
      balance = [mov('applied_to_invoice', -3000, -3000, 'prorrateo')]
      expect(await leer()).toEqual({ saldo: '30.00', conRespaldo: '30.00', ultimo: 'cbtxn_prorrateo', leidas: ['prorrateo'] })
    })
  })

  describe('antes de abrir otra compra', () => {
    const casos = () => prismaMock.moneyAnomaly.createMany.mock.calls.map((llamada: unknown[]) => llamada[0])

    it('sin respaldo: no la abre, y le queda su caso a Avoqado', async () => {
      compraDeC22()
      devolver('anual', 300000)
      await expect(assertHybridBalanceUsable('venue', 'cus', -476640)).rejects.toMatchObject({
        code: 'HYBRID_TRANSFER_REVERSED',
        message: 'Un reembolso afectó el saldo transferido. Revisaremos ese saldo antes de abrir otra compra.',
      })
      expect(casos()).toEqual([
        {
          data: [
            expect.objectContaining({
              category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
              stripeEventId: 'saldo-sin-respaldo:cbtxn_compra',
              venueId: 'venue',
              amount: '3000.00',
            }),
          ],
          skipDuplicates: true,
        },
      ])
    })

    it('con respaldo, o sin saldo a favor: la deja, sin caso', async () => {
      compraDeC22()
      await expect(assertHybridBalanceUsable('venue', 'cus', -476640)).resolves.toBeUndefined()
      await expect(assertHybridBalanceUsable('venue', 'cus', 419)).resolves.toBeUndefined()
      expect(casos()).toEqual([])
    })

    // Con $3,000 devueltos, su caso dice $3,000.00. Ya quitados, los $1,766.40 que quedan son de ella.
    it.each<[string, Array<[number, number]>]>([
      ['justo lo que dice su caso', [[300000, -176640]]],
      ['más de lo que dice su caso: lo demás sale de lo que sí tiene respaldo', [[400000, -76640]]],
      [
        'todo, y le agrega lo que sí es suyo',
        [
          [476640, 0],
          [-176640, -176640],
        ],
      ],
    ])('una persona le quitó %s: la deja, sin otro caso, y ese saldo paga su siguiente mes', async (_cuanto, ajustes) => {
      compraDeC22()
      devolver('anual', 300000)
      balance.push(...ajustes.map(([monto, queda]) => mov('adjustment', monto, queda)))
      const [, saldo] = ajustes.at(-1)!
      await expect(assertHybridBalanceUsable('venue', 'cus', saldo)).resolves.toBeUndefined()
      expect(casos()).toEqual([])
      const usa = Math.min(92684, -saldo)
      const renovacion = invoice('r1', 92684, 92684 - usa)
      renovacion.starting_balance = saldo
      renovacion.ending_balance = saldo + usa
      balance.push(mov('applied_to_invoice', usa, saldo + usa, 'r1'))
      expect(await hybridFundingReader('venue').invoice(renovacion)).toMatchObject({ funded: '926.84', impaired: false })
    })

    it('una persona se lo quitó y antes ya tenía otro saldo, suyo: también sale primero lo que no tiene respaldo', async () => {
      const compra = compraDeC22()
      compra.starting_balance = -50000
      compra.ending_balance = -526640
      devolver('anual', 300000)
      balance = [
        mov('adjustment', -50000, -50000),
        mov('applied_to_invoice', -476640, -526640, 'compra'),
        mov('adjustment', 300000, -226640),
      ]
      await expect(assertHybridBalanceUsable('venue', 'cus', -226640)).resolves.toBeUndefined()
      expect(casos()).toEqual([])
    })

    it('si el saldo que da Stripe no cuadra con sus movimientos, no la abre ni acusa a nadie', async () => {
      const noCuadra = { code: 'HYBRID_FUNDING_UNVERIFIED' }
      await expect(assertHybridBalanceUsable('venue', 'cus', -476640)).rejects.toMatchObject(noCuadra)
      compraDeC22()
      await expect(assertHybridBalanceUsable('venue', 'cus', -500)).rejects.toMatchObject(noCuadra)
      expect(casos()).toEqual([])
    })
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
