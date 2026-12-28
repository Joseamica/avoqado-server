import { Prisma } from '@prisma/client'
import { ReservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'
import * as providerRegistry from '@/services/payments/provider-registry'
import { MOTIVO_PLAZO_VENCIDO } from '@/services/payments/cobroDelDeposito'

import { prismaMock } from '../../__helpers__/setup'

// hz:cf6cbc51:D1 r4 #5: Stripe rechaza una liga que vence a menos de 30 min de crearla. Una cita cuyo pago quedó sin liga y ya no
// tiene ese tiempo nunca podrá pagarse: se vence en ese mismo barrido en vez de apartar el horario hasta la siguiente hora.
describe('recuperación de ligas de depósito · sin tiempo para una liga nueva', () => {
  const huerfana = (minutosParaVencer: number) => ({
    id: 'res-1',
    venueId: 'venue-1',
    ecommerceMerchantId: null,
    depositAmount: '400',
    depositExpiresAt: new Date(Date.now() + minutosParaVencer * 60_000),
    idempotencyKey: 'llave-1',
    channel: 'WEB',
    cobroAceptado: { hoy: '400.00', enLaCita: '0.00' },
    confirmationCode: 'RES-1',
    cancelSecret: 'clave-1',
    guestEmail: null,
    venue: { id: 'venue-1', name: 'Venue', slug: 'venue' },
  })
  const recuperar = () => (new ReservationDepositReconciliationJob() as any).recoverOrphanCheckoutSessions()

  beforeEach(() => jest.clearAllMocks())

  it('le quedan 20 min → no pide liga a Stripe y la vence como el barrido (sólo si sigue sin liga y pendiente)', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(20)] as any)
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 })
    const getProvider = jest.spyOn(providerRegistry, 'getProvider')

    await recuperar()

    expect(getProvider).not.toHaveBeenCalled()
    // hz:0e9fdf20:D15: sólo cancela la que sigue esperando; la segunda consulta vence el depósito de las demás, sin tocar su estado.
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(2)
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'res-1',
        depositStatus: 'PENDING',
        checkoutSessionId: null,
        depositRequestedAt: null,
        status: { in: ['PENDING', 'CONFIRMED'] },
      },
      data: expect.objectContaining({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: MOTIVO_PLAZO_VENCIDO,
        depositStatus: 'EXPIRED',
      }),
    })
  })

  it('ya no espera a la clienta (la canceló una persona, llegó…) → sólo vence el depósito y conserva quién la canceló', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(10)] as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })

    await recuperar()

    expect(prismaMock.reservation.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'res-1',
        depositStatus: 'PENDING',
        checkoutSessionId: null,
        depositRequestedAt: null,
        status: { notIn: ['PENDING', 'CONFIRMED'] },
      },
      data: { depositStatus: 'EXPIRED' },
    })
  })

  // Revisión de compatibilidad r3 #3: Stripe acepta una liga que vence a 30 min o más; con 30 min 30 s todavía se intenta.
  it('le quedan 30 min 30 s → todavía intenta crear la liga, no la vence', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(30.5)] as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await recuperar()

    expect(prismaMock.ecommerceMerchant.findFirst).toHaveBeenCalled()
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  // r3 #3: una reserva que hizo RECEPCIÓN (no la página) sigue como antes de D1: se intenta la liga y sólo la vence el plazo.
  it('reserva de recepción con 20 min → no la vence antes de su plazo (sigue como antes)', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([{ ...huerfana(20), channel: 'DASHBOARD', cobroAceptado: null }] as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await recuperar()

    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  // hz:0e9fdf20:D1: entre leerla y guardar la liga, la cita se canceló (su anticipo ya venció) o el personal pidió otro: esa liga no se le pone.
  it('la liga nueva sólo se guarda si sigue pendiente, sin liga y no la pidió el personal', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([{ ...huerfana(60), depositAmount: new Prisma.Decimal(400) }] as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue({ id: 'm-1', platformFeeBps: 100 } as any)
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 })
    const createCheckoutSession = jest.fn(async () => ({ id: 'cs_nueva' }))
    jest.spyOn(providerRegistry, 'getProvider').mockReturnValue({ createCheckoutSession } as any)

    await recuperar()

    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    // hz:0f02ba7c:D8: la dirección general, igual a la del alta (misma llave de Stripe), abre «Tu Reservación».
    expect(createCheckoutSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        successUrl: expect.stringMatching(
          /\/venue\?manage=clave-1&payment=success&reservationId=res-1&session_id=\{CHECKOUT_SESSION_ID\}$/,
        ),
        cancelUrl: expect.stringMatching(/\/venue\?manage=clave-1&payment=cancelled&reservationId=res-1$/),
      }),
    )
    expect(prismaMock.reservation.updateMany.mock.calls.map((c: any[]) => c[0].where)).toEqual([
      { id: 'res-1', checkoutSessionId: null, depositStatus: 'PENDING', depositRequestedAt: null },
    ])
  })

  it('regresión: le quedan 60 min → sigue intentando crear la liga, no la vence', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(60)] as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await recuperar()

    expect(prismaMock.ecommerceMerchant.findFirst).toHaveBeenCalled()
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })
})

// hz:0f02ba7c:D5 (Codex r5 #2): la base falla al leer el comercio de una; las demás se consultan en esta misma vuelta.
it('no se pudo leer el comercio de una reserva: la siguiente se consulta igual', async () => {
  jest.clearAllMocks()
  const porPagar = (id: string) => ({ id, venueId: 'venue-1', ecommerceMerchantId: null, checkoutSessionId: `cs_${id}` })
  prismaMock.reservation.findMany.mockResolvedValueOnce([porPagar('res-2'), porPagar('res-1')] as any).mockResolvedValueOnce([])
  prismaMock.ecommerceMerchant.findFirst.mockRejectedValueOnce(new Error('sin conexión')).mockResolvedValueOnce({ id: 'com-1' } as any)
  const getPaymentStatus = jest.fn().mockResolvedValue({ status: 'PENDING' })
  jest.spyOn(providerRegistry, 'getProvider').mockReturnValue({ getPaymentStatus } as any)

  await (new ReservationDepositReconciliationJob() as any).reconcileCheckoutSessions()

  expect(getPaymentStatus.mock.calls.map(c => c[1])).toEqual(['cs_res-1'])
})
