/**
 * Bandeja de casos de dinero, fase 2 (hz:cf0cb7d8:D5 y D4), contra Postgres de verdad:
 *  - D5: la devolución de un depósito que Stripe rechazó para siempre abre UN caso, salvo que ese mismo depósito ya tenga el suyo.
 *  - D4: un cobro que un procesador ya hizo y se guarda en una sucursal con las ventas apagadas queda marcado en la MISMA sentencia
 *    (disparador de `Payment`), y la marca abre UN caso aunque el dueño prenda las ventas antes de la corrida.
 */
import { Client } from 'pg'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { declararSinVentaNuevaEnTx } from '@/services/shared/dineroYaRecibido'
import { withSerializableRetry } from '@/utils/serializableRetry'
import {
  abrirCasosDeCobrosEnSucursalSinVentas,
  abrirCasosDeDepositosRechazados,
  CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
  CATEGORIA_DEVOLUCION_RECHAZADA,
  llaveDeCobroEnSucursalSinVentas,
  llaveDeDevolucionRechazada,
} from '@/services/moneyCases/detectoresDeDepositoYSucursal'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '@/services/payments/devolucionDelDeposito'
import { crearFixture, exigirBaseDesechable, type Fixture } from '../payments/webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

let f: Fixture
const HORA = 3_600_000

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('cds')
})
afterEach(async () => {
  await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: true } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
  await prisma.capturedPaymentInSalesDisabledVenue.deleteMany({ where: { venueId: f.venueId } })
  await prisma.reservation.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
  await prisma.venueTenderType.deleteMany({ where: { venueId: f.venueId } })
})
afterAll(async () => {
  await f.destruir()
})

const casosDe = (where: Prisma.MoneyAnomalyWhereInput) => prisma.moneyAnomaly.findMany({ where, orderBy: { detectedAt: 'asc' } })

describe('D5 · la devolución de depósito que Stripe rechaza abre su caso', () => {
  let n = 0
  /** Una reserva con el depósito cobrado y la devolución rechazada para siempre (lo que escribe `devolverDepositoPedido`). */
  const rechazada = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: f.venueId,
        confirmationCode: `CDS-${Date.now()}-${++n}`,
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 90_000_000),
        blockedEndsAt: new Date(Date.now() + 90_000_000),
        duration: 60,
        status: 'CANCELLED',
        guestName: 'Ana',
        depositAmount: new Prisma.Decimal('250.50'),
        depositStatus: 'PAID',
        depositProcessorRef: 'pi_cds',
        refundStatus: 'FAILED',
        refundFailedReason: 'Stripe rechazó la devolución',
        refundRequestedAt: new Date(Date.now() - HORA),
        refundRetryCount: 3,
        ...extra,
      },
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
  const correr = () => abrirCasosDeDepositosRechazados(prisma)

  it('🔴 abre UN caso con negocio, monto del depósito, plazo y lo que pasó; otra corrida no abre otro', async () => {
    const r = await rechazada()

    expect(await correr()).toBeGreaterThanOrEqual(1)
    await correr()

    const casos = await casosDe({ reservationId: r.id })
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
    expect(casos[0].observedState).toMatchObject({ refundStatus: 'FAILED', motivo: 'Stripe rechazó la devolución' })
  })

  it('🔴 cerrado por una persona, la siguiente corrida no lo reabre ni abre otro', async () => {
    const r = await rechazada()
    await correr()
    await prisma.moneyAnomaly.updateMany({
      where: { reservationId: r.id },
      data: { resolvedAt: new Date(), resolvedBy: 'staff-1', resolution: 'Devuelto a mano', resolutionKind: 'DEVUELTO' },
    })

    await correr()

    const casos = await casosDe({ reservationId: r.id })
    expect(casos).toHaveLength(1)
    expect(casos[0].resolvedAt).not.toBeNull()
  })

  it('🔴 si el depósito ya tiene abierto su caso de «cobro sobre reserva cancelada», no abre otro', async () => {
    const r = await rechazada()
    await otroCaso(r.id, CATEGORIA_COBRO_EN_CANCELADA)

    await correr()

    expect(await casosDe({ reservationId: r.id, category: CATEGORIA_DEVOLUCION_RECHAZADA })).toHaveLength(0)
  })

  it('🔴 si ya tiene abierto el «está tardando» (rechazo después del intento 8), no abre otro', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA)

    await correr()

    expect(await casosDe({ reservationId: r.id, category: CATEGORIA_DEVOLUCION_RECHAZADA })).toHaveLength(0)
  })

  it('🔴 un caso del mismo depósito que una persona cerró «Devuelto» cuenta como atendido', async () => {
    const r = await rechazada()
    await otroCaso(r.id, CATEGORIA_COBRO_EN_CANCELADA, {
      resolvedAt: new Date(),
      resolvedBy: 'staff-1',
      resolution: 'Devuelto por transferencia',
      resolutionKind: 'DEVUELTO',
    })

    await correr()

    expect(await casosDe({ reservationId: r.id, category: CATEGORIA_DEVOLUCION_RECHAZADA })).toHaveLength(0)
  })

  it('🔴 un «está tardando» cerrado «Explicado» («va en camino», antes del rechazo) no cubre el dinero que no regresó (Codex r1 #1)', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA, {
      resolvedAt: new Date(Date.now() - 2 * HORA),
      resolvedBy: 'staff-1',
      resolution: 'Stripe tarda, es normal',
      resolutionKind: 'EXPLICADO',
    })

    await correr()

    expect(await casosDe({ reservationId: r.id, category: CATEGORIA_DEVOLUCION_RECHAZADA })).toHaveLength(1)
  })

  it('🔴 el cierre viejo sin tipo (código anterior: «No se pudo devolver») no cuenta como atendido', async () => {
    const r = await rechazada({ refundRetryCount: 9 })
    await otroCaso(r.id, CATEGORIA_DEVOLUCION_TARDA, {
      resolvedAt: new Date(),
      resolvedBy: 'SYSTEM',
      resolution: 'No se pudo devolver',
      resolutionKind: null,
    })

    await correr()

    expect(await casosDe({ reservationId: r.id, category: CATEGORIA_DEVOLUCION_RECHAZADA })).toHaveLength(1)
  })

  it('no abre nada si el dinero ya regresó, si sigue en proceso o si el rechazo es de antes del piso', async () => {
    const devuelta = await rechazada({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
    const enProceso = await rechazada({ refundStatus: 'PENDING' })
    const vieja = await rechazada({ refundRequestedAt: new Date('2026-11-01T12:00:00Z') })

    await correr()

    expect(await casosDe({ reservationId: { in: [devuelta.id, enProceso.id, vieja.id] } })).toHaveLength(0)
  })
})

