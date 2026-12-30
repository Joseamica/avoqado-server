/**
 * 🔴 DINERO, contra PostgreSQL real — hz:14c40593:D4: antes de «Separar y cobrar», la terminal lee de la cuenta lo mismo que el POS: lo que
 * vale cada producto y, si no se puede separar, por qué. Los casos son los del POS (`../mobile/cuentaParaSepararContract`).
 */
import prisma from '@/utils/prismaClient'
import { getOrder, SELECT_DESCUENTO_DE_LA_CUENTA } from '@/services/tpv/order.tpv.service'
import { borrarLasMesas, mesa4 } from '@tests/__helpers__/mesaSeparada'
import { casosAlLeerLaCuenta } from '../mobile/cuentaParaSepararContract'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)
afterAll(borrarLasMesas)

casosAlLeerLaCuenta('la terminal', getOrder)

it('lo que se lee sólo para saberlo no viaja: con `orderCustomers` sin la ficha del cliente, una terminal instalada no abre la cuenta', async () => {
  const m = await mesa4()
  const { id: customerId } = await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Clienta' }, select: { id: true } })
  await prisma.orderCustomer.create({ data: { orderId: m.orderId, customerId, isPrimary: true } })

  const cuenta = JSON.parse(JSON.stringify(await getOrder(m.venueId, m.orderId)))
  expect(cuenta).not.toHaveProperty('orderCustomers')
  expect(cuenta).not.toHaveProperty('areaTicketCheckoutSession')
  const loDeSiempre = [...Object.keys(SELECT_DESCUENTO_DE_LA_CUENTA), 'createdAt', 'congeladoPorVales', 'itemId']
  expect(Object.keys(cuenta.orderDiscounts[0]).sort()).toEqual(loDeSiempre.sort())
})
