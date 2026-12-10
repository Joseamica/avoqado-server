/**
 * Bandeja de casos de dinero (hz:cf0cb7d8:D5), contra Postgres de verdad:
 *  - la devolución de un depósito que Stripe rechazó para siempre abre UN caso, salvo que ese mismo depósito ya tenga el suyo;
 *  - el aviso «la devolución está tardando» no nace si, justo antes, otra escritura dejó la reserva «Reembolsado» (Codex r2 #5).
 * Stripe va simulado; la base es real.
 */
const provider = { refund: jest.fn(), getRefund: jest.fn(), listRefunds: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const duenosYGerentes = jest.fn()
jest.mock('@/services/tpv/avisoDeCobroTardio', () => ({
  ...jest.requireActual('@/services/tpv/avisoDeCobroTardio'),
  duenosYGerentes: (...a: unknown[]) => duenosYGerentes(...a),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  abrirCasosDeDepositosRechazados,
  CATEGORIA_DEVOLUCION_RECHAZADA,
  llaveDeDevolucionRechazada,
} from '@/services/moneyCases/depositosRechazados'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import {
  CATEGORIA_DEVOLUCION_TARDA,
  INTENTOS_ANTES_DE_AVISAR,
  devolverDepositoPedido,
  esperaTrasIntentos,
} from '@/services/payments/devolucionDelDeposito'
import { crearFixture, exigirBaseDesechable, type Fixture } from '../payments/webhookCheckpoint.fixture'

let f: Fixture
let merchantId: string
const HORA = 3_600_000

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('cdr')
  const stripe = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    update: {},
  })
  merchantId = (
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: f.venueId,
        businessName: 'Pagos en línea de prueba',
        contactEmail: `${f.fixture}@example.test`,
        publicKey: `pk_test_${f.fixture}`,
        secretKeyHash: `hash-${f.fixture}`,
        providerId: stripe.id,
        providerCredentials: {},
      },
    })
  ).id
})
beforeEach(() => {
  provider.refund.mockReset()
  provider.getRefund.mockReset()
  provider.listRefunds.mockReset().mockResolvedValue([])
  duenosYGerentes.mockReset().mockResolvedValue([{ staffId: f.staffId, email: null }])
})
afterEach(async () => {
  const ids = (await prisma.reservation.findMany({ where: { venueId: f.venueId }, select: { id: true }, take: 100 })).map(r => r.id)
  await prisma.notification.deleteMany({ where: { venueId: f.venueId } })
  await prisma.moneyAnomaly.deleteMany({ where: { reservationId: { in: ids } } })
  await prisma.reservation.deleteMany({ where: { venueId: f.venueId } })
})
afterAll(async () => {
  await prisma.ecommerceMerchant.deleteMany({ where: { id: merchantId } })
  await f.destruir()
})

let n = 0
const reserva = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
  prisma.reservation.create({
    data: {
      venueId: f.venueId,
      confirmationCode: `CDR-${Date.now()}-${++n}`,
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
      blockedEndsAt: new Date(Date.now() + 90_000_000),
      duration: 60,
      status: 'CANCELLED',
      guestName: 'Ana',
      depositAmount: new Prisma.Decimal('250.50'),
      depositStatus: 'PAID',
      depositProcessorRef: 'pi_cdr',
      ecommerceMerchantId: merchantId,
      ...extra,
    },
  })
/** Lo que deja `devolverDepositoPedido` cuando Stripe rechaza para siempre. */
const rechazada = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
  reserva({
    refundStatus: 'FAILED',
    refundFailedReason: 'Stripe rechazó la devolución',
    refundRequestedAt: new Date(Date.now() - HORA),
    refundRetryCount: 3,
    ...extra,
  })
/** Otro caso del mismo depósito, como lo deja su escritor (o una persona al cerrarlo). */
const otroCaso = (reservationId: string, category: string, extra: Partial<Prisma.MoneyAnomalyUncheckedCreateInput> = {}) =>
  prisma.moneyAnomaly.create({
    data: {
      category,
      reservationId,
      venueId: f.venueId,
      stripeEventId: `${category}:${reservationId}`,
      expectedState: {},
      observedState: {},
      ...extra,
    },
  })
