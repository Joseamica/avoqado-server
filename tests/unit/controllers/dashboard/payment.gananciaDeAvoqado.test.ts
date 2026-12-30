/**
 * hz:20bf198f:D10 · «Pagos» del panel: la lista, el detalle y la edición no le mandan a la sucursal lo que el procesador le cobra a Avoqado ni lo que
 * Avoqado gana en cada cobro. Sólo un superadmin de verdad (leído de la base, no del token) los recibe.
 */
jest.mock('@/services/dashboard/payment.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/payment.dashboard.service'),
  getPaymentsData: jest.fn(),
  getPaymentById: jest.fn(),
  updatePayment: jest.fn(),
}))
import * as servicio from '@/services/dashboard/payment.dashboard.service'
import { getPayment, getPaymentsData, updatePayment } from '@/controllers/dashboard/payment.dashboard.controller'
import { prismaMock } from '@tests/__helpers__/setup'

const cobro = {
  id: 'p1',
  transactionCost: { amount: '200', venueChargeAmount: '5', providerCostAmount: '4', grossProfit: '1', profitMargin: '0.2' },
}
const llaves = (c: any) => Object.keys(c.transactionCost).sort()
const DEL_NEGOCIO = ['amount', 'venueChargeAmount']

async function las3(role: string, esDeVerdad: boolean) {
  jest.mocked(servicio.getPaymentsData).mockResolvedValue({ data: [cobro, cobro], meta: {} } as never)
  jest.mocked(servicio.getPaymentById).mockResolvedValue(cobro as never)
  jest.mocked(servicio.updatePayment).mockResolvedValue(cobro as never)
  prismaMock.payment.findFirst.mockResolvedValue({ id: 'p1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue(esDeVerdad ? { id: 'sv' } : null)
  const correr = async (f: any) => {
    const res: any = { status: () => res, json: jest.fn() }
    const next = jest.fn()
    await f(
      { params: { venueId: 'v1', paymentId: 'p1' }, query: {}, body: {}, authContext: { userId: 's1', venueId: 'v1', role } },
      res,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    return res.json.mock.calls[0][0]
  }
  const lista = await correr(getPaymentsData)
  return [...lista.data, await correr(getPayment), await correr(updatePayment)].map(llaves)
}

it.each([
  ['OWNER', false],
  ['MANAGER', false],
  ['SUPERADMIN', false],
])('🔴 %s (en la base no es superadmin): sólo lo que se le cobra al negocio', async (role, real) => {
  expect(await las3(role, real)).toEqual(Array(4).fill(DEL_NEGOCIO))
})
it('un superadmin de verdad sigue viendo la ganancia', async () => {
  expect(await las3('SUPERADMIN', true)).toEqual(Array(4).fill(Object.keys(cobro.transactionCost).sort()))
})
