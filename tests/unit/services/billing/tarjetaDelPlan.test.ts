/**
 * hz:126035cb:D13 — con qué tarjeta se cobra el plan de la sucursal, para que la dueña lo sepa antes de borrarla.
 *
 * Tres respuestas: el mapa trae la tarjeta (es la del plan), no la trae (no lo es) o no hay mapa (Stripe o la base no contestaron: no se
 * sabe). Stripe simulado; la jerarquía de la tarjeta y `noHabraCobro` son los reales.
 */
const mockSubRetrieve = jest.fn()
const mockPmRetrieve = jest.fn()
const mockCustomerRetrieve = jest.fn()
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { retrieve: mockSubRetrieve },
    paymentMethods: { retrieve: mockPmRetrieve },
    customers: { retrieve: mockCustomerRetrieve },
  })),
)
const mockEstadoDelPlan = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  estadoDelPlan: (...a: unknown[]) => mockEstadoDelPlan(...a),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { tarjetasDelPlan } from '@/services/billing/tarjetaDelPlan'

const FIN = new Date('2027-01-23T06:00:00.000Z')
const enSegundos = (d: Date) => d.getTime() / 1000
const tarjeta = (id: string) => ({ id, object: 'payment_method', type: 'card', card: { brand: 'visa', last4: '4242' } })
const sub = (o: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  customer: 'cus_1',
  status: 'active',
  default_payment_method: null,
  default_source: null,
  items: { data: [{ current_period_end: enSegundos(FIN) }] },
  ...o,
})
const obligacion = (o: Record<string, unknown> = {}) => ({
  obligacion: { tipo: 'SUSCRIPCION', id: 'c1', estado: 'AL_DIA', seCobraEl: FIN, stripeSubscriptionId: 'sub_nueva', ...o },
})
const leer = async (conContratosNuevos = false) => {
  const cobros = await tarjetasDelPlan('v1', conContratosNuevos)
  return cobros && Object.fromEntries(cobros)
}

beforeEach(() => {
  mockSubRetrieve.mockReset().mockResolvedValue(sub())
  mockPmRetrieve.mockReset().mockImplementation(async (id: string) => tarjeta(id))
  mockCustomerRetrieve
    .mockReset()
    .mockResolvedValue({ id: 'cus_1', object: 'customer', invoice_settings: { default_payment_method: tarjeta('pm_cliente') } })
  mockEstadoDelPlan.mockReset().mockResolvedValue({ obligacion: null })
  prismaMock.venueFeature.findMany.mockReset().mockResolvedValue([{ stripeSubscriptionId: 'sub_1' }] as never)
  prismaMock.cobroAlVencer.findFirst.mockReset().mockResolvedValue({ stripePaymentMethodId: 'pm_guardada' } as never)
})
afterEach(() => jest.useRealTimers())

describe('tarjetasDelPlan · plan de hoy (suscripción clásica)', () => {
  it('sin tarjeta propia, la paga la predeterminada del cliente, el día en que termina su periodo', async () => {
    expect(await leer()).toEqual({ pm_cliente: { fecha: FIN.toISOString() } })
    expect(mockEstadoDelPlan).not.toHaveBeenCalled()
  })

  it('con tarjeta propia, la paga ésa y no la predeterminada', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ default_payment_method: 'pm_sub' }))
    expect(await leer()).toEqual({ pm_sub: { fecha: FIN.toISOString() } })
  })

  it('en prueba con tarjeta: el día en que termina la prueba', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ status: 'trialing' }))
    expect(await leer()).toEqual({ pm_cliente: { fecha: FIN.toISOString() } })
  })

  it('con el pago atrasado, Stripe la sigue intentando: es la del plan, pero sin fecha', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ status: 'past_due' }))
    expect(await leer()).toEqual({ pm_cliente: { fecha: null } })
  })

  it.each([
    ['ya no se renueva', { cancel_at_period_end: true }],
    ['se cancela antes de cobrar', { cancel_at: enSegundos(FIN) }],
    ['con el cobro en pausa', { pause_collection: { behavior: 'void', resumes_at: null } }],
    ['cancelada', { status: 'canceled' }],
    ['suspendida por falta de pago: Stripe ya no intenta', { status: 'unpaid' }],
    ['se paga por transferencia', { collection_method: 'send_invoice' }],
  ])('%s: no marca ninguna', async (_caso, o) => {
    mockSubRetrieve.mockResolvedValue(sub(o))
    expect(await leer()).toEqual({})
  })

  it('una suscripción que Stripe ya no tiene no marca ninguna; sin plan que se cobre, tampoco', async () => {
    mockSubRetrieve.mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing', statusCode: 404 }))
    expect(await leer()).toEqual({})
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    expect(await leer()).toEqual({})
  })
})

