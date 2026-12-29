/**
 * hz:0e9fdf20:D1 · RECEPCIÓN pide un anticipo en una cita ya agendada. Regla R1: sólo se pide lo que se le va a poder descontar.
 * Aquí, cada rechazo con su código y los importes de la orilla; la base real va en `anticipo-del-personal-pedir.integration.test.ts`.
 */
const mockTotal = jest.fn()
const mockCobraEnLinea = jest.fn()
const mockCuenta = jest.fn()
const mockCreditos = jest.fn()
// Encendido: así se ve que la ficha dice lo que diga el interruptor, y no un valor fijo.
jest.mock('@/services/reservation/seOfrecePedirAnticipo', () => ({ SE_OFRECE_PEDIR_ANTICIPO: true }))
jest.mock('@/services/reservation/cuentaDeLaLlegada', () => ({
  totalDeLaLlegada: (...a: unknown[]) => mockTotal(...a),
  topeDelAnticipo: (...a: unknown[]) => mockTotal(...a),
}))
jest.mock('@/services/reservation/loYaPagadoDeLaReserva', () => ({ creditosDeLaReserva: (...a: unknown[]) => mockCreditos(...a) }))
jest.mock('@/services/payments/ecommerceCapability', () => ({ canVenueChargeOnline: (...a: unknown[]) => mockCobraEnLinea(...a) }))
jest.mock('@/services/reservation/createOrderFromReservation', () => ({
  rechazoPorLaCuentaDeLaCita: (...a: unknown[]) => mockCuenta(...a),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  reservaCambiada: async () => new (jest.requireActual('@/errors/AppError').ConflictError)('La reserva cambió', 'RESERVATION_CHANGED'),
}))

