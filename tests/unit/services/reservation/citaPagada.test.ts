/**
 * hz:ea4f509b:D7 — La cita con anticipo en línea nace al pagar. `crearCitaPagada` convierte una cita por pagar ya cobrada en la
 * `Reservation` real (CONFIRMED/PAID) o, si ya no cabe, en una cancelada que conserva su pago y queda con la devolución pedida.
 * La llaman el aviso de Stripe, el GET de la clienta y el barrido, a la vez si toca: es idempotente por cita por pagar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, ServiceUnavailableError } from '@/errors/AppError'

const createReservation = jest.fn()
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/reservation.dashboard.service'),
  createReservation: (...a: unknown[]) => createReservation(...a),
}))
const avisarCitaConfirmada = jest.fn()
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({
  avisarCitaConfirmada: (...a: unknown[]) => avisarCitaConfirmada(...a),
}))
const devolverCobroDeReservaCancelada = jest.fn()
jest.mock('@/services/payments/cobroDelDeposito', () => ({
  ...jest.requireActual('@/services/payments/cobroDelDeposito'),
  devolverCobroDeReservaCancelada: (...a: unknown[]) => devolverCobroDeReservaCancelada(...a),
}))
const sendReservationCancelledEmail = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationCancelledEmail: (...a: unknown[]) => sendReservationCancelledEmail(...a) },
}))
const logAction = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => logAction(...a) }))
const getPaymentStatus = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({ getProvider: () => ({ getPaymentStatus }) }))

import { crearCitaPagada, leerPagoDeLaCita, MOTIVO_PAGO_SIN_HORARIO, type LecturaDelPago } from '@/services/reservation/citaPagada.service'
import { solicitudAJson, solicitudDeJson, type SolicitudDeCita } from '@/services/reservation/citaPorPagar.tipos'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'

const NEGOCIO = 'negocio-d7'
const CITA_POR_PAGAR = 'cita-por-pagar-d7'
const INICIO = new Date('2026-12-20T17:00:00.000Z')
const FIN = new Date('2026-12-20T18:00:00.000Z')
const FIN_DEL_BLOQUE = new Date('2026-12-20T18:30:00.000Z')

const solicitud: SolicitudDeCita = {
  data: {
    startsAt: INICIO,
    endsAt: FIN,
    duration: 60,
    channel: 'WEB',
    productId: 'servicio-1',
    productIds: ['servicio-1', 'servicio-2'],
    customerId: 'cliente-1',
    guestName: 'Ana',
    guestEmail: 'ana@ejemplo.mx',
    guestPhone: '5512345678',
    specialRequests: 'Ventana',
  },
  contexto: {
    paymentPolicyOverride: {
      deposits: {
        enabled: true,
        mode: 'deposit',
        percentageOfTotal: null,
        fixedAmount: 250,
        requiredForPartySizeGte: null,
        paymentWindowHrs: 60,
      },
    },
    cobroAceptado: { v: 1, total: '650.00', hoy: '250.00', enLaCita: '400.00', precioVariable: false },
  },
}
const bloque = {
  finalEndsAt: FIN.toISOString(),
  blockedEndsAt: FIN_DEL_BLOQUE.toISOString(),
  duration: 60,
  assignedStaffId: 'prof-1',
  extras: [],
}

const fila = (o: Record<string, unknown> = {}) => ({
  id: CITA_POR_PAGAR,
  venueId: NEGOCIO,
  status: 'ESPERANDO_PAGO',
  reservationId: 'cita-d7',
  confirmationCode: 'RES-PAGAD7',
  cancelSecret: 'secreto-d7',
  solicitud: solicitudAJson(solicitud),
  bloqueAceptado: bloque,
  holdId: 'apartado-d7',
  depositAmount: new Prisma.Decimal('250.00'),
  ecommerceMerchantId: 'comercio-d7',
  checkoutSessionId: 'cs_d7',
  createdAt: new Date('2026-12-07T17:50:00.000Z'),
  ...o,
})

const lectura = (o: Partial<LecturaDelPago> = {}): LecturaDelPago => ({
  checkoutSessionId: 'cs_d7',
  pagado: true,
  montoPagado: new Prisma.Decimal('250.00'),
  paymentIntentId: 'pi_d7',
  pagadoEn: new Date('2026-12-07T18:00:00.000Z'),
  ...o,
})

/** El alta de verdad corre el callback en su transacción; aquí, con el doble de Prisma. */
const altaQueCorreElCallback = async (_venueId: string, _data: unknown, contexto: any) => {
  const reserva = { id: contexto.identidad.id, confirmationCode: contexto.identidad.confirmationCode, status: 'CONFIRMED' }
  await contexto.enLaMismaTransaccion?.(prismaMock, reserva, [])
  return reserva
}

