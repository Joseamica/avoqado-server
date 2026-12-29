/**
 * El motivo con que se rechaza o se cancela un pedido, dicho con las palabras de Uber (hz:8bb3aa34:D3).
 *
 * Su lista (developer.uber.com/docs/eats/references/api/order_suite, leída el 29-dic-2026) es la misma para los dos y es cerrada:
 * un valor que no conoce puede costar un 400, como ya pasó con `PAUSED` en el estado de la tienda.
 */
import { uberAdapter, type UberDenyReason } from '@/services/delivery-channels/providers/uber-eats/uber.adapter'
import { uberApi } from '@/services/delivery-channels/providers/uber-eats/uber.client'

jest.mock('@/services/delivery-channels/providers/uber-eats/uber.client', () => ({ uberApi: jest.fn(), fetchUberOrder: jest.fn() }))

const api = uberApi as jest.MockedFunction<typeof uberApi>
const cuerpo = () => api.mock.calls[0][0].body

beforeEach(() => {
  jest.clearAllMocks()
  api.mockResolvedValue({ status: 200, json: {}, text: '{}' })
})

const MOTIVOS: [UberDenyReason, string][] = [
  ['OUT_OF_ITEMS', 'ITEM_ISSUE'],
  ['STORE_CLOSED', 'STORE_CLOSED'],
  ['TOO_BUSY', 'RESTAURANT_TOO_BUSY'],
  ['INSTRUCTIONS', 'SPECIAL_INSTRUCTIONS'],
  ['OTHER', 'OTHER'],
]

describe('uber.adapter: el motivo va con las palabras de Uber', () => {
  it.each(MOTIVOS)('cancelar por %s dice %s', async (nuestro, suyo) => {
    await uberAdapter.cancelOrder('pedido-1', 'tienda-1', nuestro)
    expect(api.mock.calls[0][0].path).toBe('/v1/delivery/order/pedido-1/cancel')
    expect(cuerpo()).toEqual({ cancellation_reason: { type: suyo, info: nuestro } })
  })

  it.each(MOTIVOS)('rechazar por %s dice %s', async (nuestro, suyo) => {
    await uberAdapter.denyOrder('pedido-1', 'tienda-1', nuestro)
    expect(api.mock.calls[0][0].path).toBe('/v1/delivery/order/pedido-1/deny')
    expect(cuerpo()).toEqual({ deny_reason: { type: suyo, info: nuestro } })
  })

  it('sin motivo, los dos dicen «otro»: nunca se inventa que faltó un producto', async () => {
    await uberAdapter.cancelOrder('pedido-1', 'tienda-1')
    expect(cuerpo()).toEqual({ cancellation_reason: { type: 'OTHER', info: 'OTHER' } })
    api.mockClear()
    await uberAdapter.denyOrder('pedido-1', 'tienda-1')
    expect(cuerpo()).toEqual({ deny_reason: { type: 'OTHER', info: 'OTHER' } })
  })
})
