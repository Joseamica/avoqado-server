/**
 * hz:ea4f509b:D2 (dirección A, 7-dic): un solo dueño de la devolución del depósito de una reserva. La decisión la toma quien cancela,
 * en su transacción; aquí sólo se ejecuta, apartando la fila, y el resultado sólo se escribe sobre lo que se apartó.
 */
const provider = { refund: jest.fn(), getRefund: jest.fn(), listRefunds: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const sendNotification = jest.fn()
jest.mock('@/services/dashboard/notification.service', () => ({
  __esModule: true,
  sendNotification: (...a: unknown[]) => sendNotification(...a),
}))
const duenosYGerentes = jest.fn()
jest.mock('@/services/tpv/avisoDeCobroTardio', () => ({ __esModule: true, duenosYGerentes: (...a: unknown[]) => duenosYGerentes(...a) }))
const broadcastNewNotification = jest.fn()
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: () => ({ broadcastNewNotification: (...a: unknown[]) => broadcastNewNotification(...a) }) },
}))

import { prismaMock } from '@tests/__helpers__/setup'
import {
  devolverDepositoPedido,
  esperaTrasIntentos,
  CATEGORIA_DEVOLUCION_TARDA,
  INTENTOS_ANTES_DE_AVISAR,
  reintentarDevolucionesPedidas,
} from '@/services/payments/devolucionDelDeposito'
import { resolverAlertaSiYaSeDevolvio } from '@/services/payments/cobroDelDeposito'
import { BadRequestError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'venue-1'
const AHORA = new Date('2026-12-07T12:00:00Z')
const MERCHANT = { id: 'em-1', provider: { code: 'STRIPE_CONNECT' } }

const pedida = (extra: Record<string, unknown> = {}) => ({
  id: 'res-1',
  venueId: VENUE,
  confirmationCode: 'RES-1',
  depositStatus: 'PAID',
  depositProcessorRef: 'pi_1',
  refundStatus: 'PENDING',
  refundProcessorRef: null,
  refundRetryCount: 0,
  refundRequestedAt: AHORA,
  ecommerceMerchantId: 'em-1',
  ...extra,
})

const stripeError = (type: string, statusCode: number, code?: string) =>
  Object.assign(new Error(`stripe ${type} ${code ?? ''}`), { type, statusCode, code })

/** Lo que se escribió al terminar el intento (la segunda escritura: la primera es el apartado). */
const resultado = () => prismaMock.reservation.updateMany.mock.calls[1]?.[0]

beforeEach(() => {
  provider.refund.mockReset().mockResolvedValue({ refundId: 're_1', amount: 10000, status: 'SUCCEEDED' })
  provider.getRefund.mockReset()
  provider.listRefunds.mockReset().mockResolvedValue([])
  prismaMock.reservation.findFirst.mockResolvedValue(pedida() as never)
  prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as never)
  prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(MERCHANT as never)
  prismaMock.moneyAnomaly.updateMany.mockResolvedValue({ count: 0 } as never)
  sendNotification.mockReset().mockResolvedValue({ id: 'n-1' })
  prismaMock.notification.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findMany.mockResolvedValue([{ staffId: 'dueña' }, { staffId: 'admin' }] as never)
  // Codex r10 #4: los mismos destinatarios que el aviso de dinero del cobro aprobado tarde (incluye a la dueña de la organización).
  duenosYGerentes.mockReset().mockResolvedValue([
    { staffId: 'dueña-org', email: 'duena@example.com' },
    { staffId: 'admin', email: null },
  ])
  prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 } as never)
  prismaMock.notification.create.mockImplementation((async (a: any) => ({ id: `n-${a.data.recipientId}`, ...a.data })) as never)
  // hz:cf0cb7d8:D5: el aviso de «tarda» relee la reserva con candado; por default sigue «en proceso».
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'res-1' }] as never)
})

