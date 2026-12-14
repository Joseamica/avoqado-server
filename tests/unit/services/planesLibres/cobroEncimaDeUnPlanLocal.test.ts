// D8: el caso de dinero que abre el aviso de una factura pagada cuando había un plan local. Lo que hace contra Postgres está en
// tests/integration/planesLibres/vigilante.integration.test.ts; aquí, que nunca cambia lo que contesta el aviso.
import { prismaMock } from '@tests/__helpers__/setup'
import { casoSiSeCobraEncimaDeUnPlanLocal } from '@/services/planesLibres/cobroEncimaDeUnPlanLocal'

const V = 'cvenue0000000000000000001'
const factura = (o: Record<string, unknown> = {}) =>
  ({ id: 'in_1', amount_paid: 115_884, status_transitions: { paid_at: Math.floor(Date.now() / 1000) }, ...o }) as never

describe('casoSiSeCobraEncimaDeUnPlanLocal', () => {
  beforeEach(() => jest.clearAllMocks())

  it('sin plan local (el interruptor apagado): UNA lectura y ningún caso', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    expect(await casoSiSeCobraEncimaDeUnPlanLocal(V, 'sub_1', factura())).toBe(0)
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('una factura en $0 no lee nada', async () => {
    expect(await casoSiSeCobraEncimaDeUnPlanLocal(V, 'sub_1', factura({ amount_paid: 0 }))).toBe(0)
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  it('🔴 si la base falla, no lanza (el aviso sigue igual) y lo deja en el log con 🚨', async () => {
    prismaMock.contratoLocal.findMany.mockRejectedValue(new Error('base caída'))
    await expect(casoSiSeCobraEncimaDeUnPlanLocal(V, 'sub_1', factura())).resolves.toBe(0)
    const logger = jest.requireMock('@/config/logger').default as { error: jest.Mock }
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('🚨'), expect.objectContaining({ venueId: V, invoiceId: 'in_1' }))
  })

  it('con una cortesía vigente al cobrarse: el caso con la factura como llave y el monto en pesos', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([{ tipo: 'CORTESIA', endsAt: new Date(Date.now() + 10 * 86_400_000) }] as never)
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    expect(await casoSiSeCobraEncimaDeUnPlanLocal(V, 'sub_1', factura())).toBe(1)
    const [fila] = (prismaMock.moneyAnomaly.createMany.mock.calls[0][0] as any).data
    expect(fila).toMatchObject({ category: 'CARD_PLAN_OVER_LOCAL_PLAN', stripeEventId: 'factura:in_1', venueId: V, amount: '1158.84' })
  })
})