import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { anticipoEnLaFicha, depositPayable, pedirAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { prismaMock } from '../../../__helpers__/setup'

const HORA = 3_600_000
const pesos = (n: number | string) => new Prisma.Decimal(n)
const cita = (extra: Record<string, unknown> = {}) => ({
  id: 'r1',
  venueId: 'v1',
  confirmationCode: 'RES-UNO',
  cancelSecret: 'secreto 1',
  status: 'CONFIRMED',
  startsAt: new Date(),
  endsAt: new Date(Date.now() + HORA),
  changedToReservationId: null,
  depositAmount: null,
  depositStatus: null,
  depositRequestedAt: null,
  refundStatus: null,
  aggregatorBooking: null,
  ...extra,
})
const pedir = (amount: number | string = 300) =>
  pedirAnticipo({ venueId: 'v1', reservationId: 'r1', amount: pesos(amount), staffId: 'staff-1' })

describe('pedirAnticipo', () => {
  const guardado = () => prismaMock.reservation.update.mock.calls.map((c: any[]) => c[0])

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'r1' }])
    prismaMock.reservation.findFirst.mockResolvedValue(cita())
    prismaMock.reservation.update.mockResolvedValue({ ...cita(), venue: { slug: 'mi-estudio' } })
    mockCreditos.mockResolvedValue(new Map())
    mockTotal.mockResolvedValue(pesos(350))
    mockCobraEnLinea.mockResolvedValue(true)
    mockCuenta.mockResolvedValue(null)
  })

  it('guarda el anticipo pendiente con su fecha; no toca el estado de la cita ni le pone vencimiento, y deja rastro', async () => {
    await pedir(300)

    expect(guardado()).toEqual([
      expect.objectContaining({
        where: { id: 'r1' },
        data: { depositAmount: pesos(300), depositStatus: 'PENDING', depositRequestedAt: expect.any(Date) },
      }),
    ])
    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'v1',
      action: 'RESERVATION_DEPOSIT_REQUESTED',
      entity: 'Reservation',
      entityId: 'r1',
      data: { confirmationCode: 'RES-UNO', amount: '300.00' },
    })
  })

  it('regresa la cita guardada con la liga de la clienta, sin los datos del negocio', async () => {
    const r = await pedir(300)
    expect(r).toMatchObject({ id: 'r1', depositPayUrl: expect.stringMatching(/\/mi-estudio\?manage=secreto%201$/) })
    expect(r).not.toHaveProperty('venue')
  })

  it('una cita «Pendiente» también se puede', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(cita({ status: 'PENDING' }))
    await pedir()
    expect(guardado()).toHaveLength(1)
  })

  it.each<[string, () => void, string, string]>([
    [
      'ya se devolvió un anticipo (gana a «ya se pidió»)',
      () =>
        prismaMock.reservation.findFirst.mockResolvedValue(
          cita({ refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED', depositAmount: pesos(300) }),
        ),
      'DEPOSIT_ALREADY_REFUNDED',
      'Ya se devolvió un anticipo de esta cita. Para pedir otro, agenda una nueva.',
    ],
    [
      'su banco se lo regresó (gana a «ya se pidió»)',
      () =>
        prismaMock.reservation.findFirst.mockResolvedValue(
          cita({ depositStatus: 'REFUNDED', depositAmount: pesos(300), depositRequestedAt: new Date() }),
        ),
      'DEPOSIT_ALREADY_REFUNDED',
      'El banco le regresó al cliente el anticipo de esta cita: cóbrale completo cuando llegue.',
    ],
    [
      'ya se pidió',
      () =>
        prismaMock.reservation.findFirst.mockResolvedValue(
          cita({ depositStatus: 'PENDING', depositAmount: pesos('1250.5'), depositRequestedAt: new Date() }),
        ),
      'DEPOSIT_ALREADY_REQUESTED',
      'Ya se pidió un anticipo de $1,250.50 para esta cita.',
    ],
    [
      'trae el depósito que se definió al reservar en línea',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ depositStatus: 'PENDING', depositAmount: pesos(300) })),
      'DEPOSIT_ALREADY_REQUESTED',
      'Esta cita ya trae el cobro que se definió al reservar.',
    ],
    [
      'trae un importe sin estado («paga en el local»)',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ depositAmount: pesos(300) })),
      'DEPOSIT_ALREADY_REQUESTED',
      'Esta cita ya trae el cobro que se definió al reservar.',
    ],
    [
      'ya tiene su cuenta',
      () => mockCuenta.mockResolvedValue(new ConflictError('Esta cita ya tiene su cuenta RES-9: cóbrala ahí.', 'RESERVATION_ORDER_EXISTS')),
      'RESERVATION_ORDER_EXISTS',
      'Esta cita ya tiene su cuenta RES-9: cóbrala ahí.',
    ],
    [
      'el negocio no cobra en línea',
      () => mockCobraEnLinea.mockResolvedValue(false),
      'DEPOSIT_ONLINE_CHARGES_REQUIRED',
      'Para pedir anticipos conecta tus cobros en línea.',
    ],
    [
      'la llegada no abriría cuenta',
      () => mockTotal.mockResolvedValue(null),
      'DEPOSIT_NOT_DEDUCTIBLE',
      'Agrega un servicio con precio a la cita para poder descontarle el anticipo.',
    ],
    [
      'la cuenta sería de $0',
      () => mockTotal.mockResolvedValue(pesos(0)),
      'DEPOSIT_NOT_DEDUCTIBLE',
      'Agrega un servicio con precio a la cita para poder descontarle el anticipo.',
    ],
    [
      'viene de un pase',
      () => {
        prismaMock.reservation.findFirst.mockResolvedValue(cita({ aggregatorBooking: { id: 'pase-1' } }))
        mockTotal.mockResolvedValue(null)
      },
      'DEPOSIT_NOT_DEDUCTIBLE',
      'Esta reserva viene de un pase, como TotalPass o Wellhub: no se le puede pedir anticipo.',
    ],
    [
      'ya se pagó completa con paquete',
      () => {
        mockTotal.mockResolvedValue(pesos(0))
        mockCreditos.mockResolvedValue(new Map([['corte', 1]]))
      },
      'DEPOSIT_NOT_DEDUCTIBLE',
      'Esta cita ya está pagada con su paquete.',
    ],
    [
      'la cuenta no llega al mínimo que se cobra en línea',
      () => mockTotal.mockResolvedValue(pesos(8)),
      'DEPOSIT_NOT_DEDUCTIBLE',
      'Esta cita cobra $8 y el anticipo más chico es de $10.',
    ],
    [
      'la cita ya está cancelada',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ status: 'CANCELLED' })),
      'RESERVATION_INVALID_TRANSITION',
      'No se puede pedir un anticipo: la cita ya está cancelada.',
    ],
    [
      'la clienta ya llegó',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ status: 'CHECKED_IN' })),
      'RESERVATION_INVALID_TRANSITION',
      'No se puede pedir un anticipo: la cita ya está marcada como «Llegó».',
    ],
    [
      'la hora de la cita ya pasó',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ endsAt: new Date(Date.now() - 1000) })),
      'RESERVATION_INVALID_TRANSITION',
      'No se puede pedir un anticipo: la cita ya terminó.',
    ],
    [
      'la reserva se cambió por otra',
      () => prismaMock.reservation.findFirst.mockResolvedValue(cita({ status: 'CANCELLED', changedToReservationId: 'r2' })),
      'RESERVATION_CHANGED',
      'La reserva cambió',
    ],
  ])('no se puede: %s', async (_caso, preparar, code, message) => {
    preparar()

    await expect(pedir()).rejects.toMatchObject({ code, message })
    expect(guardado()).toEqual([])
    expect(logAction).not.toHaveBeenCalled()
  })

  it('una reserva que no es de este negocio: 404', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(null)
    await expect(pedir()).rejects.toMatchObject({ statusCode: 404 })
  })

  it.each([
    ['9.99', 'CARD_AMOUNT_OUT_OF_RANGE'],
    ['10', null],
    ['350', null],
    ['350.01', 'DEPOSIT_ABOVE_TOTAL'],
    ['100.005', 'CARD_AMOUNT_OUT_OF_RANGE'],
    ['-20', 'CARD_AMOUNT_OUT_OF_RANGE'],
  ])('importe de $%s con una cita de $350 → %s', async (importe, code) => {
    if (code) {
      await expect(pedir(importe)).rejects.toMatchObject({ code, statusCode: 400 })
      expect(guardado()).toEqual([])
    } else {
      await pedir(importe)
      expect(guardado()[0].data.depositAmount.toFixed(2)).toBe(pesos(importe).toFixed(2))
    }
  })

  it('una cita de más de $50,000: el tope es el del cobro en línea', async () => {
    mockTotal.mockResolvedValue(pesos(80_000))
    await expect(pedir('50000.01')).rejects.toMatchObject({ code: 'CARD_AMOUNT_OUT_OF_RANGE' })
    await pedir(50_000)
    expect(guardado()).toHaveLength(1)
  })
})

