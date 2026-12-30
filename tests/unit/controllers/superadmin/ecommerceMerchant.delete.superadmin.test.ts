// M1 (revisión final, pedidos en línea fase 2): el borrado de superadmin también cuenta los cobros de pedidos en línea (Restrict) y
// contesta su «tiene historial» de siempre, nunca un 500 de la llave foránea.
import { prismaMock } from '@tests/__helpers__/setup'
import { deleteEcommerceMerchant } from '@/controllers/superadmin/ecommerceMerchants.superadmin.controller'

jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))

const res = () => {
  const r: any = {}
  r.status = jest.fn(() => r)
  r.json = jest.fn(() => r)
  return r
}
const merchant = (onlineOrderCharges: number) => ({
  id: 'm1',
  venueId: 'v1',
  providerId: 'p1',
  _count: { checkoutSessions: 0, paymentLinks: 0, payments: 0, reservations: 0, onlineOrderCharges },
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.reservationCheckout.count.mockResolvedValue(0 as any)
  prismaMock.reservation.count.mockResolvedValue(0 as any)
  prismaMock.checkoutSession.count.mockResolvedValue(0 as any)
})

it('con cobros de pedidos en línea → rechazo claro que los nombra, sin borrar', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(merchant(3) as any)
  const r = res()
  await deleteEcommerceMerchant({ params: { id: 'm1' }, headers: {} } as any, r)
  expect(prismaMock.ecommerceMerchant.findUnique.mock.calls[0][0].include._count.select).toMatchObject({ onlineOrderCharges: true })
  expect(r.status).toHaveBeenCalledWith(400)
  expect(r.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, error: expect.stringContaining('3 cobro(s) de pedidos en línea') }),
  )
  expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
})

it('sin historial se borra', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(merchant(0) as any)
  const r = res()
  await deleteEcommerceMerchant({ params: { id: 'm1' }, headers: {} } as any, r)
  expect(prismaMock.ecommerceMerchant.delete).toHaveBeenCalledWith({ where: { id: 'm1' } })
})

// hz:ea4f509b:D7 F1: mientras una clienta paga su cita (cita por pagar ESPERANDO_PAGO), el pago sólo se puede leer y registrar con
// este canal. Borrarlo dejaría el cobro sin cita y sin devolución automática.
it('F1: con pagos en línea de reservas en curso → 400 que dice por qué, sin borrar', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(merchant(0) as any)
  prismaMock.reservationCheckout.count.mockResolvedValue(2 as any)
  const r = res()
  await deleteEcommerceMerchant({ params: { id: 'm1' }, headers: {} } as any, r)
  expect(prismaMock.reservationCheckout.count).toHaveBeenCalledWith({ where: { ecommerceMerchantId: 'm1', status: 'ESPERANDO_PAGO' } })
  expect(r.status).toHaveBeenCalledWith(400)
  expect(r.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, error: expect.stringContaining('Tiene 2 pagos en línea de reservas en curso') }),
  )
  expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
})

// hz:ea4f509b:D7 G1: la regla de «reservaciones del canal» es UNA para el SUPERADMIN y el panel (`reservasDelCanal`).
it('G1: cuenta las reservaciones del canal con la misma función que el panel → 400 que las nombra, sin borrar', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(merchant(0) as any)
  prismaMock.reservation.count.mockResolvedValue(3 as any)
  const r = res()
  await deleteEcommerceMerchant({ params: { id: 'm1' }, headers: {} } as any, r)
  expect(prismaMock.reservation.count).toHaveBeenCalledWith({
    where: {
      ecommerceMerchantId: 'm1',
      // H2: sólo las reservas con dinero (un anticipo vencido o nunca pagado no ata el canal).
      OR: [
        { depositStatus: { in: ['PAID', 'REFUNDED', 'FORFEITED', 'DISPUTED'] } },
        { refundStatus: { in: ['PENDING', 'FAILED'] } },
        // J1: toda reserva a la que se le emitió liga, en cualquier estado (un vencimiento local no le pregunta a Stripe).
        { checkoutSessionId: { not: null } },
      ],
    },
  })
  expect(r.status).toHaveBeenCalledWith(400)
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('3 reservación(es)') }))
  expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
})

// hz:3e3883b6:D4: contar y borrar por separado dejaba un hueco: un pago abierto en medio se iba con el canal.
it('🔴 una clienta abre su pago justo después de la revisión → 400, sin borrar', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(merchant(0) as any)
  prismaMock.checkoutSession.count.mockResolvedValueOnce(1 as any)
  const r = res()
  await deleteEcommerceMerchant({ params: { id: 'm1' }, headers: {} } as any, r)
  expect(r.status).toHaveBeenCalledWith(400)
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('sesión(es) de checkout') }))
  expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
})