const casosDe = (reservationId: string, category?: string) =>
  prisma.moneyAnomaly.findMany({ where: { reservationId, ...(category ? { category } : {}) }, orderBy: { detectedAt: 'asc' } })

describe('D5 · la devolución de depósito que Stripe rechaza abre su caso', () => {
  it('🔴 abre UN caso con negocio, monto del depósito, plazo y lo que pasó; otra corrida no abre otro', async () => {
    const r = await rechazada()

    expect(await abrirCasosDeDepositosRechazados()).toBeGreaterThanOrEqual(1)
    await abrirCasosDeDepositosRechazados()

    const casos = await casosDe(r.id)
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({
      category: CATEGORIA_DEVOLUCION_RECHAZADA,
      stripeEventId: llaveDeDevolucionRechazada(r.id),
      venueId: f.venueId,
      amount: new Prisma.Decimal('250.50'),
      owner: 'Avoqado',
      resolvedAt: null,
    })
    expect(casos[0].dueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * 24 * HORA)
    expect(casos[0].expectedState).toMatchObject({ venueId: f.venueId, confirmationCode: r.confirmationCode, refundStatus: 'SUCCEEDED' })
    expect(casos[0].observedState).toMatchObject({
      refundStatus: 'FAILED',
      motivo: 'Stripe rechazó la devolución',
      depositProcessorRef: 'pi_cdr',
    })
    expect(casos[0].observedState).not.toHaveProperty('codigoAnterior')
  })

  it('🔴 un rechazo que escribió la versión anterior abre su caso, pero pide confirmar en Stripe (Codex r3 #1)', async () => {
    const r = await rechazada({ refundRequestedAt: new Date('2026-12-01T12:00:00Z') })

    await abrirCasosDeDepositosRechazados()

    const [caso] = await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)
    expect(caso.observedState).toMatchObject({ codigoAnterior: expect.stringContaining('puede que Stripe sí lo haya devuelto') })
    expect(caso.expectedState).toMatchObject({ motivo: expect.stringContaining('confírmalo en Stripe') })
  })

  it('🔴 de punta a punta: el primer intento sin cuenta de Stripe queda «No se pudo devolver» y la corrida abre su caso', async () => {
    const r = await reserva({ refundStatus: 'PENDING', refundRetryCount: 0, ecommerceMerchantId: null })
    await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { active: false } })
    try {
      await devolverDepositoPedido(r.id, f.venueId)
    } finally {
      await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { active: true } })
    }
    expect(await prisma.reservation.findUnique({ where: { id: r.id }, select: { refundStatus: true } })).toEqual({ refundStatus: 'FAILED' })
    expect(await casosDe(r.id)).toHaveLength(0)

    await abrirCasosDeDepositosRechazados()

    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(1)
  })

  it('🔴 cerrado por una persona, la siguiente corrida no lo reabre ni abre otro', async () => {
    const r = await rechazada()
    await abrirCasosDeDepositosRechazados()
    await prisma.moneyAnomaly.updateMany({
      where: { reservationId: r.id },
      data: { resolvedAt: new Date(), resolvedBy: 'staff-1', resolution: 'Devuelto a mano', resolutionKind: 'DEVUELTO' },
    })

    await abrirCasosDeDepositosRechazados()

    const casos = await casosDe(r.id)
    expect(casos).toHaveLength(1)
    expect(casos[0].resolvedAt).not.toBeNull()
  })

  it('🔴 si el depósito ya tiene abierto su caso de «cobro sobre reserva cancelada», no abre otro', async () => {
    const r = await rechazada()
    await otroCaso(r.id, CATEGORIA_COBRO_EN_CANCELADA)
    await abrirCasosDeDepositosRechazados()
    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(0)
  })

  it('🔴 si ya tiene abierto el «está tardando» (rechazo después del intento 8), no abre otro', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA)
    await abrirCasosDeDepositosRechazados()
    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(0)
  })

  it('🔴 un caso del mismo depósito que una persona cerró «Devuelto» cuenta como atendido', async () => {
    const r = await rechazada()
    await otroCaso(r.id, CATEGORIA_COBRO_EN_CANCELADA, {
      resolvedAt: new Date(),
      resolvedBy: 'staff-1',
      resolution: 'Devuelto por transferencia',
      resolutionKind: 'DEVUELTO',
    })
    await abrirCasosDeDepositosRechazados()
    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(0)
  })

  it('🔴 un «está tardando» cerrado «Explicado» («va en camino», antes del rechazo) no cubre el dinero que no regresó (Codex r1 #1)', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    // El cruce exacto (Codex r3 #3): el intento empezó hace 1 h, alguien explicó «va en camino» hace 30 min (DESPUÉS del inicio del
    // intento) y luego Stripe rechazó. La regla vieja (cierre posterior al inicio = atendido) lo daba por atendido.
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA, {
      resolvedAt: new Date(Date.now() - HORA / 2),
      resolvedBy: 'staff-1',
      resolution: 'Stripe tarda, es normal',
      resolutionKind: 'EXPLICADO',
    })
    await abrirCasosDeDepositosRechazados()
    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(1)
  })

  it('🔴 el cierre viejo sin tipo (código anterior: «No se pudo devolver») no cuenta como atendido', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA, {
      resolvedAt: new Date(),
      resolvedBy: 'SYSTEM',
      resolution: 'No se pudo devolver',
      resolutionKind: null,
    })
    await abrirCasosDeDepositosRechazados()
    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_RECHAZADA)).toHaveLength(1)
  })

  it('no abre nada si el dinero ya regresó, si sigue en proceso o si el rechazo es de antes del piso', async () => {
    const devuelta = await rechazada({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
    const enProceso = await rechazada({ refundStatus: 'PENDING' })
    const vieja = await rechazada({ refundRequestedAt: new Date('2026-11-01T12:00:00Z') })

    await abrirCasosDeDepositosRechazados()

    for (const r of [devuelta, enProceso, vieja]) expect(await casosDe(r.id)).toHaveLength(0)
  })
})

