/**
 * hz:126035cb:D13 — con qué tarjeta se cobra el plan de la sucursal, para que la dueña lo sepa antes de borrarla.
 *
 * Tres respuestas: el mapa trae la tarjeta (es la del plan), no la trae (no lo es) o no hay mapa (Stripe o la base no contestaron: no se
 * sabe). Stripe simulado; la jerarquía de la tarjeta y `noHabraCobro` son los reales.
 */
const mockSubRetrieve = jest.fn()
const mockPmRetrieve = jest.fn()
const mockPmList = jest.fn()
const mockCustomerRetrieve = jest.fn()
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { retrieve: mockSubRetrieve },
    paymentMethods: { retrieve: mockPmRetrieve, list: mockPmList },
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
import { LECTURA_ACOTADA } from '@/services/billing/tarjetaQueCobraria'

const FIN = new Date('2027-01-23T06:00:00.000Z')
const enSegundos = (d: Date) => d.getTime() / 1000
const tarjeta = (id: string, last4 = '4242', fingerprint = `fp_${last4}`) => ({
  id,
  object: 'payment_method',
  type: 'card',
  customer: 'cus_1' as string | null,
  card: { brand: 'visa', last4, fingerprint },
})
/** La que la dueña borró: Stripe la sigue contestando, sin cliente, y la suscripción se queda con su id. */
const borrada = { ...tarjeta('pm_borrada'), customer: null }
/** Lo que el SERVIDOR dice de la tarjeta del plan: sin otra con qué cobrarlo, salvo que se diga. */
const cobro = (fecha: Date | null, siSeElimina: object | null = null) => ({
  fecha: fecha?.toISOString() ?? null,
  siSeElimina,
  seCambiaEnTuPlan: false,
})
const conPredeterminada = (pm: unknown) =>
  mockCustomerRetrieve.mockResolvedValue({ id: 'cus_1', object: 'customer', invoice_settings: { default_payment_method: pm } })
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
  mockPmList.mockReset().mockResolvedValue({ data: [tarjeta('pm_guardada')] })
  mockCustomerRetrieve.mockReset()
  conPredeterminada(tarjeta('pm_cliente', '4444'))
  mockEstadoDelPlan.mockReset().mockResolvedValue({ obligacion: null })
  prismaMock.venueFeature.findMany.mockReset().mockResolvedValue([{ stripeSubscriptionId: 'sub_1' }] as never)
  prismaMock.cobroAlVencer.findFirst.mockReset().mockResolvedValue({
    stripePaymentMethodId: 'pm_guardada',
    venue: { stripeCustomerId: 'cus_1' },
  } as never)
})
afterEach(() => jest.useRealTimers())

