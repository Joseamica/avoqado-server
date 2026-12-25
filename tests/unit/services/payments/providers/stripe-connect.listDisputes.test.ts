/**
 * hz:0e9fdf20:D7 (también lo usa hz:0e9fdf20:D5, el de las citas): los reclamos al banco de una cuenta conectada, con el SDK de Stripe de verdad y un
 * transporte de prueba (nada sale a la red).
 */
import type { IEcommerceProvider } from '@/services/payments/providers/provider.interface'
import Stripe from 'stripe'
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
const DESDE = { createdSince: new Date('2026-01-01T00:00:00.000Z') }
const LIMITES = { timeoutMs: 10_000, maxNetworkRetries: 0 }

const reclamo = (extra: Record<string, unknown> = {}) => ({
  id: 'du_1',
  object: 'dispute',
  status: 'needs_response',
  reason: 'fraudulent',
  amount: 30_000,
  currency: 'mxn',
  evidence_details: { due_by: 1_800_000_000 },
  metadata: { reservationId: 'la-del-reclamo-no-cuenta' },
  payment_intent: { id: 'pi_1', object: 'payment_intent', metadata: { reservationId: 'r1' } },
  charge: { id: 'ch_1', object: 'charge', amount: 80_000, amount_refunded: 5_000 },
  ...extra,
})

/** El adaptador real con el SDK real; `paginas` son las respuestas, en orden. */
function adaptador(paginas: unknown[][]) {
  const envios: Array<{ url: URL; cuenta: string | undefined; timeout: number }> = []
  const client = {
    getClientName: () => 'prueba-d7',
    makeRequest: async (...a: unknown[]) => {
      const [, , path, , headers, , , timeout] = a as [string, number, string, string, Record<string, string>, unknown, string, number]
      const data = paginas[envios.length] ?? []
      envios.push({ url: new URL(path, 'https://api.stripe.test'), cuenta: headers['Stripe-Account'], timeout })
      const cuerpo = { object: 'list', url: '/v1/disputes', data, has_more: envios.length < paginas.length }
      return { getStatusCode: () => 200, getHeaders: () => ({}), getRawResponse: () => ({}), toJSON: async () => cuerpo }
    },
  }
  const p = new StripeConnectProvider('sk_test_x')
  ;(p as unknown as { stripe: Stripe }).stripe = new Stripe('sk_test_x', { httpClient: client as never })
  return { p, envios }
}
const uno = async (extra: Record<string, unknown>) => (await adaptador([[reclamo(extra)]]).p.listDisputes(merchant, DESDE, LIMITES))[0]

describe('listDisputes: los reclamos de una cuenta de Stripe', () => {
  it('pide los de la cuenta conectada desde la fecha, de 100 en 100, con el pago y el cargo expandidos y sus límites', async () => {
    const { p, envios } = adaptador([[reclamo()]])
    await p.listDisputes(merchant, DESDE, LIMITES)
    expect(envios).toHaveLength(1)
    const { url, cuenta, timeout } = envios[0]
    expect(url.pathname).toBe('/v1/disputes')
    expect(url.searchParams.get('created[gte]')).toBe(String(DESDE.createdSince.getTime() / 1000))
    expect(url.searchParams.get('limit')).toBe('100')
    expect([...url.searchParams].filter(([k]) => k.startsWith('expand')).map(([, v]) => v)).toEqual(['data.payment_intent', 'data.charge'])
    expect(cuenta).toBe('acct_x')
    expect(timeout).toBe(10_000)
  })

  it('la metadata sale del pago, nunca la del reclamo', async () => {
    expect(await uno({})).toEqual({
      id: 'du_1',
      status: 'needs_response',
      reason: 'fraudulent',
      amountCents: 30_000,
      currency: 'MXN',
      chargeAmountCents: 80_000,
      amountRefundedCents: 5_000,
      dueBy: new Date(1_800_000_000_000),
      paymentIntentId: 'pi_1',
      metadata: { reservationId: 'r1' },
    })
  })

  it('sin pago, viene sin id y con la metadata vacía; con el pago sin expandir, trae su id', async () => {
    expect(await uno({ payment_intent: null })).toMatchObject({ paymentIntentId: null, metadata: {} })
    expect(await uno({ payment_intent: 'pi_9' })).toMatchObject({ paymentIntentId: 'pi_9', metadata: {} })
  })

  it('con el cargo sin expandir: nada devuelto y el importe del reclamo', async () => {
    expect(await uno({ charge: 'ch_9' })).toMatchObject({ chargeAmountCents: 30_000, amountRefundedCents: 0 })
  })

  it.each([null, 0])('una fecha límite %s es «sin fecha»', async due_by => {
    expect((await uno({ evidence_details: { due_by } })).dueBy).toBeNull()
  })

  it('un estado que los tipos del SDK no conocen llega tal cual', async () => {
    expect((await uno({ status: 'appeal_needs_response' })).status).toBe('appeal_needs_response')
  })

  it('lee todas las páginas', async () => {
    const { p } = adaptador([[reclamo({ id: 'du_1' })], [reclamo({ id: 'du_2' })]])
    expect((await p.listDisputes(merchant, DESDE, LIMITES)).map(d => d.id)).toEqual(['du_1', 'du_2'])
  })

  it('🔴 con 1,000 reclamos lanza: nunca recorta en silencio', async () => {
    const paginas = Array.from({ length: 10 }, (_, i) => Array.from({ length: 100 }, (_, j) => reclamo({ id: `du_${i}_${j}` })))
    await expect(adaptador(paginas).p.listDisputes(merchant, DESDE, LIMITES)).rejects.toThrow('recortada')
  })

  it.each([
    ['Blumon', (): IEcommerceProvider => new BlumonProvider()],
    ['Mercado Pago', (): IEcommerceProvider => new MercadoPagoProvider()],
  ])('%s no los da', async (_, crear) => {
    await expect(crear().listDisputes(merchant, DESDE, LIMITES)).rejects.toBeInstanceOf(ProviderCapabilityError)
  })
})
