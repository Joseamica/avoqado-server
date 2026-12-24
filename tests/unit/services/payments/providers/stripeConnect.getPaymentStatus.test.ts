/**
 * D7 (A3): `getPaymentStatus` dice si el Checkout está REALMENTE pagado (`pagado`) y CUÁNDO se cobró (`pagadoEn` = la hora del
 * cargo EXITOSO, no la del PaymentIntent ni la del aviso). Los tres lectores (aviso, regreso de la clienta, barrido) deciden igual.
 * `status`, `paidAt`, `paymentIntentId` y `amountPaid` conservan su valor de siempre (los usan otros).
 */
const mockStripe = {
  checkout: { sessions: { retrieve: jest.fn() } },
}

jest.mock('stripe', () => jest.fn().mockImplementation(() => mockStripe))

import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'

const merchant = {
  id: 'em_1',
  providerCredentials: { connectAccountId: 'acct_x' },
  sandboxMode: true,
  provider: { code: 'STRIPE_CONNECT' },
}

const segundos = (iso: string) => Math.floor(new Date(iso).getTime() / 1000)

/** Sesión de Checkout con su PaymentIntent y el último cargo expandidos. */
function sesion(over: Record<string, unknown> = {}, latestCharge?: unknown, piCreated = segundos('2026-12-07T15:00:00Z')) {
  return {
    id: 'cs_1',
    status: 'complete',
    payment_status: 'paid',
    amount_total: 45000,
    payment_intent: { id: 'pi_1', created: piCreated, latest_charge: latestCharge },
    ...over,
  }
}

describe('StripeConnectProvider.getPaymentStatus — pagado y pagadoEn (D7 · A3)', () => {
  let provider: StripeConnectProvider

  beforeEach(() => {
    jest.clearAllMocks()
    provider = new StripeConnectProvider('sk_test_x')
  })

  it('pide la sesión con el PaymentIntent y su último cargo expandidos, en la cuenta conectada', async () => {
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion())
    await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(mockStripe.checkout.sessions.retrieve).toHaveBeenCalledWith(
      'cs_1',
      { expand: ['payment_intent.latest_charge'] },
      { stripeAccount: 'acct_x' },
    )
  })

  // hz:0e9fdf20:D1: para entregar otra vez la misma liga mientras siga abierta.
  it('abierta: trae su dirección; vencida o pagada, no', async () => {
    const abierta = sesion({ status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://pago.test/cs_1' })
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(abierta)
    expect(await provider.getPaymentStatus(merchant as never, 'cs_1')).toMatchObject({ status: 'PENDING', url: 'https://pago.test/cs_1' })
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({ status: 'expired', payment_status: 'unpaid', url: null }))
    expect((await provider.getPaymentStatus(merchant as never, 'cs_1')).url).toBeUndefined()
  })

  it('completa pero sin pagar (pago diferido): pagado false, sin hora; status sigue como hoy', async () => {
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({ payment_status: 'unpaid' }))
    const r = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(r.pagado).toBe(false)
    expect(r.pagadoEn).toBeUndefined()
    expect(r.status).toBe('PAID') // igual que antes: status 'complete' cuenta como PAID para los demás lectores
    expect(r.paidAt).toBeUndefined()
  })

  it('pagada con cargo exitoso: pagado true y pagadoEn = created del cargo (segundos a ms)', async () => {
    const cargo = { id: 'ch_1', status: 'succeeded', created: segundos('2026-12-07T15:02:30Z') }
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({}, cargo))
    const r = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(r.pagado).toBe(true)
    expect(r.pagadoEn).toEqual(new Date('2026-12-07T15:02:30Z'))
    expect(r.status).toBe('PAID')
    expect(r.paidAt).toBeInstanceOf(Date)
    expect(r.paymentIntentId).toBe('pi_1')
    expect(r.amountPaid).toBe(450)
  })

  it('primer intento fallido antes del fin y cargo exitoso después → pagadoEn = el del cargo exitoso, no el del PaymentIntent', async () => {
    // El PaymentIntent nació a las 15:00 (primer intento, fallido); la clienta pagó a las 15:20 con otra tarjeta.
    const exitoso = { id: 'ch_2', status: 'succeeded', created: segundos('2026-12-07T15:20:00Z') }
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({}, exitoso, segundos('2026-12-07T15:00:00Z')))
    const r = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(r.pagadoEn).toEqual(new Date('2026-12-07T15:20:00Z'))
  })

  it('pagada pero el último cargo falta, viene sin expandir o no salió exitoso: pagado true y pagadoEn queda sin definir', async () => {
    for (const cargo of [undefined, null, 'ch_1', { id: 'ch_1', status: 'failed', created: segundos('2026-12-07T15:02:30Z') }]) {
      mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({}, cargo))
      const r = await provider.getPaymentStatus(merchant as never, 'cs_1')
      expect(r.pagado).toBe(true)
      expect(r.pagadoEn).toBeUndefined()
    }
  })

  it('sin pagar, aunque el último cargo diga exitoso: pagado false y sin hora (manda payment_status)', async () => {
    const cargo = { id: 'ch_1', status: 'succeeded', created: segundos('2026-12-07T15:02:30Z') }
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({ payment_status: 'unpaid' }, cargo))
    const r = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(r.pagado).toBe(false)
    expect(r.pagadoEn).toBeUndefined()
  })

  it('regresión: expirada y abierta conservan su status de siempre y no están pagadas', async () => {
    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({ status: 'expired', payment_status: 'unpaid', payment_intent: null }))
    const expirada = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(expirada).toMatchObject({ status: 'EXPIRED', pagado: false })
    expect(expirada.pagadoEn).toBeUndefined()

    mockStripe.checkout.sessions.retrieve.mockResolvedValue(sesion({ status: 'open', payment_status: 'unpaid', payment_intent: null }))
    const abierta = await provider.getPaymentStatus(merchant as never, 'cs_1')
    expect(abierta).toMatchObject({ status: 'PENDING', pagado: false })
  })
})