describe('tarjetasDelPlan · plan de hoy (suscripción clásica)', () => {
  it('sin tarjeta propia, la paga la predeterminada del cliente, el día en que termina su periodo', async () => {
    expect(await leer()).toEqual({ pm_cliente: cobro(FIN) })
    expect(mockEstadoDelPlan).not.toHaveBeenCalled()
  })

  it('con tarjeta propia, la paga ésa; si la elimina, se cobra con la predeterminada', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ default_payment_method: tarjeta('pm_sub') }))
    expect(await leer()).toEqual({ pm_sub: cobro(FIN, { brand: 'visa', last4: '4444' }) })
    // Dos lecturas en total: la suscripción (con su tarjeta) y el cliente (con la suya).
    expect(mockSubRetrieve.mock.calls[0][1]).toEqual({ expand: ['default_payment_method'] })
    expect(mockPmRetrieve).not.toHaveBeenCalled()
  })

  it('con tarjeta propia y ninguna otra predeterminada: si la elimina, con ninguna', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ default_payment_method: tarjeta('pm_sub') }))
    conPredeterminada(null)
    expect(await leer()).toEqual({ pm_sub: cobro(FIN) })
    // Es también la predeterminada del cliente: borrarla la quita de los dos lados.
    conPredeterminada(tarjeta('pm_sub'))
    expect(await leer()).toEqual({ pm_sub: cobro(FIN) })
  })

  it('ya borró la de su suscripción: la marca pasa a la que de verdad se cobra, o a ninguna', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ default_payment_method: borrada }))
    expect(await leer()).toEqual({ pm_cliente: cobro(FIN) })
    conPredeterminada(null)
    expect(await leer()).toEqual({})
  })

  it('en prueba con tarjeta: el día en que termina la prueba', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ status: 'trialing' }))
    expect(await leer()).toEqual({ pm_cliente: cobro(FIN) })
  })

  it('con el pago atrasado, Stripe la sigue intentando: es la del plan, pero sin fecha', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ status: 'past_due' }))
    expect(await leer()).toEqual({ pm_cliente: cobro(null) })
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
    expect(await leer(true)).toEqual({ pm_cliente: cobro(dia) })
    expect(mockSubRetrieve.mock.calls[0][0]).toBe('sub_nueva')
  })

  it('cobrándose o con el cobro rechazado, sin fecha', async () => {
    for (const estado of ['COBRANDO', 'FALLO']) {
      mockEstadoDelPlan.mockResolvedValue(obligacion({ estado }))
      expect(await leer(true)).toEqual({ pm_cliente: cobro(null) })
    }
  })

  describe('la guardada para cuando termine su prueba: la misma regla con que se cobra ese día (`tarjetaQueSigueLigada`)', () => {
    const guardada = (siSeElimina: object | null = null) => ({ ...cobro(FIN, siSeElimina), seCambiaEnTuPlan: true })
    const ligadas = (...data: unknown[]) => mockPmList.mockResolvedValue({ data })
    beforeEach(() => mockEstadoDelPlan.mockResolvedValue(obligacion({ tipo: 'APUNTE', id: 'a1', stripeSubscriptionId: undefined })))

    it('por su id: se cambia en «Tu plan» y ninguna otra la reemplaza, aunque termine igual', async () => {
      ligadas(tarjeta('pm_termina_igual', '4242', 'fp_otra'), tarjeta('pm_guardada'))
      expect(await leer(true)).toEqual({ pm_guardada: guardada() })
      expect(prismaMock.cobroAlVencer.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'a1', venueId: 'v1' } }))
      expect(mockSubRetrieve).not.toHaveBeenCalled()
      expect(mockPmList).toHaveBeenCalledTimes(1)
      expect(mockPmList).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1' }), LECTURA_ACOTADA)
      expect(mockPmRetrieve).toHaveBeenCalledWith('pm_guardada', {}, LECTURA_ACOTADA)
    })

    it('la misma tarjeta dos veces: se cobra con la otra y, si la elimina, con la guardada', async () => {
      ligadas(tarjeta('pm_guardada'), tarjeta('pm_repetida'))
      expect(await leer(true)).toEqual({ pm_repetida: guardada({ brand: 'visa', last4: '4242' }) })
      // Eliminó la marcada: queda la guardada, y ya no hay otra.
      ligadas(tarjeta('pm_guardada'))
      expect(await leer(true)).toEqual({ pm_guardada: guardada() })
    })

    it('eliminó la guardada y sigue ligada otra igual: la marca va en ésa', async () => {
      mockPmRetrieve.mockResolvedValue({ ...tarjeta('pm_guardada'), customer: null })
      ligadas(tarjeta('pm_repetida'), tarjeta('pm_cliente', '4444'))
      expect(await leer(true)).toEqual({ pm_repetida: guardada() })
    })

    it('no queda ninguna con qué cobrarlo (o no hay cliente en Stripe): no marca otra', async () => {
      ligadas(tarjeta('pm_cliente', '4444'))
      expect(await leer(true)).toEqual({})
      mockPmRetrieve.mockRejectedValue(Object.assign(new Error('No such payment_method'), { code: 'resource_missing', statusCode: 404 }))
      expect(await leer(true)).toEqual({})
      prismaMock.cobroAlVencer.findFirst.mockResolvedValue({
        stripePaymentMethodId: 'pm_guardada',
        venue: { stripeCustomerId: null },
      } as never)
      expect(await leer(true)).toEqual({})
    })

    it('Stripe no deja leerlas: no se sabe', async () => {
      mockPmList.mockRejectedValue(new Error('Stripe no contesta'))
      expect(await leer(true)).toBeUndefined()
    })
  })

  it('una guardada cuyo cobro ya falló no se vuelve a cobrar sola: no la marca', async () => {
    mockEstadoDelPlan.mockResolvedValue(obligacion({ tipo: 'APUNTE', id: 'a1', estado: 'FALLO' }))
    expect(await leer(true)).toEqual({})
  })

  it('la guardada que se está cobrando, o a punto: no se sabe qué pasaría si la borra', async () => {
    const guardada = { tipo: 'APUNTE', id: 'a1' }
    for (const o of [{ estado: 'COBRANDO' }, { seCobraEl: new Date(Date.now() - 60_000) }, { seCobraEl: null }]) {
      mockEstadoDelPlan.mockResolvedValue(obligacion({ ...guardada, ...o }))
      expect(await leer(true)).toBeUndefined()
    }
  })

  it('si la misma tarjeta tiene dos cobros, dice el más próximo', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([{ stripeSubscriptionId: 'sub_1' }] as never)
    mockEstadoDelPlan.mockResolvedValue(obligacion({ seCobraEl: new Date('2027-01-05T06:00:00.000Z') }))
    expect(await leer(true)).toEqual({ pm_cliente: cobro(new Date('2027-01-05T06:00:00.000Z')) })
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

  it('se sabe con cuál se cobra pero no con cuál se cobraría sin ella: no se dice nada', async () => {
    mockSubRetrieve.mockResolvedValue(sub({ default_payment_method: tarjeta('pm_sub') }))
    mockCustomerRetrieve.mockRejectedValue(new Error('Stripe no contesta'))
    expect(await leer()).toBeUndefined()
  })

  it('Stripe se queda callado: a los 5 segundos deja de esperar', async () => {
    jest.useFakeTimers()
    mockSubRetrieve.mockReturnValue(new Promise(() => {}))
    const r = leer()
    await jest.advanceTimersByTimeAsync(5_000)
    expect(await r).toBeUndefined()
  })
})