describe('tarjetasDelPlan · planes nuevos', () => {
  beforeEach(() => prismaMock.venueFeature.findMany.mockResolvedValue([]))

  it('la suscripción que paga su plan, con el día que dice «Tu plan»', async () => {
    const dia = new Date('2027-02-01T06:00:00.000Z')
    mockEstadoDelPlan.mockResolvedValue(obligacion({ seCobraEl: dia }))
    expect(await leer(true)).toEqual({ pm_cliente: { fecha: dia.toISOString() } })
    expect(mockSubRetrieve.mock.calls[0][0]).toBe('sub_nueva')
  })

  it('cobrándose o con el cobro rechazado, sin fecha', async () => {
    for (const estado of ['COBRANDO', 'FALLO']) {
      mockEstadoDelPlan.mockResolvedValue(obligacion({ estado }))
      expect(await leer(true)).toEqual({ pm_cliente: { fecha: null } })
    }
  })

  it('la tarjeta guardada para cuando termine su prueba, por su id', async () => {
    mockEstadoDelPlan.mockResolvedValue(obligacion({ tipo: 'APUNTE', id: 'a1', stripeSubscriptionId: undefined }))
    expect(await leer(true)).toEqual({ pm_guardada: { fecha: FIN.toISOString() } })
    expect(prismaMock.cobroAlVencer.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'a1', venueId: 'v1' } }))
    expect(mockSubRetrieve).not.toHaveBeenCalled()
  })

  it('una guardada cuyo cobro ya falló no se vuelve a cobrar sola: no la marca', async () => {
    mockEstadoDelPlan.mockResolvedValue(obligacion({ tipo: 'APUNTE', id: 'a1', estado: 'FALLO' }))
    expect(await leer(true)).toEqual({})
  })

  it('si la misma tarjeta tiene dos cobros, dice el más próximo', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ stripeSubscriptionId: 'sub_1' }] as never)
    mockEstadoDelPlan.mockResolvedValue(obligacion({ seCobraEl: new Date('2027-01-05T06:00:00.000Z') }))
    expect(await leer(true)).toEqual({ pm_cliente: { fecha: '2027-01-05T06:00:00.000Z' } })
  })
})

describe('tarjetasDelPlan · no se sabe (nunca lanza ni inventa)', () => {
  it('Stripe falla, o la lectura de su plan queda incompleta', async () => {
    mockSubRetrieve.mockRejectedValue(new Error('Stripe no contesta'))
    expect(await leer()).toBeUndefined()
    mockSubRetrieve.mockResolvedValue(sub())
    mockEstadoDelPlan.mockRejectedValue(new Error('LECTURA_INCOMPLETA'))
    expect(await leer(true)).toBeUndefined()
  })

  it('Stripe se queda callado: a los 5 segundos deja de esperar', async () => {
    jest.useFakeTimers()
    mockSubRetrieve.mockReturnValue(new Promise(() => {}))
    const r = leer()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(await r).toBeUndefined()
  })
})