describe('devolverDepositoPedido', () => {
  it('🔴 primer intento: aparta la fila, devuelve con la llave fija y anota «reembolsado» sólo sobre su apartado', async () => {
    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(prismaMock.reservation.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'res-1', venueId: VENUE, refundStatus: 'PENDING', depositStatus: 'PAID', refundRetryCount: 0 },
      data: { refundRetryCount: 1, refundRequestedAt: AHORA },
    })
    expect(provider.refund).toHaveBeenCalledWith(
      MERCHANT,
      expect.objectContaining({ paymentIntentId: 'pi_1', idempotencyKey: 'reservation-deposit-refund:res-1:v1' }),
    )
    // Codex r9 #1: CADA intento consulta primero las devoluciones del cobro (también el primero).
    expect(provider.listRefunds).toHaveBeenCalledWith(MERCHANT, 'pi_1')
    expect(resultado()).toEqual({
      where: { id: 'res-1', venueId: VENUE, refundStatus: 'PENDING', refundRetryCount: 1 },
      data: expect.objectContaining({
        refundStatus: 'SUCCEEDED',
        refundProcessorRef: 're_1',
        refundFailedReason: null,
        depositStatus: 'REFUNDED',
        depositRefundedAt: expect.any(Date),
      }),
    })
    // La alerta de dinero de un cobro sobre una reserva cancelada se cierra al quedar devuelto.
    expect(prismaMock.moneyAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ reservationId: 'res-1', resolvedAt: null }),
        data: expect.objectContaining({ resolution: 'Depósito devuelto solo', resolutionKind: 'DEVUELTO' }),
      }),
    )
  })

  it('hz:fa9494ad:D7: «reembolsado» lleva la hora en que Stripe la confirmó y queda en la bitácora del negocio', async () => {
    let alResponder = 0
    provider.refund.mockImplementation(async () => {
      alResponder = Date.now()
      return { refundId: 're_1', amount: 10000, status: 'SUCCEEDED' }
    })

    await devolverDepositoPedido('res-1', VENUE, AHORA)
    await new Promise(r => setImmediate(r))

    const sello = resultado().data.depositRefundedAt as Date
    expect(sello.getTime()).toBeGreaterThanOrEqual(alResponder)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: VENUE,
        action: 'RESERVATION_DEPOSIT_REFUNDED',
        entity: 'Reservation',
        entityId: 'res-1',
        data: expect.objectContaining({ confirmationCode: 'RES-1', refundProcessorRef: 're_1', intento: 1 }),
      }),
    )
  })

  it('hz:fa9494ad:D7: una devolución que no se pudo hacer también queda en la bitácora', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeInvalidRequestError', 400, 'resource_missing'))

    await devolverDepositoPedido('res-1', VENUE, AHORA)
    await new Promise(r => setImmediate(r))

    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'RESERVATION_DEPOSIT_REFUND_FAILED', entityId: 'res-1' }))
  })

  it('🔴 si otro intento ganó el apartado, no llama a Stripe', async () => {
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 0 } as never)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(provider.refund).not.toHaveBeenCalled()
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(1)
  })

  it('🔴 un intento que todavía no espera lo suyo (otro sigue en Stripe, o va en su espera) no aparta ni llama', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: 2, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(2) + 1000) }) as never,
    )

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(provider.refund).not.toHaveBeenCalled()
  })

  it.each([
    ['sin devolución pedida', { refundStatus: null }],
    ['ya devuelta', { refundStatus: 'SUCCEEDED' }],
    ['ya fallida (la ve el dueño)', { refundStatus: 'FAILED' }],
    ['depósito retenido', { depositStatus: 'FORFEITED' }],
    ['sin cobro de Stripe', { depositProcessorRef: null }],
  ])('%s → no toca nada', async (_caso, extra) => {
    prismaMock.reservation.findFirst.mockResolvedValue(pedida(extra) as never)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
    expect(provider.refund).not.toHaveBeenCalled()
  })

  it('Stripe la deja pendiente → sigue «en proceso» con su id; el siguiente intento la consulta sin pedir otra', async () => {
    provider.refund.mockResolvedValue({ refundId: 're_p', amount: 10000, status: 'PENDING' })
    await devolverDepositoPedido('res-1', VENUE, AHORA)
    expect(resultado().data).toMatchObject({ refundStatus: 'PENDING', refundProcessorRef: 're_p' })
    expect(resultado().data).not.toHaveProperty('depositStatus')

    prismaMock.reservation.updateMany.mockClear()
    provider.refund.mockClear()
    const despues = new Date(AHORA.getTime() + esperaTrasIntentos(1))
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: 1, refundProcessorRef: 're_p', refundRequestedAt: AHORA }) as never,
    )
    provider.getRefund.mockResolvedValue({ refundId: 're_p', status: 'SUCCEEDED', amountCents: 10000, failureReason: null })

    await devolverDepositoPedido('res-1', VENUE, despues)

    expect(provider.refund).not.toHaveBeenCalled()
    expect(provider.getRefund).toHaveBeenCalledWith(MERCHANT, 're_p')
    expect(resultado().data).toMatchObject({ refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' })
  })

  it('🔴 reintento: antes de pedir otra consulta las devoluciones del cobro (la llave de Stripe dura 24 h)', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: 3, refundRequestedAt: new Date(AHORA.getTime() - 3 * 86_400_000) }) as never,
    )
    provider.listRefunds.mockResolvedValue([
      { refundId: 're_ajena', status: 'SUCCEEDED', amountCents: 500, failureReason: null, metadata: {} },
      { refundId: 're_nuestra', status: 'SUCCEEDED', amountCents: 10000, failureReason: null, metadata: { reservationId: 'res-1' } },
    ])

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(provider.listRefunds).toHaveBeenCalledWith(MERCHANT, 'pi_1')
    expect(provider.refund).not.toHaveBeenCalled()
    expect(resultado().data).toMatchObject({ refundStatus: 'SUCCEEDED', refundProcessorRef: 're_nuestra', depositStatus: 'REFUNDED' })
  })

  it('reintento sin devolución nuestra en Stripe → la pide con una llave de ESTE intento', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: 1, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(1)) }) as never,
    )
    provider.listRefunds.mockResolvedValue([
      { refundId: 're_f', status: 'FAILED', amountCents: 10000, failureReason: 'x', metadata: { reservationId: 'res-1' } },
    ])

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(provider.refund).toHaveBeenCalledWith(
      MERCHANT,
      expect.objectContaining({ idempotencyKey: 'reservation-deposit-refund:res-1:v1:intento-2' }),
    )
  })

  it('🔴 «charge_already_refunded» → queda reembolsado', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeInvalidRequestError', 400, 'charge_already_refunded'))

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().data).toMatchObject({ refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED', refundFailedReason: null })
  })

  it.each([
    ['Stripe rechaza la solicitud (400)', stripeError('StripeInvalidRequestError', 400, 'resource_missing')],
    ['Stripe no encuentra el cobro (404)', stripeError('StripeInvalidRequestError', 404)],
    ['el comercio ya no da permiso (403)', stripeError('StripePermissionError', 403)],
    ['la cuenta de Stripe no está configurada', new BadRequestError('La cuenta Stripe Connect no está configurada para este negocio')],
  ])('🔴 error permanente (%s) → FAILED con su motivo, sin reintento', async (_caso, error) => {
    provider.refund.mockRejectedValue(error)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().data).toMatchObject({ refundStatus: 'FAILED', refundFailedReason: expect.any(String) })
    expect(resultado().data).not.toHaveProperty('depositStatus')
  })

  // hz:0e9fdf20:D5: con un reclamo al banco Stripe no deja devolver, pero si el negocio lo gana sí. No es un «no» definitivo.
  describe('el cliente reclamó el pago a su banco', () => {
    const RECLAMADO = stripeError('StripeInvalidRequestError', 400, 'charge_disputed')
    /** Un intento más de una devolución que Stripe ya había aceptado y que, al releerla, falló. */
    const releidaQueFallo = (failureReason: string) => {
      prismaMock.reservation.findFirst.mockResolvedValue(
        pedida({
          refundRetryCount: 3,
          refundProcessorRef: 're_p',
          refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(3)),
        }) as never,
      )
      const fallida = { refundId: 're_p', status: 'FAILED', amountCents: 30000, failureReason }
      provider.getRefund.mockResolvedValue(fallida)
      provider.listRefunds.mockResolvedValue([{ ...fallida, metadata: { reservationId: 'res-1' } }])
    }

    it('🔴 Stripe la rechaza porque el cliente reclamó el pago: sigue PENDING, sin «devuélvelo por otra vía»', async () => {
      provider.refund.mockRejectedValue(RECLAMADO)

      await devolverDepositoPedido('res-1', VENUE, AHORA)

      // «Devuélvelo por otra vía» sólo lo dice una FAILED (la ficha y el caso de `depositosRechazados.ts`).
      expect(resultado().data).toEqual({ refundStatus: 'PENDING', refundFailedReason: expect.any(String) })
      expect(prismaMock.moneyAnomaly.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 la que se relee falló por charge_for_pending_refund_disputed: se pide otra con la llave de este intento', async () => {
      releidaQueFallo('charge_for_pending_refund_disputed')

      await devolverDepositoPedido('res-1', VENUE, AHORA)

      expect(provider.getRefund).toHaveBeenCalledWith(MERCHANT, 're_p')
      expect(provider.refund).toHaveBeenCalledTimes(1)
      expect(provider.refund).toHaveBeenCalledWith(
        MERCHANT,
        expect.objectContaining({ paymentIntentId: 'pi_1', idempotencyKey: 'reservation-deposit-refund:res-1:v1:intento-4' }),
      )
      expect(resultado().data).toMatchObject({ refundStatus: 'SUCCEEDED', refundProcessorRef: 're_1', depositStatus: 'REFUNDED' })
    })

    it('🔴 …y si Stripe la vuelve a rechazar por el reclamo, sigue PENDING', async () => {
      releidaQueFallo('charge_for_pending_refund_disputed')
      provider.refund.mockRejectedValue(RECLAMADO)

      await devolverDepositoPedido('res-1', VENUE, AHORA)

      expect(provider.refund).toHaveBeenCalledTimes(1)
      expect(resultado().data).toEqual({ refundStatus: 'PENDING', refundFailedReason: expect.any(String) })
    })

    it('la que se relee falló por otra causa sigue siendo un «no» definitivo', async () => {
      releidaQueFallo('expired_or_canceled_card')

      await devolverDepositoPedido('res-1', VENUE, AHORA)

      expect(provider.refund).not.toHaveBeenCalled()
      expect(resultado().data).toEqual({
        refundStatus: 'FAILED',
        refundProcessorRef: 're_p',
        refundFailedReason: 'expired_or_canceled_card',
      })
    })
  })

  it('🔴 sin cuenta de Stripe para devolver → FAILED (lo ve el dueño), sin llamar', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(provider.refund).not.toHaveBeenCalled()
    expect(resultado().data).toMatchObject({ refundStatus: 'FAILED' })
  })

  // Codex r9 #1: un error pasajero NUNCA deja «No se pudo devolver»: la respuesta perdida pudo traer la devolución ya hecha.
  it('🔴 error pasajero → sigue «en proceso» con el motivo, por muchos intentos que lleve; nunca FAILED', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeConnectionError', 0))
    await devolverDepositoPedido('res-1', VENUE, AHORA)
    expect(resultado().data).toMatchObject({ refundStatus: 'PENDING', refundFailedReason: expect.any(String) })

    for (const n of [INTENTOS_ANTES_DE_AVISAR - 1, 40]) {
      prismaMock.reservation.updateMany.mockClear()
      prismaMock.reservation.findFirst.mockResolvedValue(
        pedida({ refundRetryCount: n, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n)) }) as never,
      )
      await devolverDepositoPedido('res-1', VENUE, AHORA)
      expect(resultado().where).toMatchObject({ refundRetryCount: n + 1 })
      expect(resultado().data).toMatchObject({ refundStatus: 'PENDING' })
    }
  })

  it('🔴 la respuesta perdida traía la devolución: el siguiente intento la encuentra en Stripe y queda «reembolsado»', async () => {
    const n = INTENTOS_ANTES_DE_AVISAR
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: n, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n)) }) as never,
    )
    provider.listRefunds.mockResolvedValue([
      { refundId: 're_8', status: 'SUCCEEDED', amountCents: 10000, failureReason: null, metadata: { reservationId: 'res-1' } },
    ])

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(provider.refund).not.toHaveBeenCalled()
    expect(resultado().data).toMatchObject({ refundStatus: 'SUCCEEDED', refundProcessorRef: 're_8', depositStatus: 'REFUNDED' })
  })

  it('🔴 mucho tiempo «en proceso» → avisa UNA vez (marca durable) a la dueña de la organización y a los gerentes, y se sigue intentando', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeAPIError', 500))
    const n = INTENTOS_ANTES_DE_AVISAR - 1
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: n, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n)) }) as never,
    )

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().data).toMatchObject({ refundStatus: 'PENDING' })
    expect(duenosYGerentes).toHaveBeenCalledWith(VENUE)
    // Codex r10 #5: la marca de «ya se avisó» es una alerta de dinero por reserva, no «alguna notificación».
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: CATEGORIA_DEVOLUCION_TARDA,
          reservationId: 'res-1',
          stripeEventId: 'deposito-devolucion-tarda:res-1',
        }),
      ],
      skipDuplicates: true,
    })
    // Al buzón de cada persona, aunque esté en sus horas de silencio (no pasa por sus preferencias).
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        recipientId: 'dueña-org',
        venueId: VENUE,
        entityType: 'ReservationDepositRefund',
        entityId: 'res-1',
      }),
    })
    expect(sendNotification).not.toHaveBeenCalled()

    // Ya avisado (la marca existe): el siguiente intento no repite el aviso, aunque alguien haya borrado su notificación.
    prismaMock.notification.create.mockClear()
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 0 } as never)
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: n + 1, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n + 1)) }) as never,
    )
    await devolverDepositoPedido('res-1', VENUE, AHORA)
    expect(prismaMock.notification.create).not.toHaveBeenCalled()
  })

  const enElOctavo = () => {
    provider.refund.mockRejectedValue(stripeError('StripeAPIError', 500))
    const n = INTENTOS_ANTES_DE_AVISAR - 1
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: n, refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n)) }) as never,
    )
  }

  // Codex r11 #9: con el panel abierto, el aviso en vivo trae el mismo «Ver reserva» que el buzón.
  it('🔴 el aviso en vivo lleva «Ver reserva» (su enlace y su etiqueta)', async () => {
    broadcastNewNotification.mockClear()
    enElOctavo()

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(broadcastNewNotification).toHaveBeenCalledTimes(2)
    expect(broadcastNewNotification).toHaveBeenCalledWith(
      expect.objectContaining({ recipientId: 'dueña-org', actionUrl: 'reservations/res-1', actionLabel: 'Ver reserva' }),
    )
  })

  // hz:cf0cb7d8:D5 (Codex r1 #2 y r2 #2 de la bandeja): entre el intento que siguió «en proceso» y el aviso, otra escritura pudo
  // confirmar la devolución. El aviso relee la reserva con candado (`FOR UPDATE`, la misma fila que toma el «reembolsado») y, si ya no
  // está «en proceso», no abre el caso ni avisa: sería un caso abierto por un dinero ya devuelto.
  it('🔴 si la devolución ya no está «en proceso» al avisar, no nace el «tarda» ni se avisa', async () => {
    enElOctavo()
    prismaMock.$queryRaw.mockResolvedValue([] as never)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as unknown as string[]).join('?')
    expect(sql).toMatch(/"refundStatus" = 'PENDING'[\s\S]*FOR UPDATE/)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    expect(prismaMock.notification.create).not.toHaveBeenCalled()
  })

  // Codex r11 #7: sin nadie a quién avisar no hay «ya se avisó»; el siguiente intento lo vuelve a probar (con quien ya exista).
  it('🔴 sin destinatarios no se marca como avisada', async () => {
    duenosYGerentes.mockResolvedValue([])
    enElOctavo()

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    expect(prismaMock.notification.create).not.toHaveBeenCalled()
  })

  // hz:38974bf4:D2 (Codex r3 #1): un rechazo definitivo NO cierra el «tarda»: el dinero sigue sin devolverse. El caso se queda en
  // «Abiertos» con lo que pasó hasta que una persona lo cierra «Devuelto» (o una devolución confirmada después lo cierra sola).
  it('🔴 rechazo definitivo → el caso de «tarda» sigue ABIERTO con su desenlace; nada se cierra', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeInvalidRequestError', 400, 'resource_missing'))

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().data).toMatchObject({ refundStatus: 'FAILED' })
    expect(prismaMock.moneyAnomaly.updateMany).toHaveBeenCalledTimes(1)
    const { where, data } = prismaMock.moneyAnomaly.updateMany.mock.calls[0][0] as { where: unknown; data: Record<string, unknown> }
    expect(where).toEqual({ reservationId: 'res-1', category: CATEGORIA_DEVOLUCION_TARDA, resolvedAt: null })
    expect(data).toEqual({ observedState: { refundStatus: 'FAILED', motivo: expect.any(String) } })
    expect(data).not.toHaveProperty('resolvedAt')
  })

  it('hz:38974bf4:D2: devuelto solo al registrar el cobro cierra la alerta como DEVUELTO', async () => {
    const db = {
      reservation: { findFirst: jest.fn().mockResolvedValue({ depositStatus: 'REFUNDED' }) },
      moneyAnomaly: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    await resolverAlertaSiYaSeDevolvio(db as never, { reservationId: 'res-1', venueId: VENUE, checkoutSessionId: 'cs_1' })
    expect(db.moneyAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ resolution: 'Devuelto solo al registrar el cobro', resolutionKind: 'DEVUELTO' }),
      }),
    )
  })

  it('🔴 al quedar «Reembolsado» también se resuelve la alerta de «tarda»', async () => {
    await devolverDepositoPedido('res-1', VENUE, AHORA)
    expect(prismaMock.moneyAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          reservationId: 'res-1',
          resolvedAt: null,
          category: { in: expect.arrayContaining([CATEGORIA_DEVOLUCION_TARDA]) },
        }),
      }),
    )
  })

  it('antes de tiempo no avisa', async () => {
    provider.refund.mockRejectedValue(stripeError('StripeConnectionError', 0))
    await devolverDepositoPedido('res-1', VENUE, AHORA)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    expect(prismaMock.notification.create).not.toHaveBeenCalled()
  })

  it('una pendiente de Stripe nunca se da por fallida por el número de consultas', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({ refundRetryCount: 40, refundProcessorRef: 're_p', refundRequestedAt: new Date(AHORA.getTime() - 7 * 3_600_000) }) as never,
    )
    provider.getRefund.mockResolvedValue({ refundId: 're_p', status: 'PENDING', amountCents: 10000, failureReason: null })

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().data).toMatchObject({ refundStatus: 'PENDING' })
  })

  // Codex r8 A#2: una devolución que Stripe ya aceptó (tiene su id) nunca pasa a «No se pudo devolver» por contar consultas.
  it('🔴 una consulta sin respuesta de una devolución que Stripe ya aceptó, aun en el último intento, sigue «en proceso»', async () => {
    const n = INTENTOS_ANTES_DE_AVISAR - 1
    prismaMock.reservation.findFirst.mockResolvedValue(
      pedida({
        refundRetryCount: n,
        refundProcessorRef: 're_p',
        refundRequestedAt: new Date(AHORA.getTime() - esperaTrasIntentos(n)),
      }) as never,
    )
    provider.getRefund.mockRejectedValue(stripeError('StripeConnectionError', 0))

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(resultado().where).toMatchObject({ refundRetryCount: INTENTOS_ANTES_DE_AVISAR })
    expect(resultado().data).toMatchObject({ refundStatus: 'PENDING' })
  })

  // Codex r8 A#6: el dinero devuelto y el cierre de su alerta van juntos; si uno falla, ninguno queda.
  it('🔴 «reembolsado» y el cierre de la alerta de dinero se escriben en la MISMA transacción', async () => {
    const tx = {
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      moneyAnomaly: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    prismaMock.$transaction.mockImplementationOnce(((cb: (t: typeof tx) => unknown) => cb(tx)) as never)

    await devolverDepositoPedido('res-1', VENUE, AHORA)

    expect(tx.reservation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' }) }),
    )
    expect(tx.moneyAnomaly.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ reservationId: 'res-1', resolvedAt: null }) }),
    )
    expect(prismaMock.moneyAnomaly.updateMany).not.toHaveBeenCalled()
  })

  it('la espera crece y tiene tope', () => {
    expect(esperaTrasIntentos(1)).toBe(10 * 60_000)
    expect(esperaTrasIntentos(2)).toBe(20 * 60_000)
    expect(esperaTrasIntentos(30)).toBe(6 * 3_600_000)
  })
})