describe('anticipoEnLaFicha', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.venue.findUnique.mockResolvedValue({ slug: 'mi-estudio' })
    prismaMock.reservation.findFirst.mockResolvedValue(cita())
    mockCreditos.mockResolvedValue(new Map())
    mockTotal.mockResolvedValue(pesos('350.5'))
    mockCobraEnLinea.mockResolvedValue(true)
    mockCuenta.mockResolvedValue(null)
  })

  it('se puede pedir: desde cuánto y hasta cuánto, sin motivo ni liga', async () => {
    const { depositPayUrl, depositRequestable } = await anticipoEnLaFicha(cita() as any)
    expect(depositPayUrl).toBeNull()
    expect(depositRequestable).toEqual({ offered: true, ok: true, motivo: null, code: null, min: pesos(10), max: pesos('350.5') })
  })

  it('el máximo nunca pasa del tope del cobro en línea', async () => {
    mockTotal.mockResolvedValue(pesos(80_000))
    expect((await anticipoEnLaFicha(cita() as any)).depositRequestable.max).toEqual(pesos(50_000))
  })

  it('no se puede: el motivo es el mismo texto con que se rechaza', async () => {
    mockCobraEnLinea.mockResolvedValue(false)
    expect((await anticipoEnLaFicha(cita() as any)).depositRequestable).toEqual({
      offered: true,
      ok: false,
      motivo: 'Para pedir anticipos conecta tus cobros en línea.',
      code: 'DEPOSIT_ONLINE_CHARGES_REQUIRED',
      min: null,
      max: null,
    })
  })

  it('si la cita ya no lo admite por otra razón, no pregunta por el cobro en línea', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(cita({ status: 'CANCELLED' }))
    expect((await anticipoEnLaFicha(cita({ status: 'CANCELLED' }) as any)).depositRequestable.ok).toBe(false)
    expect(mockCobraEnLinea).not.toHaveBeenCalled()
  })

  it('pedido y sin pagar: trae la liga de la clienta y el motivo', async () => {
    const pedida = cita({ depositStatus: 'PENDING', depositAmount: pesos(300), depositRequestedAt: new Date() })
    prismaMock.reservation.findFirst.mockResolvedValue(pedida)

    const r = await anticipoEnLaFicha(pedida as any)
    expect(r.depositPayUrl).toMatch(/\/mi-estudio\?manage=secreto%201$/)
    expect(r.depositRequestable).toEqual({
      offered: true,
      ok: false,
      motivo: 'Ya se pidió un anticipo de $300 para esta cita.',
      code: 'DEPOSIT_ALREADY_REQUESTED',
      min: null,
      max: null,
    })
  })

  it('pedido, pero ya no se puede pagar en línea: no trae liga', async () => {
    const pedida = cita({ depositStatus: 'PENDING', depositAmount: pesos(300), depositRequestedAt: new Date() })
    prismaMock.reservation.findFirst.mockResolvedValue(pedida)
    mockCuenta.mockResolvedValue(new ConflictError('Esta cita ya tiene su cuenta', 'RESERVATION_ORDER_EXISTS'))
    expect((await anticipoEnLaFicha(pedida as any)).depositPayUrl).toBeNull()
  })

  it.each([
    ['uno que pagó al reservar en línea', { depositStatus: 'PENDING', depositAmount: pesos(300) }],
    ['uno pedido y ya pagado', { depositStatus: 'PAID', depositAmount: pesos(300), depositRequestedAt: new Date() }],
  ])('%s no trae liga', async (_caso, extra) => {
    prismaMock.reservation.findFirst.mockResolvedValue(cita(extra))
    expect((await anticipoEnLaFicha(cita(extra) as any)).depositPayUrl).toBeNull()
  })
})