/** Lo que quedó escrito en la cancelada con su pago. */
const cancelada = () => (prismaMock.reservation.create.mock.calls[0][0] as any).data

const conflictoPersistente = () => new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo')

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(prismaMock) : Promise.all(fn)))
  prismaMock.$executeRaw.mockResolvedValue(0)
  prismaMock.reservationCheckout.findUnique.mockReset().mockResolvedValue(fila())
  prismaMock.reservationCheckout.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.reservation.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.reservation.create.mockReset().mockImplementation(async ({ data }: any) => ({ ...data }))
  prismaMock.product.findFirst.mockReset().mockResolvedValue({ id: 'servicio-1' })
  prismaMock.staff.findUnique.mockReset().mockResolvedValue({ id: 'prof-1' })
  prismaMock.customer.findFirst.mockReset().mockResolvedValue({ id: 'cliente-1' })
  // ¿La cuenta está desactivada? (una sola lectura de la ficha y la que quedó, hz:95925cb6:D13 r8 #1)
  prismaMock.$queryRaw.mockReset().mockResolvedValue([{ activa: true }])
  prismaMock.table.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.slotHold.deleteMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.moneyAnomaly.upsert.mockReset().mockResolvedValue({})
  prismaMock.venue.findUnique.mockReset().mockResolvedValue({ name: 'Negocio', slug: 'negocio', timezone: 'America/Mexico_City' })
  createReservation.mockReset().mockImplementation(altaQueCorreElCallback)
  avisarCitaConfirmada.mockReset().mockResolvedValue(undefined)
  devolverCobroDeReservaCancelada.mockReset().mockResolvedValue(undefined)
  sendReservationCancelledEmail.mockReset().mockResolvedValue(true)
  getPaymentStatus.mockReset()
})

describe('D7 · la solicitud guardada', () => {
  it('ida y vuelta por JSON: las fechas regresan como Date y lo demás igual', () => {
    const json = solicitudAJson(solicitud)
    expect((json as any).data.startsAt).toBe(INICIO.toISOString())

    const leida = solicitudDeJson(json as Prisma.JsonValue)
    expect(leida.data.startsAt).toEqual(INICIO)
    expect(leida.data.endsAt).toEqual(FIN)
    expect(leida).toEqual(solicitud)
  })
})