describe('reintentarDevolucionesPedidas', () => {
  it('🔴 toma las que ya les toca, con tope, y una que truena no frena a las demás', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { id: 'res-a', venueId: VENUE },
      { id: 'res-b', venueId: VENUE },
    ] as never)
    prismaMock.reservation.findFirst.mockRejectedValueOnce(new Error('base caída')).mockResolvedValueOnce(pedida({ id: 'res-b' }) as never)

    const tomadas = await reintentarDevolucionesPedidas(AHORA, 50)

    expect(tomadas).toBe(2)
    expect(provider.refund).toHaveBeenCalledTimes(1)
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as unknown as string[]).join('?')
    expect(sql).toContain('"refundStatus" = \'PENDING\'')
    expect(sql).toContain('LIMIT')
    // Codex r8 A#1: el exponente va acotado ANTES de multiplicar (con 35 intentos, 10 min × 2^34 se sale del rango de Postgres y la
    // consulta de TODOS los negocios truena). La prueba con la base real está en deposito-no-revive.integration.test.ts.
    expect(sql).toMatch(/power\(2, LEAST\(GREATEST\("refundRetryCount" - 1, 0\), 6\)\)/)
  })

  // Codex r8 A#5: cada fila se aparta con SU hora; con la del inicio del lote, un lote lento dejaba apartados ya «vencidos» y el
  // siguiente barrido pedía otra devolución con otra llave mientras la primera seguía en Stripe.
  it('🔴 cada fila se aparta con la hora en que de verdad empieza su intento, no con la del inicio del lote', async () => {
    let reloj = AHORA.getTime()
    const ahoraSpy = jest.spyOn(Date, 'now').mockImplementation(() => reloj)
    try {
      prismaMock.$queryRaw.mockResolvedValue([
        { id: 'res-a', venueId: VENUE },
        { id: 'res-b', venueId: VENUE },
      ] as never)
      prismaMock.reservation.findFirst
        .mockResolvedValueOnce(pedida({ id: 'res-a' }) as never)
        .mockResolvedValueOnce(pedida({ id: 'res-b' }) as never)
      provider.refund.mockImplementationOnce(async () => {
        reloj += 30 * 60_000 // Stripe tardó media hora con la primera
        return { refundId: 're_a', amount: 10000, status: 'SUCCEEDED' }
      })

      await reintentarDevolucionesPedidas(AHORA, 50)

      type Apartado = { where: { id: string }; data: { refundRequestedAt?: Date } }
      const apartados = (prismaMock.reservation.updateMany.mock.calls as unknown as Array<[Apartado]>)
        .map(([c]) => c)
        .filter(c => c.data.refundRequestedAt)
      expect(apartados.map(c => [c.where.id, c.data.refundRequestedAt!.getTime()])).toEqual([
        ['res-a', AHORA.getTime()],
        ['res-b', AHORA.getTime() + 30 * 60_000],
      ])
    } finally {
      ahoraSpy.mockRestore()
    }
  })
})