describe('D5 · el aviso «está tardando» no nace sobre una devolución ya confirmada (Codex r2 #5)', () => {
  /** Una reserva en su octavo intento, con Stripe sin contestar: el intento sigue «en proceso» y toca avisar. */
  const enElOctavo = async () => {
    const n8 = INTENTOS_ANTES_DE_AVISAR - 1
    const r = await reserva({
      refundStatus: 'PENDING',
      refundRetryCount: n8,
      refundRequestedAt: new Date(Date.now() - esperaTrasIntentos(n8) - 60_000),
    })
    provider.refund.mockRejectedValue(Object.assign(new Error('stripe caído'), { type: 'StripeAPIError', statusCode: 500 }))
    return r
  }
  const avisos = (reservationId: string) => prisma.notification.count({ where: { venueId: f.venueId, entityId: reservationId } })

  it('🔴 si otra escritura deja la reserva «Reembolsado» justo antes del aviso, no nace el caso ni se avisa', async () => {
    const r = await enElOctavo()
    // Entre el intento (que siguió «en proceso») y el aviso, otra escritura confirma la devolución.
    duenosYGerentes.mockImplementation(async () => {
      await prisma.reservation.update({ where: { id: r.id }, data: { refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' } })
      return [{ staffId: f.staffId, email: null }]
    })

    await devolverDepositoPedido(r.id, f.venueId)

    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_TARDA)).toHaveLength(0)
    expect(await avisos(r.id)).toBe(0)
  })

  it('regresión: si sigue «en proceso», nace el «está tardando» una vez y se avisa', async () => {
    const r = await enElOctavo()

    await devolverDepositoPedido(r.id, f.venueId)

    expect(await casosDe(r.id, CATEGORIA_DEVOLUCION_TARDA)).toHaveLength(1)
    expect(await avisos(r.id)).toBe(1)
  })
})
