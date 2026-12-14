// D8 (Codex b1b r10): la conciliación diaria de cobros con tarjeta encima de un plan local, contra las facturas pagadas de Stripe. Lo que
// hace contra Postgres está en tests/integration/planesLibres/vigilante.integration.test.ts.
import { prismaMock } from '@tests/__helpers__/setup'

const mockFacturas = jest.fn()
jest.mock('@/services/stripe.service', () => ({ stripe: { invoices: { list: (...a: unknown[]) => mockFacturas(...a) } } }))

import { conciliarCobrosEncimaDeLoLocal, conciliarNegocio } from '@/services/planesLibres/cobroEncimaDeUnPlanLocal'

const V = 'cvenue0000000000000000001'
const DIA = 86_400_000
const factura = (id: string, pagadaEn: Date, centavos = 115_884) => ({
  id,
  amount_paid: centavos,
  status_transitions: { paid_at: Math.floor(pagadaEn.getTime() / 1000) },
})
const cortesia = (o: Record<string, unknown> = {}) => ({
  tipo: 'CORTESIA',
  createdAt: new Date(Date.now() - 10 * DIA),
  endsAt: new Date(Date.now() + 20 * DIA),
  endedAt: null,
  ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venueFeature.findMany.mockResolvedValue([{ stripeSubscriptionId: 'sub_1' }] as never)
  prismaMock.contratoLocal.findMany.mockResolvedValue([cortesia()] as never)
  prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
})

describe('conciliarCobrosEncimaDeLoLocal', () => {
  it('sin planes locales (el interruptor apagado): una lectura y ninguna llamada a Stripe', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    expect(await conciliarCobrosEncimaDeLoLocal()).toEqual({ revisados: 0, casos: 0, fallidos: 0 })
    expect(mockFacturas).not.toHaveBeenCalled()
  })

  it('un negocio que falla (Stripe caído) cuenta como fallido y los demás siguen', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([{ venueId: 'cvenueA' }, { venueId: 'cvenueB' }] as never)
    mockFacturas.mockRejectedValueOnce(new Error('stripe caído')).mockResolvedValueOnce({ data: [] })
    expect(await conciliarCobrosEncimaDeLoLocal()).toMatchObject({ revisados: 2, fallidos: 1 })
  })
})

describe('conciliarNegocio', () => {
  it('🔴 una factura pagada mientras la cortesía cubría → su caso, con la factura como llave y el monto en pesos', async () => {
    mockFacturas.mockResolvedValue({ data: [factura('in_1', new Date(Date.now() - DIA))] })
    expect(await conciliarNegocio(V)).toBe(1)
    expect(mockFacturas).toHaveBeenCalledWith(expect.objectContaining({ subscription: 'sub_1', status: 'paid' }))
    const [fila] = (prismaMock.moneyAnomaly.createMany.mock.calls[0][0] as any).data
    expect(fila).toMatchObject({ category: 'CARD_PLAN_OVER_LOCAL_PLAN', stripeEventId: 'factura:in_1', venueId: V, amount: '1158.84' })
  })

  it('🔴 r10 #3: una factura pagada ANTES de que existiera la cortesía no es caso (un cobro normal)', async () => {
    mockFacturas.mockResolvedValue({ data: [factura('in_viejo', new Date(Date.now() - 11 * DIA))] })
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 0 })
    await conciliarNegocio(V)
    expect((prismaMock.moneyAnomaly.createMany.mock.calls[0]?.[0] as any)?.data ?? []).toHaveLength(0)
  })

  it('una factura pagada después de que la cortesía dejó de cubrir, o en $0, no es caso', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesia({ endsAt: new Date(Date.now() - 6 * DIA) })] as never)
    mockFacturas.mockResolvedValue({
      data: [factura('in_tarde', new Date(Date.now() - DIA)), factura('in_cero', new Date(Date.now() - 5 * DIA), 0)],
    })
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 0 })
    await conciliarNegocio(V)
    expect((prismaMock.moneyAnomaly.createMany.mock.calls[0]?.[0] as any)?.data ?? []).toHaveLength(0)
  })

  it('sin plan clásico con Stripe no llama a Stripe', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
    expect(await conciliarNegocio(V)).toBe(0)
    expect(mockFacturas).not.toHaveBeenCalled()
  })
})
