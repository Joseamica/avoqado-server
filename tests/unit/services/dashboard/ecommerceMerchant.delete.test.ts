// M1 (revisión final, pedidos en línea fase 2): `OnlineOrderCharge.ecommerceMerchantId` es Restrict. Borrar un comercio con cargos de
// pedidos en línea debe contestar un 409 claro (como con las ligas de pago), nunca un 500 de la llave foránea.
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  deleteEcommerceMerchant,
  toggleEcommerceMerchantStatus,
  updateEcommerceMerchant,
} from '@/services/dashboard/ecommerceMerchant.service'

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
  prismaMock.payment.count.mockResolvedValue(0 as any)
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

  // hz:866db0a4:D5: sin el canal, sus cobros ya no se pueden devolver a la tarjeta (la llave foránea los dejaría sin canal, sin avisar).
  it('con cobros de ligas de pago → 409 claro y no se borra', async () => {
    prismaMock.payment.count.mockResolvedValue(1 as any)
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_PAYMENTS',
      message:
        'No se puede eliminar este canal: tiene 1 cobro en línea (se necesitan para devolverlos). Usa "Desactivar" para pausar el canal.',
    })
    expect(prismaMock.payment.count).toHaveBeenCalledWith({ where: { ecommerceMerchantId: 'm1' } })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })

  // hz:3e3883b6:D4: el borrado se lleva la sesión, y con ella lo único con qué encontrar un cobro que no se ha aclarado.
  it('🔴 con un cobro sin aclarar → 409 claro y no se borra', async () => {
    prismaMock.checkoutSession.count.mockResolvedValue(1 as any)
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES',
      message:
        'No se puede eliminar este canal: tiene 1 cobro sin aclarar (se necesita para encontrarlo). Usa "Desactivar" para pausar el canal.',
    })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })

  describe('[repetirNoDuplica:borrarCanalDeCobro] la base aborta el primer intento (40P01) ya al borrar', () => {
    beforeEach(() => {
      prismaMock.ecommerceMerchant.delete.mockReset()
      prismaMock.ecommerceMerchant.delete.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }))
      prismaMock.ecommerceMerchant.delete.mockResolvedValue({ id: 'm1' } as any)
    })

    it('se repite completo y la bitácora dice UN borrado', async () => {
      await expect(deleteEcommerceMerchant('m1', 'v1')).resolves.toEqual({ success: true, merchantId: 'm1' })
      expect(prismaMock.ecommerceMerchant.delete).toHaveBeenCalledTimes(2)
      expect(logAction).toHaveBeenCalledTimes(1)
    })

    it('🔴 si mientras tanto alguien empezó a pagar, manda el segundo intento: no se borra ni se anota', async () => {
      prismaMock.checkoutSession.count.mockResolvedValueOnce(0 as any).mockResolvedValue(1 as any)
      await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({ code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES' })
      expect(prismaMock.ecommerceMerchant.delete).toHaveBeenCalledTimes(1)
      expect(logAction).not.toHaveBeenCalled()
    })
  })

  it('🔴 un pago que pasa de abierto a cobrando ENTRE dos lecturas no se escapa', async () => {
    let estado = 'PENDING'
    prismaMock.checkoutSession.count.mockImplementation((async ({ where }: any) => {
      const visto = [where, ...(where.OR ?? [])].some(w => w.status?.in?.includes(estado) || w.status === estado)
      estado = 'CHARGING' // la clienta toca «Pagar» justo después de cada lectura
      return visto ? 1 : 0
    }) as any)
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toThrow('No se puede eliminar este canal')
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })

  it('regresión: con un formulario abierto que nadie mandó → el 400 de siempre', async () => {
    prismaMock.checkoutSession.count.mockImplementation((async ({ where }: any) =>
      (where.OR ?? []).some((w: any) => w.status?.in?.includes('PENDING')) ? 1 : 0) as any)
    await expect(deleteEcommerceMerchant('m1', 'v1')).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede eliminar este canal: tiene 1 sesión de pago activa. Cancela esas sesiones e inténtalo de nuevo.',
    })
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
          // J1: toda reserva a la que se le emitió liga, en cualquier estado (un vencimiento local no le pregunta a Stripe).
          { checkoutSessionId: { not: null } },
        ],
      },
    })
    expect(prismaMock.ecommerceMerchant.delete).not.toHaveBeenCalled()
  })
})

// hz:0e9fdf20:D14: con depósitos ya cobrados, cambiar la cuenta de Stripe del canal dejaba su devolución preguntándole a la cuenta nueva,
// que no conoce ese pago. Misma regla que el borrado.
describe('D14 · cambiar la cuenta de un canal con reservas que cobraron por él', () => {
  beforeEach(() => {
    prismaMock.ecommerceMerchant.findUnique.mockResolvedValue({
      id: 'm1',
      venueId: 'v1',
      channelName: 'Tienda',
      providerId: 'p1',
      providerCredentials: { connectAccountId: 'acct_1' },
    } as any)
    prismaMock.ecommerceMerchant.update.mockResolvedValue({ id: 'm1' } as any)
    prismaMock.reservation.count.mockResolvedValue(2 as any)
  })

  it.each([
    ['otra cuenta de Stripe', { providerCredentials: { connectAccountId: 'acct_2' } }],
    ['credenciales sin la cuenta', { providerCredentials: { businessType: 'company' } }],
    ['otro proveedor', { providerId: 'p2' }],
  ])('%s → 409 que dice qué hacer, sin tocar el canal', async (_caso, cambio) => {
    await expect(updateEcommerceMerchant('m1', cambio as any, 'v1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
      message: expect.stringMatching(/2 reservaciones con anticipo en línea.*desactiva éste y crea otro canal/),
    })
    expect(prismaMock.ecommerceMerchant.update).not.toHaveBeenCalled()
  })

  it('regresión: el nombre, si está activo y la misma cuenta se guardan igual', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)
    await updateEcommerceMerchant(
      'm1',
      {
        channelName: 'Tienda 2',
        active: false,
        providerId: 'p1',
        providerCredentials: { connectAccountId: 'acct_1', businessType: 'company' },
      } as any,
      'v1',
    )
    expect(prismaMock.ecommerceMerchant.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ channelName: 'Tienda 2', active: false }) }),
    )
  })
})

// hz:5889992b:D1: apagar un canal detiene sus ligas de pago; la bitácora dice quién y qué cambió.
it('activar o desactivar un canal queda en la bitácora', async () => {
  prismaMock.ecommerceMerchant.findUnique.mockResolvedValue({ id: 'm1', venueId: 'v1', active: true } as any)
  prismaMock.ecommerceMerchant.update.mockResolvedValue({ id: 'm1', active: false, channelName: 'Tienda' } as any)
  await toggleEcommerceMerchantStatus('m1', false, 'v1')
  expect(logAction).toHaveBeenCalledWith(
    expect.objectContaining({
      venueId: 'v1',
      action: 'ECOMMERCE_MERCHANT_UPDATED',
      entityId: 'm1',
      data: { activeBefore: true, active: false },
    }),
  )
})
