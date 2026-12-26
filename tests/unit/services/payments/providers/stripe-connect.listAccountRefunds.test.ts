/**
 * hz:0e9fdf20:D6: las devoluciones de una cuenta conectada, también las que el negocio hizo en su propio Stripe, con el SDK de Stripe de
 * verdad y un transporte de prueba (nada sale a la red).
 */
import Stripe from 'stripe'
import logger from '@/config/logger'
import type { IEcommerceProvider } from '@/services/payments/providers/provider.interface'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { BlumonProvider } from '@/services/payments/providers/blumon.provider'
import { MercadoPagoProvider } from '@/services/payments/providers/mercado-pago.provider'
import { ProviderCapabilityError } from '@/services/payments/providers/not-implemented.error'

const merchant = {
  id: 'em_1',
  providerCredentials: { connectAccountId: 'acct_x' },
  sandboxMode: true,
  provider: { code: 'STRIPE_CONNECT' },
} as never
const DESDE = { createdSince: new Date('2026-12-01T00:00:00.000Z') }
const LIMITES = { timeoutMs: 10_000, maxNetworkRetries: 0 }

const devolucion = (extra: Record<string, unknown> = {}) => ({
  id: 're_1',
  object: 'refund',
  status: 'succeeded',
  amount: 10_000,
  created: 1_800_000_000,
  payment_intent: 'pi_1',
  charge: { id: 'ch_1', object: 'charge', amount: 30_000, amount_refunded: 10_000 },
  ...extra,
})

/** El adaptador real con el SDK real; `paginas` son las respuestas, en orden. */
function adaptador(paginas: unknown[][]) {
  const envios: Array<{ url: URL; cuenta: string | undefined }> = []
  const client = {
    getClientName: () => 'prueba-d6',
    makeRequest: async (...a: unknown[]) => {
      const [, , path, , headers] = a as [string, number, string, string, Record<string, string>]
      const data = paginas[envios.length] ?? []
      envios.push({ url: new URL(path, 'https://api.stripe.test'), cuenta: headers['Stripe-Account'] })
      const cuerpo = { object: 'list', url: '/v1/refunds', data, has_more: envios.length < paginas.length }
      return { getStatusCode: () => 200, getHeaders: () => ({}), getRawResponse: () => ({}), toJSON: async () => cuerpo }
    },
  }
  const p = new StripeConnectProvider('sk_test_x')
  ;(p as unknown as { stripe: Stripe }).stripe = new Stripe('sk_test_x', { httpClient: client as never })
  return { p, envios }
}
const uno = async (extra: Record<string, unknown>) =>
  (await adaptador([[devolucion(extra)]]).p.listAccountRefunds(merchant, DESDE, LIMITES))[0]

describe('listAccountRefunds: las devoluciones de una cuenta de Stripe', () => {
  it('pide las de la cuenta conectada desde la fecha, de 100 en 100 y con su cargo expandido', async () => {
    const { p, envios } = adaptador([[devolucion()]])
    await p.listAccountRefunds(merchant, DESDE, LIMITES)
    expect(envios).toHaveLength(1)
    const { url, cuenta } = envios[0]
    expect(url.pathname).toBe('/v1/refunds')
    expect(url.searchParams.get('created[gte]')).toBe(String(DESDE.createdSince.getTime() / 1000))
    expect(url.searchParams.get('limit')).toBe('100')
    expect([...url.searchParams].filter(([k]) => k.startsWith('expand')).map(([, v]) => v)).toEqual(['data.charge'])
    expect(cuenta).toBe('acct_x')
  })

  it('de un solo cobro: sólo las suyas; sin decirlo, las de toda la cuenta', async () => {
    const { p, envios } = adaptador([[devolucion()]])
    await p.listAccountRefunds(merchant, { ...DESDE, paymentIntentId: 'pi_1' }, LIMITES)
    const cuenta = adaptador([[devolucion()]])
    await cuenta.p.listAccountRefunds(merchant, DESDE, LIMITES)
    expect([envios[0], cuenta.envios[0]].map(({ url }) => url.searchParams.get('payment_intent'))).toEqual(['pi_1', null])
  })

  it('trae el cobro, cuándo se hizo y lo que el cargo dice devuelto', async () => {
    expect(await uno({})).toEqual({
      refundId: 're_1',
      status: 'SUCCEEDED',
      amountCents: 10_000,
      failureReason: null,
      createdAt: new Date(1_800_000_000_000),
      paymentIntentId: 'pi_1',
      chargeAmountCents: 30_000,
      chargeRefundedCents: 10_000,
    })
  })

  it('sin cobro no truena, y sin cargo cuenta como nada devuelto', async () => {
    expect(await uno({ payment_intent: null })).toMatchObject({ paymentIntentId: null })
    expect(await uno({ payment_intent: { id: 'pi_9', object: 'payment_intent' } })).toMatchObject({ paymentIntentId: 'pi_9' })
    expect(await uno({ charge: null })).toMatchObject({ chargeAmountCents: 10_000, chargeRefundedCents: 0 })
  })

  it('lee todas las páginas', async () => {
    const { p } = adaptador([[devolucion({ id: 're_1' })], [devolucion({ id: 're_2' })]])
    expect((await p.listAccountRefunds(merchant, DESDE, LIMITES)).map(d => d.refundId)).toEqual(['re_1', 're_2'])
  })

  it('🔴 con 1,000 entrega las más nuevas y lo dice: una cuenta grande no se queda sin leer', async () => {
    const paginas = Array.from({ length: 10 }, (_, i) => Array.from({ length: 100 }, (_, j) => devolucion({ id: `re_${i}_${j}` })))
    const leidas = await adaptador(paginas).p.listAccountRefunds(merchant, DESDE, LIMITES)
    expect([leidas.length, leidas[0].refundId]).toEqual([1000, 're_0_0'])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('1,000 devoluciones'), { connectAccountId: 'acct_x' })
  })

  it.each([
    ['Blumon', (): IEcommerceProvider => new BlumonProvider()],
    ['Mercado Pago', (): IEcommerceProvider => new MercadoPagoProvider()],
  ])('%s no las da', async (_, crear) => {
    await expect(crear().listAccountRefunds(merchant, DESDE, LIMITES)).rejects.toBeInstanceOf(ProviderCapabilityError)
  })
})
