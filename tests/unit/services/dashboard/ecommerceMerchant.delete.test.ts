// M1 (revisión final, pedidos en línea fase 2): `OnlineOrderCharge.ecommerceMerchantId` es Restrict. Borrar un comercio con cargos de
// pedidos en línea debe contestar un 409 claro (como con las ligas de pago), nunca un 500 de la llave foránea.
import { prismaMock } from '@tests/__helpers__/setup'
import { deleteEcommerceMerchant, updateEcommerceMerchant } from '@/services/dashboard/ecommerceMerchant.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue({
    id: 'm1',
    venueId: 'v1',
    channelName: 'Tienda',
    chargesEnabled: false,
    onboardingStatus: 'PENDING',
    provider: { code: 'STRIPE_CONNECT' },
  } as any)
  prismaMock.checkoutSession.count.mockResolvedValue(0 as any)
  prismaMock.paymentLink.count.mockResolvedValue(0 as any)
  prismaMock.onlineOrderCharge.count.mockResolvedValue(0 as any)
  prismaMock.reservationCheckout.count.mockResolvedValue(0 as any)
  prismaMock.reservation.count.mockResolvedValue(0 as any)
})

describe('deleteEcommerceMerchant — cargos de pedidos en línea', () => {
  it('con cargos de pedidos en línea → 409 claro y no se borra', async () => {
    prismaMock.onlineOrderCharge.count.mockResolvedValue(2 as any)
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_ONLINE_ORDER_CHARGES',
      message: expect.stringContaining('2 cobros de pedidos en línea'),
    })
    expect(prismaMock.onlineOrderCharge.count).toHaveBeenCalledWith({ where: { ecommerceMerchantId: 'm1' } })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })

  it('sin cargos se borra como siempre', async () => {
    await expect(deleteEcommerceMerchant('m1', 'v1')).resolves.toEqual({ success: true, merchantId: 'm1' })
    expect(prismaMock.ecommerceMerchant.delete).toHaveBeenCalledWith({ where: { id: 'm1' } })
  })
})

// hz:ea4f509b:D7 F1: mientras una clienta paga su cita (cita por pagar ESPERANDO_PAGO), su pago sólo se lee y se registra con la cuenta
// de Stripe de este canal. Ni borrarlo ni cambiarle la cuenta.
describe('F1 · canal con pagos en línea de reservas en curso', () => {
  const existente = {
    id: 'm1',
    venueId: 'v1',
    channelName: 'Tienda',
    providerId: 'p1',
    providerCredentials: { connectAccountId: 'acct_1' },
  }
  beforeEach(() => {
    prismaMock.reservationCheckout.count.mockResolvedValue(1 as any)
    prismaMock.ecommerceMerchant.update.mockResolvedValue({ id: 'm1' } as any)
  })

  it('borrar → 400 que dice por qué, sin borrar', async () => {
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Tiene 1 pago en línea de reservas en curso'),
    })
    expect(prismaMock.reservationCheckout.count).toHaveBeenCalledWith({ where: { ecommerceMerchantId: 'm1', status: 'ESPERANDO_PAGO' } })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })

  it('cambiar a otra cuenta de Stripe → 400, sin tocar el canal', async () => {
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(existente as any)

    await expect(updateEcommerceMerchant('m1', { providerCredentials: { connectAccountId: 'acct_2' } } as any, 'v1')).rejects.toMatchObject(
      { statusCode: 400, message: expect.stringContaining('pago en línea de reservas en curso') },
    )
    expect(prismaMock.ecommerceMerchant.update).not.toHaveBeenCalled()
  })

  it('cambiar de proveedor → 400, sin tocar el canal', async () => {
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(existente as any)

    await expect(updateEcommerceMerchant('m1', { providerId: 'p2' } as any, 'v1')).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.ecommerceMerchant.update).not.toHaveBeenCalled()
  })

  it('regresión: cambiar el nombre o mandar la misma cuenta → se guarda', async () => {
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(existente as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await updateEcommerceMerchant(
      'm1',
      { channelName: 'Tienda 2', providerId: 'p1', providerCredentials: { connectAccountId: 'acct_1' } } as any,
      'v1',
    )
    expect(prismaMock.ecommerceMerchant.update).toHaveBeenCalledTimes(1)
  })

  it('regresión: sin citas por pagar → se puede cambiar de cuenta', async () => {
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue(existente as any)
    prismaMock.reservationCheckout.count.mockResolvedValue(0 as any)

    await updateEcommerceMerchant('m1', { providerCredentials: { connectAccountId: 'acct_2' } } as any, 'v1')
    expect(prismaMock.ecommerceMerchant.update).toHaveBeenCalledTimes(1)
  })
})

// hz:ea4f509b:D7 G1 (Codex r2 B1): una cita pagada guarda el canal que cobró; su devolución lo necesita. El panel lo cuenta como
// historial con la MISMA regla que el borrado del SUPERADMIN (toda reserva ligada al canal).
describe('G1 · canal con reservas que cobraron por él', () => {
  it('borrar desde el panel → 409 que lo dice, sin borrar', async () => {
    prismaMock.reservation.count.mockResolvedValue(2 as any)

    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
      message: expect.stringContaining('2 reservaciones con anticipo en línea'),
    })
    expect(prismaMock.reservation.count).toHaveBeenCalledWith({
      where: {
        ecommerceMerchantId: 'm1',
        // H2: sólo las reservas con dinero (un anticipo vencido o nunca pagado no ata el canal).
        OR: [
          { depositStatus: { in: ['PAID', 'REFUNDED', 'FORFEITED', 'DISPUTED'] } },
          { refundStatus: { in: ['PENDING', 'FAILED'] } },
          // I1: anticipo pendiente con su liga instalada: todavía se puede pagar (y luego devolver) con este canal.
          { depositStatus: 'PENDING', checkoutSessionId: { not: null } },
        ],
      },
    })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })
})
