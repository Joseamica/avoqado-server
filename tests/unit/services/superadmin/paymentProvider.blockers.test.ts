/**
 * hz:ea4f509b:D7 G4 (Codex r2 B3): la vista previa de «Borrar provider» del SUPERADMIN dice si cada canal se puede quitar. Debe
 * contar lo mismo que el borrado del canal: un canal con citas por pagar esperando su pago (una clienta pagando en Stripe) no se
 * ofrece como «se puede quitar», porque el borrado lo rechaza con un 400.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getPaymentProviderBlockers } from '@/services/superadmin/paymentProvider.service'

const canal = (id: string) => ({
  id,
  providerMerchantId: `acct_${id}`,
  venue: { name: 'Negocio' },
  _count: { checkoutSessions: 0, paymentLinks: 0, payments: 0, reservations: 0 },
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.paymentProvider.findUnique.mockResolvedValue({
    code: 'STRIPE_CONNECT',
    name: 'Stripe Connect',
    _count: { merchants: 0, ecommerceMerchants: 2, webhooks: 0, eventLogs: 0, costStructures: 0 },
  } as any)
  prismaMock.merchantAccount.findMany.mockResolvedValue([])
  prismaMock.ecommerceMerchant.findMany.mockResolvedValue([canal('c1'), canal('c2')] as any)
  prismaMock.reservationCheckout.groupBy.mockResolvedValue([{ ecommerceMerchantId: 'c1', _count: { _all: 2 } }] as any)
})

it('G4: el canal con citas por pagar esperando su pago no se ofrece como «se puede quitar»; el otro sí', async () => {
  const vista = await getPaymentProviderBlockers('p1')

  expect(prismaMock.reservationCheckout.groupBy).toHaveBeenCalledWith({
    by: ['ecommerceMerchantId'],
    where: { ecommerceMerchantId: { in: ['c1', 'c2'] }, status: 'ESPERANDO_PAGO' },
    _count: { _all: true },
  })
  expect(vista.ecommerceMerchants).toEqual([
    expect.objectContaining({ id: 'c1', removable: false, reason: '2 pago(s) en línea de reservas en curso' }),
    expect.objectContaining({ id: 'c2', removable: true, reason: undefined }),
  ])
})
