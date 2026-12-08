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
  _count: { checkoutSessions: 0, paymentLinks: 0, payments: 0 },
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
  prismaMock.reservation.groupBy.mockResolvedValue([])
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

// H2/J1: la misma regla que el borrado del canal: sólo lo atan las reservas con dinero o a las que se les emitió liga.
it('H2/J1: cuenta sólo las reservas que atan el canal (con dinero o con liga emitida)', async () => {
  prismaMock.reservationCheckout.groupBy.mockResolvedValue([])
  prismaMock.reservation.groupBy.mockResolvedValue([{ ecommerceMerchantId: 'c2', _count: { _all: 1 } }] as any)

  const vista = await getPaymentProviderBlockers('p1')

  expect(prismaMock.reservation.groupBy).toHaveBeenCalledWith({
    by: ['ecommerceMerchantId'],
    where: {
      ecommerceMerchantId: { in: ['c1', 'c2'] },
      OR: [
        { depositStatus: { in: ['PAID', 'REFUNDED', 'FORFEITED', 'DISPUTED'] } },
        { refundStatus: { in: ['PENDING', 'FAILED'] } },
        // J1: toda reserva a la que se le emitió liga, en cualquier estado (un vencimiento local no le pregunta a Stripe).
        { checkoutSessionId: { not: null } },
      ],
    },
    _count: { _all: true },
  })
  expect(prismaMock.ecommerceMerchant.findMany.mock.calls[0][0].select._count.select).not.toHaveProperty('reservations')
  expect(vista.ecommerceMerchants).toEqual([
    expect.objectContaining({ id: 'c1', removable: true }),
    expect.objectContaining({ id: 'c2', removable: false, reason: '1 reservación(es)' }),
  ])
})

// hz:fa9494ad:D3: la vista previa cuenta lo mismo que el borrado del canal del SUPERADMIN (antes decía «se puede quitar» y el borrado
// rebotaba): también los cobros de pedidos en línea con tarjeta. Una cuenta de Stripe activa sin historial la deja borrar, igual que él.
it('D3: un canal con cobros de pedidos en línea no se ofrece como «se puede quitar»; uno activo sin historial sí', async () => {
  prismaMock.reservationCheckout.groupBy.mockResolvedValue([])
  prismaMock.ecommerceMerchant.findMany.mockResolvedValue([
    { ...canal('c1'), chargesEnabled: false, _count: { checkoutSessions: 0, paymentLinks: 0, payments: 0, onlineOrderCharges: 3 } },
    { ...canal('c2'), chargesEnabled: true, _count: { checkoutSessions: 0, paymentLinks: 0, payments: 0, onlineOrderCharges: 0 } },
  ] as any)

  const vista = await getPaymentProviderBlockers('p1')

  expect(prismaMock.ecommerceMerchant.findMany.mock.calls[0][0].select._count.select).toHaveProperty('onlineOrderCharges', true)
  expect(vista.ecommerceMerchants).toEqual([
    expect.objectContaining({ id: 'c1', removable: false, reason: '3 cobro(s) de pedidos en línea' }),
    expect.objectContaining({ id: 'c2', removable: true, reason: undefined }),
  ])
})