describe('D7 · crearCitaPagada: nace viva', () => {
  it('crea la cita CONFIRMED/PAID con la identidad de la fila y marca CREADA', async () => {
    const resultado = await crearCitaPagada(CITA_POR_PAGAR, lectura())

    expect(resultado).toEqual({ desenlace: 'CREADA', reservationId: 'cita-d7' })
    expect(createReservation).toHaveBeenCalledTimes(1)
    const [venueId, data, contexto] = createReservation.mock.calls[0]
    expect(venueId).toBe(NEGOCIO)
    expect(data).toEqual(solicitud.data)
    expect(contexto).toMatchObject({
      writeOrigin: 'PUBLIC',
      identidad: { id: 'cita-d7', confirmationCode: 'RES-PAGAD7', cancelSecret: 'secreto-d7' },
      nacePagada: {
        monto: new Prisma.Decimal('250.00'),
        paymentIntentId: 'pi_d7',
        checkoutSessionId: 'cs_d7',
        ecommerceMerchantId: 'comercio-d7',
        pagadaEn: new Date('2026-12-07T18:00:00.000Z'),
        aceptadaEn: new Date('2026-12-07T17:50:00.000Z'), // hz:2790c379:D2: cuándo aceptó, no cuándo se creó la cita
      },
      bloqueAceptado: bloque,
      apartadoDePago: { checkoutId: CITA_POR_PAGAR },
      appointmentHoldId: 'apartado-d7',
      paymentPolicyOverride: solicitud.contexto.paymentPolicyOverride,
      cobroAceptado: solicitud.contexto.cobroAceptado,
    })
    // El CAS de la cita por pagar corre DENTRO de la transacción del alta (después del candado del apartado).
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: {
        id: CITA_POR_PAGAR,
        venueId: NEGOCIO,
        status: 'ESPERANDO_PAGO',
        OR: [{ checkoutSessionId: 'cs_d7' }, { checkoutSessionId: null }],
      },
      data: { status: 'CREADA', checkoutSessionId: 'cs_d7', paymentIntentId: 'pi_d7', paidAt: new Date('2026-12-07T18:00:00.000Z') },
    })
    expect(avisarCitaConfirmada).toHaveBeenCalledWith('cita-d7')
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: NEGOCIO,
        action: 'RESERVATION_DEPOSIT_PAID_ONLINE',
        entity: 'Reservation',
        entityId: 'cita-d7',
        data: expect.objectContaining({ depositAmount: '250.00', checkoutSessionId: 'cs_d7', paymentIntentId: 'pi_d7' }),
      }),
    )
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('la fila sin sesión instalada adopta la sesión de la lectura', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ checkoutSessionId: null }))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'CREADA', reservationId: 'cita-d7' })
    expect((prismaMock.reservationCheckout.updateMany.mock.calls[0][0] as any).data.checkoutSessionId).toBe('cs_d7')
  })

  it('sin apartado en la fila, el alta va sin appointmentHoldId', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ holdId: null }))

    await crearCitaPagada(CITA_POR_PAGAR, lectura())

    expect(createReservation.mock.calls[0][2]).not.toHaveProperty('appointmentHoldId')
  })

  it('apartado vencido → un intento más sin apartado, y nace viva', async () => {
    createReservation
      .mockRejectedValueOnce(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))
      .mockImplementationOnce(altaQueCorreElCallback)

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'CREADA', reservationId: 'cita-d7' })

    expect(createReservation).toHaveBeenCalledTimes(2)
    expect(createReservation.mock.calls[0][2]).toMatchObject({ appointmentHoldId: 'apartado-d7' })
    expect(createReservation.mock.calls[1][2]).not.toHaveProperty('appointmentHoldId')
    expect(createReservation.mock.calls[1][2]).toMatchObject({ apartadoDePago: { checkoutId: CITA_POR_PAGAR } })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('la ventana del apartado cambió (APPOINTMENT_WINDOW_CHANGED) → también un intento más sin apartado', async () => {
    createReservation
      .mockRejectedValueOnce(new ConflictError('La duración del servicio cambió.', 'APPOINTMENT_WINDOW_CHANGED'))
      .mockImplementationOnce(altaQueCorreElCallback)

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toMatchObject({ desenlace: 'CREADA' })
    expect(createReservation).toHaveBeenCalledTimes(2)
  })

  it('sinConfirmacion no manda correo ni WhatsApp', async () => {
    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura(), { sinConfirmacion: true })).resolves.toEqual({
      desenlace: 'CREADA',
      reservationId: 'cita-d7',
    })
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
  })
})

describe('D7 · crearCitaPagada: idempotente (aviso, GET y barrido a la vez)', () => {
  it('segunda llamada con la misma sesión → YA_RESUELTA sin otra cita ni otro correo', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ status: 'CREADA' }))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'YA_RESUELTA', reservationId: 'cita-d7' })

    // A7: la lectura barata no abre transacción.
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(createReservation).not.toHaveBeenCalled()
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('otro ganó entre la lectura y el CAS → el CAS aborta el alta y sale YA_RESUELTA, sin correo', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(fila()).mockResolvedValueOnce({ status: 'CREADA' })
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'YA_RESUELTA', reservationId: 'cita-d7' })
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('A7: el alta falla (409) porque otro ya la resolvió → YA_RESUELTA, nunca la cancelada', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(fila()).mockResolvedValueOnce({ status: 'CREADA' })
    createReservation.mockRejectedValue(new ConflictError('Este horario ya está reservado para este miembro del equipo'))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'YA_RESUELTA', reservationId: 'cita-d7' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('A7: apartado inválido porque otro ya lo consumió → YA_RESUELTA sin otro intento', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(fila()).mockResolvedValueOnce({ status: 'CREADA' })
    createReservation.mockRejectedValue(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toMatchObject({ desenlace: 'YA_RESUELTA' })
    expect(createReservation).toHaveBeenCalledTimes(1)
  })
})