describe('D4 · el cobro en una sucursal con las ventas apagadas abre su caso', () => {
  const cuenta = (over: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({
      data: {
        venueId: f.venueId,
        orderNumber: `cds-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        paymentStatus: 'PENDING',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        createdById: f.staffId,
        ...over,
      },
      select: { id: true },
    })
  const datosDeCobro = (orderId: string, over: Partial<Prisma.PaymentUncheckedCreateInput> = {}): Prisma.PaymentUncheckedCreateInput => ({
    venueId: f.venueId,
    orderId,
    amount: new Prisma.Decimal('100.00'),
    tipAmount: new Prisma.Decimal('15.00'),
    method: 'CREDIT_CARD',
    source: 'TPV',
    status: 'COMPLETED',
    feePercentage: new Prisma.Decimal(0),
    feeAmount: new Prisma.Decimal(0),
    netAmount: new Prisma.Decimal(100),
    ...over,
  })
  /** Lo que hace cada camino que cobra después de que el procesador cobró: declara la cuenta y guarda el cobro. */
  const cobroYaHecho = (orderId: string, over: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
    prisma.$transaction(async tx => {
      await declararSinVentaNuevaEnTx(tx, f.venueId, orderId, 'dinero-capturado')
      return tx.payment.create({ data: datosDeCobro(orderId, over), select: { id: true } })
    })
  const apagar = () => prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
  const marcas = () => prisma.capturedPaymentInSalesDisabledVenue.findMany({ where: { venueId: f.venueId } })
  const correr = () => abrirCasosDeCobrosEnSucursalSinVentas(prisma)

  it('🔴 con las ventas apagadas, el cobro ya hecho se guarda y queda marcado en la misma sentencia', async () => {
    const { id } = await cuenta()
    await apagar()

    const pago = await cobroYaHecho(id)

    expect(await marcas()).toEqual([expect.objectContaining({ paymentId: pago.id, venueId: f.venueId })])
  })

  it('🔴 la marca abre UN caso con negocio, cobro + propina y plazo, aunque el dueño prenda las ventas antes de la corrida', async () => {
    const { id } = await cuenta()
    await apagar()
    const pago = await cobroYaHecho(id)
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: true } })

    expect(await correr()).toBeGreaterThanOrEqual(1)
    await correr()

    const casos = await casosDe({ venueId: f.venueId, category: CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS })
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({
      stripeEventId: llaveDeCobroEnSucursalSinVentas(pago.id),
      amount: new Prisma.Decimal('115.00'),
      owner: 'Avoqado',
      resolvedAt: null,
    })
    expect(casos[0].expectedState).toMatchObject({ venueId: f.venueId, paymentId: pago.id, orderId: id })
  })

  it('🔴 SERIALIZABLE (pago manual, folios): el cobro ya hecho pasa y queda marcado, sin error de serialización', async () => {
    const { id } = await cuenta()
    await apagar()

    await withSerializableRetry(async tx => {
      await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'dinero-capturado')
      await tx.payment.create({ data: datosDeCobro(id) })
    })

    expect(await marcas()).toHaveLength(1)
  })

  it('🔴 si la transacción del cobro se revierte después del cobro, no queda ni el cobro ni la marca', async () => {
    const { id } = await cuenta()
    await apagar()

    await expect(
      prisma.$transaction(async tx => {
        await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'dinero-capturado')
        await tx.payment.create({ data: datosDeCobro(id) })
        throw new Error('falla después del cobro')
      }),
    ).rejects.toThrow('falla después del cobro')

    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
    expect(await marcas()).toHaveLength(0)
  })

  it('🔴 si la marca no se puede escribir, el cobro se guarda igual: la marca nunca tumba un cobro ya hecho (Codex r1 #2)', async () => {
    const { id } = await cuenta()
    await apagar()
    const otra = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 })
    await otra.connect()
    try {
      await otra.query('BEGIN')
      await otra.query('LOCK TABLE "CapturedPaymentInSalesDisabledVenue" IN ACCESS EXCLUSIVE MODE')

      const pago = await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '200ms'`)
        await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'dinero-capturado')
        return tx.payment.create({ data: datosDeCobro(id), select: { id: true } })
      })

      await otra.query('ROLLBACK')
      expect(await prisma.payment.findUnique({ where: { id: pago.id }, select: { id: true } })).not.toBeNull()
      expect(await marcas()).toHaveLength(0)
    } finally {
      await otra.end()
    }
  })

  it('🔴 no marca lo que no es dinero que entró: la evidencia de una posible segunda captura ni un saldo de Avoqado (Codex r1 #3)', async () => {
    const { id } = await cuenta()
    const credito = await prisma.venueTenderType.create({
      data: {
        venueId: f.venueId,
        name: 'Crédito de cambio',
        normalizedName: 'credito de cambio',
        baseMethod: 'OTHER',
        isSystem: true,
        systemKind: 'EXCHANGE_CREDIT',
        showOnPos: false,
      },
    })
    await apagar()

    await cobroYaHecho(id, { status: 'PENDING' })
    await cobroYaHecho(id, { method: 'OTHER', tenderTypeId: credito.id, tipAmount: new Prisma.Decimal(0) })

    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(2)
    expect(await marcas()).toHaveLength(0)
  })

  it('no marca un cobro en una sucursal que vende', async () => {
    const { id } = await cuenta()
    await cobroYaHecho(id)
    expect(await marcas()).toHaveLength(0)
  })

  it('no marca lo que ya pasa sin aviso: el pedido que vendió otro sistema y lo que copió otro sistema', async () => {
    const delivery = await cuenta({ originSystem: 'DELIVERY_PLATFORM' })
    const externa = await cuenta({ originSystem: 'POS_SOFTRESTAURANT' })
    await apagar()

    await cobroYaHecho(delivery.id)
    await prisma.payment.create({ data: datosDeCobro(externa.id, { originSystem: 'POS_SOFTRESTAURANT' }) })

    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(2)
    expect(await marcas()).toHaveLength(0)
  })

  it('regresión: un cobro NO declarado en una sucursal apagada se sigue negando, sin marca', async () => {
    const { id } = await cuenta()
    await apagar()

    await expect(prisma.payment.create({ data: datosDeCobro(id) })).rejects.toMatchObject({ code: 'VENUE_SALES_DISABLED' })

    expect(await marcas()).toHaveLength(0)
  })
})