describe('depositPayable: ¿la clienta lo puede pagar ahora?', () => {
  const pedida = (extra: Record<string, unknown> = {}) =>
    cita({ depositStatus: 'PENDING', depositAmount: pesos(300), depositRequestedAt: new Date(), ...extra })
  const conCuenta = () => mockCuenta.mockResolvedValue(new ConflictError('Esta cita ya tiene su cuenta', 'RESERVATION_ORDER_EXISTS'))
  const sinCobro = () => mockCobraEnLinea.mockResolvedValue(false)
  beforeEach(() => {
    jest.clearAllMocks()
    mockTotal.mockResolvedValue(pesos(350))
    mockCobraEnLinea.mockResolvedValue(true)
    mockCuenta.mockResolvedValue(null)
  })

  it.each(['PENDING', 'CONFIRMED'])('sí, con la cita %s y el importe exacto de su cuenta', async status => {
    expect(await depositPayable(pedida({ status, depositAmount: pesos(350) }) as any)).toEqual({ ok: true, motivo: null })
  })

  const yaTermino = { endsAt: new Date(Date.now() - 1000) }
  // Cada caso trae también los motivos que siguen: gana el primero en el orden de R11 (la cita, el depósito, la cuenta, el cobro en línea).
  it.each<[string, string, Record<string, unknown>]>([
    ['CANCELLED', 'cancelada', { status: 'CANCELLED', ...yaTermino, depositRequestedAt: null }],
    ['NO_SHOW', 'no asistió', { status: 'NO_SHOW', ...yaTermino, depositStatus: 'PAID' }],
    ['ARRIVED', 'ya llegó', { status: 'CHECKED_IN', ...yaTermino, depositStatus: 'PAID' }],
    ['ARRIVED', 'ya se atendió', { status: 'COMPLETED', ...yaTermino }],
    ['ENDED', 'terminó', { ...yaTermino, depositStatus: 'PAID' }],
    ['NOT_REQUESTED', 'nadie lo pidió', { depositStatus: null, depositAmount: null, depositRequestedAt: null }],
    ['NOT_REQUESTED', 'es el depósito que se paga al reservar en línea', { depositRequestedAt: null }],
    ['NOT_REQUESTED', 'ya se devolvió', { depositStatus: 'REFUNDED' }],
    ['NOT_REQUESTED', 'se cerró sin pagar', { depositStatus: 'EXPIRED' }],
    ['ALREADY_PAID', 'pagado', { depositStatus: 'PAID' }],
    ['ALREADY_PAID', 'pagado y retenido', { depositStatus: 'FORFEITED' }],
    ['ALREADY_PAID', 'pagado y en disputa', { depositStatus: 'DISPUTED' }],
  ])('%s: %s, sin preguntar por su cuenta ni por el cobro en línea', async (motivo, _caso, extra) => {
    conCuenta()
    sinCobro()
    expect(await depositPayable(pedida(extra) as any)).toEqual({ ok: false, motivo })
    expect(mockCuenta).not.toHaveBeenCalled()
    expect(mockCobraEnLinea).not.toHaveBeenCalled()
  })

  it.each<[string, string, () => void]>([
    ['HAS_BILL', 'ya tiene su cuenta', () => (conCuenta(), mockTotal.mockResolvedValue(pesos(299)), sinCobro())],
    ['ABOVE_TOTAL', 'el importe ya no cabe en su cuenta', () => (mockTotal.mockResolvedValue(pesos('299.99')), sinCobro())],
    ['ABOVE_TOTAL', 'su llegada ya no abre cuenta', () => (mockTotal.mockResolvedValue(null), sinCobro())],
    ['ONLINE_CHARGES_OFF', 'el negocio no cobra en línea', sinCobro],
  ])('%s: %s', async (motivo, _caso, preparar) => {
    preparar()
    expect(await depositPayable(pedida() as any)).toEqual({ ok: false, motivo })
  })
})