describe('D7 · crearCitaPagada: errores que no son de negocio se propagan (A2)', () => {
  it('409 de reintentos agotados → lanza, no devuelve', async () => {
    const error = conflictoPersistente()
    createReservation.mockRejectedValue(error)

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).rejects.toBe(error)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(devolverCobroDeReservaCancelada).not.toHaveBeenCalled()
  })

  it('error de la base (no AppError) → lanza', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('Can not reach database server', { code: 'P1001', clientVersion: 'x' })
    createReservation.mockRejectedValue(error)

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).rejects.toBe(error)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('503 → lanza', async () => {
    createReservation.mockRejectedValue(new ServiceUnavailableError())

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).rejects.toBeInstanceOf(ServiceUnavailableError)
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('lectura no pagada → no crea nada', async () => {
    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura({ pagado: false }))).rejects.toThrow()

    expect(createReservation).not.toHaveBeenCalled()
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.reservationCheckout.updateMany).not.toHaveBeenCalled()
  })

  it('lectura de otra sesión → no crea nada', async () => {
    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura({ checkoutSessionId: 'cs_otra' }))).rejects.toThrow()

    expect(createReservation).not.toHaveBeenCalled()
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })
})

describe('D7 · crearCitaPagada: la cuenta de la clienta (F2)', () => {
  it('la dueña desactivó su cuenta mientras pagaba (aprobación apagada) → cancelada con su pago, sin intentar el alta', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ activa: false }])

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({
      desenlace: 'CANCELADA_CON_SU_PAGO',
      reservationId: 'cita-d7',
    })

    const [, ...valores] = prismaMock.$queryRaw.mock.calls[0] as unknown[]
    expect(valores).toEqual(['cliente-1', NEGOCIO])
    expect(createReservation).not.toHaveBeenCalled()
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
    expect(cancelada()).toMatchObject({ status: 'CANCELLED', depositStatus: 'PAID', refundStatus: 'PENDING' })
    expect(devolverCobroDeReservaCancelada).toHaveBeenCalledWith(expect.objectContaining({ reservationId: 'cita-d7' }))
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RESERVATION_PAID_AFTER_SLOT_LOST',
        data: expect.objectContaining({ causa: 'Esta cuenta está desactivada' }),
      }),
    )
    // G5: no es un horario que se perdió; la clienta lee que no se pudo confirmar y que se le devuelve.
    expect(cancelada().cancellationReason).toBe('No pudimos confirmar tu reservación.')
    expect(cancelada().statusLog).toEqual([
      expect.objectContaining({ status: 'CANCELLED', reason: 'No pudimos confirmar tu reservación.' }),
    ])
    expect(sendReservationCancelledEmail).toHaveBeenCalledWith(
      'ana@ejemplo.mx',
      expect.objectContaining({ reason: 'No pudimos confirmar tu reservación. Te devolvemos $250.00 a tu tarjeta.' }),
    )
  })

  it('regresión: cuenta activa → nace viva', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ activa: true }])

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'CREADA', reservationId: 'cita-d7' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('regresión: invitada (sin cuenta) → no se busca ninguna cuenta y nace viva', async () => {
    const sinCuenta = { ...solicitud, data: { ...solicitud.data, customerId: undefined } }
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ solicitud: solicitudAJson(sinCuenta) }))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({ desenlace: 'CREADA', reservationId: 'cita-d7' })
    expect(prismaMock.customer.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('D7 · crearCitaPagada: cancelada con su pago', () => {
  it('pago después de que terminó la cita → CANCELADA_CON_SU_PAGO con refundStatus pedido y alerta', async () => {
    const tarde = lectura({ pagadoEn: new Date(FIN.getTime() + 60_000) })

    await expect(crearCitaPagada(CITA_POR_PAGAR, tarde)).resolves.toEqual({ desenlace: 'CANCELADA_CON_SU_PAGO', reservationId: 'cita-d7' })

    expect(createReservation).not.toHaveBeenCalled()
    expect(cancelada()).toMatchObject({
      id: 'cita-d7',
      cancelSecret: 'secreto-d7',
      confirmationCode: 'RES-PAGAD7',
      venueId: NEGOCIO,
      status: 'CANCELLED',
      cancelledBy: 'SYSTEM',
      cancellationReason: MOTIVO_PAGO_SIN_HORARIO,
      startsAt: INICIO,
      endsAt: FIN,
      blockedEndsAt: FIN_DEL_BLOQUE,
      duration: 60,
      depositAmount: new Prisma.Decimal('250.00'),
      depositStatus: 'PAID',
      depositPaidAt: tarde.pagadoEn,
      depositProcessorRef: 'pi_d7',
      checkoutSessionId: 'cs_d7',
      ecommerceMerchantId: 'comercio-d7',
      refundStatus: 'PENDING',
      refundRetryCount: 0,
      cobroAceptado: solicitud.contexto.cobroAceptado,
      guestName: 'Ana',
      productIds: ['servicio-1', 'servicio-2'],
      productId: 'servicio-1',
      assignedStaffId: 'prof-1',
      customerId: 'cliente-1',
    })
    expect(cancelada().cancelledAt).toBeInstanceOf(Date)
    expect(cancelada().statusLog).toEqual([expect.objectContaining({ status: 'CANCELLED', by: 'SYSTEM' })])
    // CAS de la cita por pagar en la MISMA transacción.
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: CITA_POR_PAGAR, status: 'ESPERANDO_PAGO' }) }),
    )
    expect(prismaMock.moneyAnomaly.upsert).toHaveBeenCalledWith({
      where: { stripeEventId_category: { stripeEventId: 'deposito:cs_d7', category: CATEGORIA_COBRO_EN_CANCELADA } },
      create: {
        category: CATEGORIA_COBRO_EN_CANCELADA,
        reservationId: 'cita-d7',
        stripeEventId: 'deposito:cs_d7',
        expectedState: { status: 'CANCELLED', depositStatus: 'REFUNDED' },
        observedState: { status: 'CANCELLED', depositStatus: 'PAID', cancelledBy: 'SYSTEM' },
      },
      update: {},
    })
    expect(devolverCobroDeReservaCancelada).toHaveBeenCalledWith({ reservationId: 'cita-d7', venueId: NEGOCIO, checkoutSessionId: 'cs_d7' })
    expect(sendReservationCancelledEmail).toHaveBeenCalledWith(
      'ana@ejemplo.mx',
      expect.objectContaining({
        confirmationCode: 'RES-PAGAD7',
        cancelledBy: 'SYSTEM',
        reason: `${MOTIVO_PAGO_SIN_HORARIO}. Te devolvemos $250.00 a tu tarjeta.`,
      }),
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: NEGOCIO, action: 'RESERVATION_PAID_AFTER_SLOT_LOST', entityId: 'cita-d7' }),
    )
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
  })

  it('pago justo a la hora del fin → también cancelada (el fin no cuenta)', async () => {
    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura({ pagadoEn: FIN }))).resolves.toMatchObject({
      desenlace: 'CANCELADA_CON_SU_PAGO',
    })
  })

  it('horario tomado (ConflictError del alta) → CANCELADA_CON_SU_PAGO y apartado borrado', async () => {
    createReservation.mockRejectedValue(new ConflictError('Este horario ya está reservado para este miembro del equipo'))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toEqual({
      desenlace: 'CANCELADA_CON_SU_PAGO',
      reservationId: 'cita-d7',
    })

    expect(createReservation).toHaveBeenCalledTimes(1)
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: 'apartado-d7', venueId: NEGOCIO } })
    expect(cancelada()).toMatchObject({ status: 'CANCELLED', depositStatus: 'PAID', refundStatus: 'PENDING' })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RESERVATION_PAID_AFTER_SLOT_LOST',
        data: expect.objectContaining({ causa: 'Este horario ya está reservado para este miembro del equipo' }),
      }),
    )
  })

  it('apartado inválido y sin lugar en el segundo intento → cancelada', async () => {
    createReservation
      .mockRejectedValueOnce(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))
      .mockRejectedValueOnce(new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.'))

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toMatchObject({ desenlace: 'CANCELADA_CON_SU_PAGO' })
    expect(createReservation).toHaveBeenCalledTimes(2)
  })

  it('importe distinto → CANCELADA_CON_SU_PAGO con el importe cobrado', async () => {
    const otroImporte = lectura({ montoPagado: new Prisma.Decimal('300.00') })

    await expect(crearCitaPagada(CITA_POR_PAGAR, otroImporte)).resolves.toMatchObject({ desenlace: 'CANCELADA_CON_SU_PAGO' })

    expect(createReservation).not.toHaveBeenCalled()
    expect(cancelada().depositAmount).toEqual(new Prisma.Decimal('300.00'))
    expect(sendReservationCancelledEmail).toHaveBeenCalledWith(
      'ana@ejemplo.mx',
      expect.objectContaining({ reason: `${MOTIVO_PAGO_SIN_HORARIO}. Te devolvemos $300.00 a tu tarjeta.` }),
    )
  })

  it('servicio principal borrado → la cancelada se guarda sin productId y con productIds', async () => {
    createReservation.mockRejectedValue(new BadRequestError('Uno o más servicios seleccionados no pertenecen a este negocio'))
    prismaMock.product.findFirst.mockResolvedValue(null)

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura())).resolves.toMatchObject({ desenlace: 'CANCELADA_CON_SU_PAGO' })

    expect(cancelada().productId ?? null).toBeNull()
    expect(cancelada().productIds).toEqual(['servicio-1', 'servicio-2'])
  })

  it('A6: profesionista y cliente borrados → la cancelada se guarda sin esas ligas', async () => {
    createReservation.mockRejectedValue(new BadRequestError('El miembro del equipo no pertenece a este negocio'))
    prismaMock.staff.findUnique.mockResolvedValue(null)
    prismaMock.customer.findFirst.mockResolvedValue(null)

    await crearCitaPagada(CITA_POR_PAGAR, lectura())

    expect(cancelada().assignedStaffId ?? null).toBeNull()
    expect(cancelada().customerId ?? null).toBeNull()
    expect(cancelada().guestName).toBe('Ana')
  })

  it('A6: el código ya lo tiene otra cita → se genera otro y se conservan el id y el cancelSecret', async () => {
    const tarde = lectura({ pagadoEn: new Date(FIN.getTime() + 60_000) })
    prismaMock.reservation.findUnique.mockResolvedValue({ id: 'otra-cita' })

    await crearCitaPagada(CITA_POR_PAGAR, tarde)

    expect(cancelada().confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(cancelada().confirmationCode).not.toBe('RES-PAGAD7')
    expect(cancelada()).toMatchObject({ id: 'cita-d7', cancelSecret: 'secreto-d7' })
  })

  it('sin paymentIntentId no se pide la devolución automática; la alerta queda para una persona', async () => {
    const sinCobro = lectura({ paymentIntentId: null, pagadoEn: new Date(FIN.getTime() + 60_000) })

    await crearCitaPagada(CITA_POR_PAGAR, sinCobro)

    expect(cancelada().refundStatus).toBeUndefined()
    expect(prismaMock.moneyAnomaly.upsert).toHaveBeenCalled()
    expect(sendReservationCancelledEmail).toHaveBeenCalledWith(
      'ana@ejemplo.mx',
      expect.objectContaining({ reason: MOTIVO_PAGO_SIN_HORARIO }),
    )
  })

  it('A7: el INSERT de la cancelada choca (P2002) porque otro ya la creó → YA_RESUELTA, sin devolución ni correo', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(fila()).mockResolvedValueOnce({ status: 'CREADA' })
    prismaMock.reservation.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x', meta: { target: ['id'] } }),
    )

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura({ pagadoEn: new Date(FIN.getTime() + 60_000) }))).resolves.toEqual({
      desenlace: 'YA_RESUELTA',
      reservationId: 'cita-d7',
    })
    expect(devolverCobroDeReservaCancelada).not.toHaveBeenCalled()
    expect(sendReservationCancelledEmail).not.toHaveBeenCalled()
  })

  it('la cancelada pierde el CAS (otro la resolvió) → YA_RESUELTA', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValueOnce(fila()).mockResolvedValueOnce({ status: 'VENCIDA' })
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

    await expect(crearCitaPagada(CITA_POR_PAGAR, lectura({ montoPagado: new Prisma.Decimal('1.00') }))).resolves.toMatchObject({
      desenlace: 'YA_RESUELTA',
    })
    expect(devolverCobroDeReservaCancelada).not.toHaveBeenCalled()
  })
})

describe('D7 · leerPagoDeLaCita', () => {
  beforeEach(() => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila())
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue({ id: 'comercio-d7', provider: { code: 'STRIPE_CONNECT' } })
  })

  it('pagada → la lectura con el importe en pesos, el cobro y la hora del cargo exitoso', async () => {
    const pagadoEn = new Date('2026-12-07T18:00:00.000Z')
    getPaymentStatus.mockResolvedValue({ status: 'PAID', pagado: true, amountPaid: 250, paymentIntentId: 'pi_d7', pagadoEn })

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR)).resolves.toEqual({
      checkoutSessionId: 'cs_d7',
      pagado: true,
      montoPagado: new Prisma.Decimal('250'),
      paymentIntentId: 'pi_d7',
      pagadoEn,
    })
    expect(getPaymentStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'comercio-d7' }), 'cs_d7')
    expect(prismaMock.ecommerceMerchant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'comercio-d7', venueId: NEGOCIO } }),
    )
  })

  it('pagada sin la hora del cargo y la liga vigente → la de ahora', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ expiresAt: new Date(Date.now() + 30 * 60_000) }))
    getPaymentStatus.mockResolvedValue({ status: 'PAID', pagado: true, amountPaid: 250, paymentIntentId: 'pi_d7' })
    const antes = Date.now()

    const leida = await leerPagoDeLaCita(CITA_POR_PAGAR)

    expect(typeof leida).toBe('object')
    expect((leida as LecturaDelPago).pagadoEn.getTime()).toBeGreaterThanOrEqual(antes)
    expect((leida as LecturaDelPago).pagadoEn.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('F7: pagada sin la hora del cargo y la liga ya vencida → el vencimiento de la liga (no se pudo pagar después)', async () => {
    const vencio = new Date(Date.now() - 2 * 60 * 60_000)
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ expiresAt: vencio }))
    getPaymentStatus.mockResolvedValue({ status: 'PAID', pagado: true, amountPaid: 250, paymentIntentId: 'pi_d7' })

    const leida = await leerPagoDeLaCita(CITA_POR_PAGAR)

    expect((leida as LecturaDelPago).pagadoEn).toEqual(vencio)
  })

  it('«completa» pero sin pagar (status PAID, pagado false) → ABIERTA, nunca pagada', async () => {
    getPaymentStatus.mockResolvedValue({ status: 'PAID', pagado: false, amountPaid: 250 })

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR)).resolves.toBe('ABIERTA')
  })

  it('vencida en Stripe → VENCIDA', async () => {
    getPaymentStatus.mockResolvedValue({ status: 'EXPIRED', pagado: false })

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR)).resolves.toBe('VENCIDA')
  })

  it('sin sesión instalada → ABIERTA sin preguntarle a Stripe', async () => {
    prismaMock.reservationCheckout.findUnique.mockResolvedValue(fila({ checkoutSessionId: null }))

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR)).resolves.toBe('ABIERTA')
    expect(getPaymentStatus).not.toHaveBeenCalled()
  })

  it('Stripe falla → SIN_RESPUESTA', async () => {
    getPaymentStatus.mockRejectedValue(new Error('socket hang up'))

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR)).resolves.toBe('SIN_RESPUESTA')
  })

  it('Stripe no contesta dentro del plazo → SIN_RESPUESTA', async () => {
    getPaymentStatus.mockReturnValue(new Promise(() => {}))

    await expect(leerPagoDeLaCita(CITA_POR_PAGAR, 20)).resolves.toBe('SIN_RESPUESTA')
  })
})
