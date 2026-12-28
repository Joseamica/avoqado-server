/**
 * Integration (REAL DB) — hz:0e9fdf20:D6: el negocio devolvió un depósito desde su PROPIO Stripe. La cita dice «Reembolsado» y la caja cobra
 * completo; si sólo devolvió una parte, o la cuenta ya se lo había descontado, la cita no cambia y cada devolución deja su caso de dinero, que
 * dice qué pasó y no qué cobrar (founder, 25-dic: «B»).
 *
 * Antes: la cita seguía en «Pagado» y al llegar se le descontaba un dinero que ya se le había regresado. Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { listAccountRefunds: jest.fn(), listRefunds: jest.fn(), refund: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  abrirOrdenTrasLlegada,
  checkInReservation,
  checkInReservationAndOpenOrder,
  undoCheckInConSello,
  type CheckInActor,
} from '@/services/reservation/checkIn.service'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { abrirCuentaDeLaLlegadaEnTx } from '@/services/reservation/createOrderFromReservation'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import {
  abrirCasosDeAnticiposSinRespuesta,
  CATEGORIA_ANTICIPO_SIN_RESPUESTA,
  CATEGORIA_SOBRANTE_DEL_ANTICIPO,
} from '@/services/moneyCases/anticiposSinRespuesta'
import { registrarDevolucionesPorFuera, CATEGORIA_DEVUELTO_POR_FUERA } from '@/services/payments/devolucionesPorFuera'
import { CATEGORIA_DEVOLUCION_RECHAZADA, llaveDeDevolucionRechazada } from '@/services/moneyCases/depositosRechazados'
import { devolucionPedida, devolverDepositoPedido } from '@/services/payments/devolucionDelDeposito'
import { depositDecisionDe, devolverAnticipo, quedarseConElDeposito } from '@/services/reservation/anticipoDelPersonal.service'
import { cobroAceptadoDe } from '@/services/reservation/saldoEnLaCita'
import { decidirDeposito, sigueParaDevolver } from '@/services/reservation/decisionDelDeposito'
import { depositoSinDecidir } from '@/services/reservation/preguntaDelAnticipo'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const DEVUELTA_EL = new Date('2026-12-20T18:30:00.000Z')
let seq = 0

describe('D6 · depósito devuelto desde el Stripe del negocio (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let productId: string
  let baratoId: string
  let merchantId: string

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: `ITEST D6 ${RUN}`, email: `d6-${RUN}@test.com`, phone: '5500000000' } })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { name: `ITEST D6 ${RUN}`, slug: `itest-d6-${RUN}`, organizationId: org.id, timezone: 'America/Mexico_City' },
    })
    venueId = venue.id
    const staff = await prisma.staff.create({
      data: {
        email: `recep-d6-${RUN}@test.com`,
        firstName: 'Recepción',
        lastName: 'ITEST',
        venues: { create: { venueId: venue.id, role: 'MANAGER', active: true } },
      },
    })
    staffId = staff.id
    actor = { type: 'HUMAN', staffId: staff.id }
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Masajes', slug: `masajes-d6-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: { venueId: venue.id, sku: `D6-${RUN}`, name: 'Masaje', categoryId: category.id, price: new Prisma.Decimal(800) },
      })
    ).id
    baratoId = (
      await prisma.product.create({
        data: { venueId: venue.id, sku: `D6-B-${RUN}`, name: 'Cejas', categoryId: category.id, price: new Prisma.Decimal(200) },
      })
    ).id
    const stripe = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: venue.id,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `d6-${RUN}@example.test`,
          publicKey: `pk_test_d6_${RUN}`,
          secretKeyHash: `hash-d6-${RUN}`,
          providerId: stripe.id,
          providerMerchantId: `acct_d6_${RUN}`,
          providerCredentials: { connectAccountId: `acct_d6_${RUN}` },
        },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (!venueId) return
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
    await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
    await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Una cita de mañana con su depósito de $300 ya pagado en línea. */
  const pagada = (extra: Extra = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-D6-${RUN}-${++seq}`,
        startsAt: new Date(Date.now() + HORA),
        endsAt: new Date(Date.now() + 2 * HORA),
        blockedEndsAt: new Date(Date.now() + 2 * HORA),
        duration: 60,
        status: 'CONFIRMED',
        productId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        depositAmount: new Prisma.Decimal(300),
        depositStatus: 'PAID',
        depositPaidAt: new Date(Date.now() - 48 * HORA),
        depositProcessorRef: `pi_d6_${RUN}_${seq}`,
        ecommerceMerchantId: merchantId,
        ...extra,
      },
    })
  type Cita = Awaited<ReturnType<typeof pagada>>

  /** Lo que Stripe contesta de un cobro de $300: `partes` en pesos, de la más nueva a la más vieja (el folio cuenta desde la más vieja, para
   *  que no cambie entre vueltas); `devuelto` es lo que dice el cargo (cuenta también lo pendiente). */
  const enStripe = (r: Cita, partes: Array<[number, string?]>, devuelto = partes.reduce((s, [n]) => s + n, 0)) =>
    partes.map(([pesos, status = 'SUCCEEDED'], i) => ({
      refundId: `re_${r.depositProcessorRef}_${partes.length - 1 - i}`,
      status,
      amountCents: pesos * 100,
      failureReason: null,
      createdAt: new Date(DEVUELTA_EL.getTime() - i * HORA),
      paymentIntentId: r.depositProcessorRef,
      chargeAmountCents: 30_000,
      chargeRefundedCents: devuelto * 100,
    }))
  const correr = async (...devoluciones: unknown[][]) => {
    provider.listAccountRefunds.mockImplementation(async (cuenta: { id: string }) => (cuenta.id === merchantId ? devoluciones.flat() : []))
    return registrarDevolucionesPorFuera()
  }
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const casos = (reservationId: string) => prisma.moneyAnomaly.findMany({ where: { reservationId }, orderBy: { detectedAt: 'asc' } })
  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })
  const deshacer = (reservationId: string) =>
    withDeadlockRetry(tx => undoCheckInConSello(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }), {
      etiqueta: 'undoCheckIn',
      ...PRESUPUESTO_DEL_SELLO,
    })
  const pagosDeSusCuentas = (reservationId: string) =>
    prisma.payment.findMany({ where: { order: { reservationId, status: { notIn: ['CANCELLED', 'DELETED'] } } } })

  /** Hasta que otra transacción quede formada detrás de una fila de esa tabla. */
  const esperarQueEspere = async (tabla: 'Reservation' | 'MoneyAnomaly' = 'Reservation') => {
    for (const limite = Date.now() + 10_000; ; await new Promise(fin => setTimeout(fin, 25))) {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`%"${tabla}"%`}`
      if (n > 0) return
      if (Date.now() > limite) throw new Error(`nadie llegó a formarse en ${tabla}`)
    }
  }

  beforeEach(() => provider.listAccountRefunds.mockReset())

  it('🔴 devuelto completo: «Reembolsado» con la fecha y el folio de Stripe, y al llegar la cuenta sale sin descuento', async () => {
    const r = await pagada()
    expect(await correr(enStripe(r, [[300]]))).toBe(1)

    expect(await leer(r.id)).toMatchObject({
      status: 'CONFIRMED',
      depositStatus: 'REFUNDED',
      refundStatus: 'SUCCEEDED',
      depositRefundedAt: DEVUELTA_EL,
      refundProcessorRef: `re_${r.depositProcessorRef}_0`,
    })
    expect(await casos(r.id)).toHaveLength(0)

    await llegada(r.id)
    const cuentas = await prisma.order.findMany({ where: { reservationId: r.id }, include: { payments: true } })
    expect(cuentas).toHaveLength(1)
    expect(Number(cuentas[0].total)).toBe(800)
    expect(cuentas[0].payments).toHaveLength(0)
  })

  it('queda en la bitácora del negocio que fue por fuera, y otra vuelta no la repite', async () => {
    const r = await pagada()
    const stripe = enStripe(r, [[300]])
    await correr(stripe)
    expect(await correr(stripe)).toBe(0)
    const asientos = jest
      .mocked(logAction)
      .mock.calls.map(([asiento]) => asiento)
      .filter(x => x.entityId === r.id)
    expect(asientos).toEqual([
      expect.objectContaining({
        venueId,
        action: 'RESERVATION_DEPOSIT_REFUNDED',
        data: expect.objectContaining({ confirmationCode: r.confirmationCode, porFuera: true, source: 'SYSTEM' }),
      }),
    ])
  })

  it('en dos partes que suman todo, también', async () => {
    const r = await pagada()
    expect(await correr(enStripe(r, [[200], [100]]))).toBe(1)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED', depositRefundedAt: DEVUELTA_EL })
  })

  it('un depósito que el negocio se había quedado («No asistió») y luego devolvió', async () => {
    const r = await pagada({ status: 'NO_SHOW', noShowAt: new Date(), depositStatus: 'FORFEITED' })
    expect(await correr(enStripe(r, [[300]]))).toBe(1)
    expect(await leer(r.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
  })

  it('🔴 Avoqado no pudo devolverlo y el dueño lo hizo en Stripe: «Reembolsado» y su caso se cierra «Devuelto»', async () => {
    const r = await pagada({ status: 'CANCELLED', ...devolucionPedida(), refundStatus: 'FAILED', refundFailedReason: 'Sin saldo' })
    await prisma.moneyAnomaly.create({
      data: {
        category: CATEGORIA_DEVOLUCION_RECHAZADA,
        stripeEventId: llaveDeDevolucionRechazada(r.id),
        reservationId: r.id,
        venueId,
        expectedState: {},
        observedState: {},
      },
    })
    expect(await correr(enStripe(r, [[300]]))).toBe(1)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED', refundFailedReason: null })
    expect(await casos(r.id)).toEqual([expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })])
  })

  it('🔴 la devolución que pidió Avoqado y sigue en camino no se toca: tiene su dueño', async () => {
    const r = await pagada({ status: 'CANCELLED', ...devolucionPedida() })
    expect(await correr(enStripe(r, [[300]]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: 'PENDING' })
  })

  it('en reclamo al banco no se toca', async () => {
    const r = await pagada({ depositStatus: 'DISPUTED' })
    expect(await correr(enStripe(r, [[300]]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'DISPUTED', refundStatus: null })
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('🔴 lo que le regresó el banco (REFUNDED sin refundStatus) no es una devolución: una que no llegó no abre su caso', async () => {
    const r = await pagada({ depositStatus: 'REFUNDED', depositRefundedAt: new Date() })
    expect(await correr(enStripe(r, [[300, 'FAILED']], 0))).toBe(0)
    expect(await casos(r.id)).toHaveLength(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: null })
  })

  it('🔴 mientras Stripe la tenga pendiente no se da por devuelta, aunque el cargo ya diga $300', async () => {
    const r = await pagada()
    expect(await correr(enStripe(r, [[300, 'PENDING']]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('una devolución que falló no cuenta', async () => {
    const r = await pagada()
    expect(await correr(enStripe(r, [[300, 'FAILED']], 0))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('🔴 devuelto en parte: la cita sigue «Pagado» y nace UN caso por lo devuelto; al devolver el resto, se cierra solo', async () => {
    const r = await pagada()
    const parte = enStripe(r, [[100]])
    expect(await correr(parte)).toBe(0)
    await correr(parte)

    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    const [caso, ...otros] = await casos(r.id)
    expect(otros).toHaveLength(0)
    expect(caso).toMatchObject({ category: CATEGORIA_DEVUELTO_POR_FUERA, venueId, resolvedAt: null })
    expect(Number(caso.amount)).toBe(100)
    expect((caso.expectedState as { motivo: string }).motivo).toContain('$100 de $300')

    expect(await correr(enStripe(r, [[200], [100]]))).toBe(1)
    expect(await casos(r.id)).toEqual([expect.objectContaining({ id: caso.id, resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })])
  })

  it('🔴 la cuenta ya se lo descontó: la cita no cambia y nace el caso; si se deshace la llegada, la siguiente vuelta la marca', async () => {
    const r = await pagada()
    await llegada(r.id)
    expect((await pagosDeSusCuentas(r.id)).map(p => Number(p.amount))).toEqual([300])

    const stripe = enStripe(r, [[300]])
    expect(await correr(stripe)).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    const [caso] = await casos(r.id)
    expect(caso).toMatchObject({ category: CATEGORIA_DEVUELTO_POR_FUERA, resolvedAt: null })
    expect(Number(caso.amount)).toBe(300)

    await deshacer(r.id)
    expect(await correr(stripe)).toBe(1)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
    expect((await casos(r.id)).every(c => c.resolutionKind === 'DEVUELTO')).toBe(true)
  })

  it('🔴 su cuenta se juntó con otra después de descontarlo: sigue descontado, nace el caso', async () => {
    const r = await pagada()
    const { orderId } = await llegada(r.id)
    const destino = await prisma.order.create({
      data: { venueId: venueId!, orderNumber: `D6-${RUN}-J`, subtotal: 0, taxAmount: 0, total: 0 },
    })
    await prisma.order.update({ where: { id: orderId! }, data: { status: 'CANCELLED', mergedIntoOrderId: destino.id } })
    expect(await correr(enStripe(r, [[300]]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID' })
    expect(await casos(r.id)).toHaveLength(1)
  })

  it('🔴 el banco rebotó la devolución: la cita ya decía «Reembolsado» y nace UN caso por ese dinero', async () => {
    const r = await pagada()
    await correr(enStripe(r, [[300]]))
    const rebotada = enStripe(r, [[300, 'FAILED']], 0)
    expect(await correr(rebotada)).toBe(0)
    await correr(rebotada)
    const [caso, ...otros] = await casos(r.id)
    expect(otros).toHaveLength(0)
    expect(caso).toMatchObject({ category: CATEGORIA_DEVOLUCION_RECHAZADA, resolvedAt: null })
    expect(Number(caso.amount)).toBe(300)
  })

  /** Cuántas veces se lo descontó su cuenta, cómo quedó el depósito y qué casos dejó. */
  const quedo = async (id: string) => ({
    descontado: (await pagosDeSusCuentas(id)).length,
    depositStatus: (await leer(id)).depositStatus,
    casos: (await casos(id)).map(c => c.stripeEventId?.split(':')[0]),
  })
  // La llegada se guarda antes de que nazca su cuenta: si la vuelta cae en medio, nadie ha dicho qué pasó en la caja y queda ese caso.
  const EN_MEDIO = { descontado: 0, depositStatus: 'REFUNDED', casos: ['deposito-devuelto-sin-respuesta'] }

  it('🔴 la llegada y la vuelta a la vez: o la cuenta nace sin descuento, o queda su caso; nunca descontado y «Reembolsado»', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await pagada()
      await Promise.all([llegada(r.id), correr(enStripe(r, [[300]]))])
      expect([
        { descontado: 1, depositStatus: 'PAID', casos: ['deposito-devuelto-por-fuera'] },
        { descontado: 0, depositStatus: 'REFUNDED', casos: [] },
        EN_MEDIO,
      ]).toContainEqual(await quedo(r.id))
    }
  })

  it('🔴 cruce forzado: ya se guardó la llegada y su cuenta todavía no nace; la vuelta cae en medio', async () => {
    const r = await pagada()
    const cmd = { reservationId: r.id, venueId: venueId!, actor, source: 'DASHBOARD' as const, now: new Date() }
    const llego = await prisma.$transaction(tx => checkInReservation(tx, cmd))
    expect(await correr(enStripe(r, [[300]]))).toBe(1)
    const { orderId } = await abrirOrdenTrasLlegada(cmd, llego)
    expect(await quedo(r.id)).toEqual(EN_MEDIO)
    // Se cobra completa: ese dinero ya regresó.
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId! } })
    expect([Number(cuenta.total), Number(cuenta.paidAmount)]).toEqual([800, 0])
    await correr(enStripe(r, [[300]]))
    expect(await quedo(r.id)).toEqual(EN_MEDIO)
  })

  it('🔴 cruce forzado: la llegada ya descontó y no ha terminado; la tarea la espera, se repite y la ve', async () => {
    const r = await pagada({ status: 'CHECKED_IN', checkedInAt: new Date() })
    await ensureReservationPrepaymentTender(prisma, venueId!)
    let tarea: Promise<number> | undefined
    await withSerializableRetry(
      async tx => {
        await abrirCuentaDeLaLlegadaEnTx(tx, { reservationId: r.id, venueId: venueId!, createdByStaffId: staffId! })
        tarea ??= correr(enStripe(r, [[300]]))
        await esperarQueEspere()
      },
      { reintentarInterbloqueo: true, etiqueta: 'prueba' },
    )
    expect(await tarea).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    expect((await pagosDeSusCuentas(r.id)).map(p => Number(p.amount))).toEqual([300])
    expect(await casos(r.id)).toHaveLength(1)
  })

  describe('un caso por cada devolución, que dice qué pasó y no qué cobrar', () => {
    const abiertos = async (id: string) =>
      (await casos(id))
        .filter(c => !c.resolvedAt)
        .map(c => [c.category, Number(c.amount), (c.expectedState as { motivo: string }).motivo] as const)
    const DEVOLVIO = CATEGORIA_DEVUELTO_POR_FUERA
    const NO_LLEGO = CATEGORIA_DEVOLUCION_RECHAZADA
    const cerrarloUnaPersona = (id: string) =>
      prisma.moneyAnomaly.updateMany({
        where: { reservationId: id, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedBy: staffId, resolution: 'Ya se arregló con el negocio', resolutionKind: 'EXPLICADO' },
      })

    it('🔴 en la caja le cobraron sólo lo que faltaba, sin cuenta: la cita no cambia y queda su caso', async () => {
      const r = await pagada({ status: 'CHECKED_IN', depositSettledAt: new Date() })
      expect(await correr(enStripe(r, [[300]]))).toBe(0)
      expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
      expect(await abiertos(r.id)).toEqual([[DEVOLVIO, 300, expect.stringContaining('devolvió $300 de $300')]])
    })

    it('en la caja le cobraron todo y Avoqado no pudo devolver: devuelto por fuera, «Reembolsado» y sin caso', async () => {
      const r = await pagada({ status: 'CHECKED_IN', depositSettledAt: new Date(), ...devolucionPedida(), refundStatus: 'FAILED' })
      expect(await correr(enStripe(r, [[300]]))).toBe(1)
      expect(await casos(r.id)).toHaveLength(0)
    })

    it('🔴 Avoqado no pudo devolver y el dueño devolvió sólo una parte: queda su caso por esa parte', async () => {
      const r = await pagada({ status: 'CANCELLED', ...devolucionPedida(), refundStatus: 'FAILED' })
      expect(await correr(enStripe(r, [[100]]))).toBe(0)
      expect(await abiertos(r.id)).toEqual([[DEVOLVIO, 100, expect.stringContaining('devolvió $100 de $300')]])
    })

    it('🔴 una parte y «No asistió», en cualquier orden: el mismo caso con el mismo texto, y nadie manda a cobrarle', async () => {
      const noVino = { status: 'NO_SHOW', noShowAt: new Date() } as const
      const [antes, despues] = [await pagada(noVino), await pagada()]
      const vuelta = () => correr(enStripe(antes, [[150]]), enStripe(despues, [[150]]))
      await vuelta()
      await prisma.reservation.update({ where: { id: despues.id }, data: noVino })
      await vuelta()
      const [[, monto, texto], ...otros] = await abiertos(antes.id)
      expect([monto, otros]).toEqual([150, []])
      expect(texto).not.toMatch(/pide que|cóbral|devuélvel/i)
      expect(await abiertos(despues.id)).toEqual([[DEVOLVIO, monto, texto]])
    })

    it('🔴 el anticipo era más que la cuenta: el caso «sobró $100» se cierra cuando ya devolvió $100, no con $50', async () => {
      const r = await pagada({ productId: baratoId })
      await llegada(r.id)
      await prisma.moneyAnomaly.create({
        data: {
          category: CATEGORIA_SOBRANTE_DEL_ANTICIPO,
          stripeEventId: `sobrante-${r.id}`,
          reservationId: r.id,
          venueId,
          amount: 100,
          expectedState: {},
          observedState: {},
        },
      })
      const elSobrante = async () => (await casos(r.id)).find(c => c.category === CATEGORIA_SOBRANTE_DEL_ANTICIPO)
      await correr(enStripe(r, [[50]]))
      expect(await elSobrante()).toMatchObject({ resolvedAt: null })
      await correr(enStripe(r, [[50], [50]]))
      expect(await elSobrante()).toMatchObject({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })
      expect((await abiertos(r.id)).map(([c, monto]) => [c, monto])).toEqual([
        [DEVOLVIO, 50],
        [DEVOLVIO, 50],
      ])
    })

    it('🔴 una persona cerró el de $100 y el dueño devuelve $50 más: el nuevo es sólo por $50', async () => {
      const r = await pagada()
      await correr(enStripe(r, [[100]]))
      await cerrarloUnaPersona(r.id)
      await correr(enStripe(r, [[50], [100]]))
      expect(await abiertos(r.id)).toEqual([[DEVOLVIO, 50, expect.stringContaining('devolvió $50 de $300')]])
    })

    it('una parte hecha y otra en camino: la hecha ya tiene su caso', async () => {
      const r = await pagada()
      await correr(enStripe(r, [[200, 'PENDING'], [100]]))
      expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
      expect((await abiertos(r.id)).map(([c, monto]) => [c, monto])).toEqual([[DEVOLVIO, 100]])
    })

    it('🔴 devolvió $100 y otros $100, y la segunda no llegó: sigue abierto el de la primera, y la segunda sólo dice que no llegó', async () => {
      const r = await pagada()
      await correr(enStripe(r, [[100], [100]]))
      const rebote = enStripe(r, [[100, 'FAILED'], [100]], 100)
      await correr(rebote)
      await correr(rebote)
      expect(await abiertos(r.id)).toEqual([
        [DEVOLVIO, 100, expect.anything()],
        [NO_LLEGO, 100, expect.stringContaining('no llegó: el banco la rechazó')],
      ])
      expect((await casos(r.id)).filter(c => c.resolvedAt)).toEqual([
        expect.objectContaining({ category: DEVOLVIO, resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO' }),
      ])
    })

    it('🔴 la caja descontó $300, se los devolvieron, una persona cerró el caso y el banco la rebota: nace «no llegó»', async () => {
      const r = await pagada()
      await llegada(r.id)
      await correr(enStripe(r, [[300]]))
      await cerrarloUnaPersona(r.id)
      await correr(enStripe(r, [[300, 'FAILED']], 0))
      expect(await abiertos(r.id)).toEqual([[NO_LLEGO, 300, expect.stringContaining('no llegó')]])
      expect((await casos(r.id)).filter(c => c.resolvedAt)).toEqual([expect.objectContaining({ category: DEVOLVIO, resolvedBy: staffId })])
    })

    it('🔴 la canceló en Stripe cuando la cita ya decía «Reembolsado»: un caso, y con dos partes que no llegan, dos', async () => {
      const [una, dos] = [await pagada(), await pagada()]
      await correr(enStripe(una, [[300]]), enStripe(dos, [[200], [100]]))
      const nada = [
        enStripe(una, [[300, 'CANCELED']], 0),
        enStripe(
          dos,
          [
            [200, 'CANCELED'],
            [100, 'FAILED'],
          ],
          0,
        ),
      ]
      await correr(...nada)
      await correr(...nada)
      expect(await abiertos(una.id)).toEqual([[NO_LLEGO, 300, expect.stringContaining('no llegó: se canceló en Stripe')]])
      expect((await abiertos(dos.id)).map(([c, monto]) => [c, monto]).sort()).toEqual([
        [NO_LLEGO, 100],
        [NO_LLEGO, 200],
      ])
    })

    it('🔴 lo devolvió el día de la cita y nadie ha dicho qué pasó en la caja: «Reembolsado», y su caso sigue abierto en las siguientes vueltas', async () => {
      const pedido = { depositRequestedAt: new Date(Date.now() - 50 * HORA) }
      const [hoy, otroDia] = [
        await pagada({ ...pedido, startsAt: new Date() }),
        await pagada({ ...pedido, startsAt: new Date(Date.now() + 48 * HORA), endsAt: new Date(Date.now() + 49 * HORA) }),
      ]
      const stripe = [enStripe(hoy, [[300]]), enStripe(otroDia, [[300]])]
      expect(await correr(...stripe)).toBe(2)
      await correr(...stripe)
      await correr(...stripe)
      expect(await leer(hoy.id)).toMatchObject({ depositStatus: 'REFUNDED' })
      expect(await abiertos(hoy.id)).toEqual([[DEVOLVIO, 300, expect.stringContaining('nadie dijo qué pasó en la caja')]])
      expect((await abiertos(hoy.id))[0][2]).not.toMatch(/faltan/)
      expect(await casos(otroDia.id)).toHaveLength(0)
    })

    it('🔴 el banco la rebotó y el dueño la repitió bien: el caso «no llegó» se cierra solo', async () => {
      const r = await pagada()
      await correr(enStripe(r, [[300]]))
      await correr(enStripe(r, [[300, 'FAILED']], 0))
      expect(await casos(r.id)).toEqual([expect.objectContaining({ resolvedAt: null })])
      await correr(
        enStripe(
          r,
          [
            [300, 'PENDING'],
            [300, 'FAILED'],
          ],
          300,
        ),
      )
      expect(await casos(r.id)).toEqual([expect.objectContaining({ resolvedAt: null })])
      await correr(enStripe(r, [[300], [300, 'FAILED']], 300))
      expect(await casos(r.id)).toEqual([expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })])
    })

    it('devolvió una parte y después Avoqado devolvió el resto: el caso se cierra solo', async () => {
      const r = await pagada()
      await correr(enStripe(r, [[100]]))
      await prisma.reservation.update({
        where: { id: r.id },
        data: {
          status: 'CANCELLED',
          ...devolucionPedida(),
          depositStatus: 'REFUNDED',
          refundStatus: 'SUCCEEDED',
          depositRefundedAt: new Date(),
        },
      })
      expect(await correr(enStripe(r, [[200], [100]]))).toBe(0)
      expect(await casos(r.id)).toEqual([expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })])
    })
  })

  describe('junto con lo que decide el personal (hz:0e9fdf20:D4)', () => {
    const DIA = 24 * HORA
    const hace = (ms: number) => new Date(Date.now() - ms)
    const TERMINO = { startsAt: hace(3 * DIA + 3 * HORA), endsAt: hace(3 * DIA + 2 * HORA), depositPaidAt: hace(5 * DIA) }
    const NO_VINO = { ...TERMINO, status: 'NO_SHOW', noShowAt: hace(3 * DIA + 2 * HORA) } as const
    const CANCELADA = { ...TERMINO, status: 'CANCELLED', cancelledAt: hace(3 * DIA + 2 * HORA) } as const
    const EMPEZADA = { startsAt: hace(HORA), endsAt: hace(0) }
    const DEL_PERSONAL = { depositRequestedAt: hace(50 * HORA) }

    it.each<[string, Extra]>([
      ['«No asistió»', NO_VINO],
      ['«Cancelada» ya empezada', CANCELADA],
      ['«Cancelada» antes de empezar', { ...CANCELADA, cancelledAt: hace(4 * DIA) }],
      ['«No asistió», del personal', { ...NO_VINO, ...DEL_PERSONAL }],
    ])(
      '🔴 %s sin decidir: devolverlo ya es la decisión. Deja de preguntar, su caso se cierra solo y no nace otro',
      async (_caso, extra) => {
        const r = await pagada(extra)
        const cita = { venueId: venueId!, reservationId: r.id }
        expect((await depositDecisionDe(r))?.options).toEqual(expect.arrayContaining(['REFUND', 'KEEP']))
        await abrirCasosDeAnticiposSinRespuesta()
        expect(await casos(r.id)).toEqual([expect.objectContaining({ category: CATEGORIA_ANTICIPO_SIN_RESPUESTA, resolvedAt: null })])

        expect(await correr(enStripe(r, [[300]]))).toBe(1)
        const quedo = await leer(r.id)
        expect(quedo).toMatchObject({ status: r.status, depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
        expect(await depositoSinDecidir(prisma, cita)).toBe(false)
        expect(await depositDecisionDe(quedo)).toBeNull()
        await abrirCasosDeAnticiposSinRespuesta()
        expect(await casos(r.id)).toEqual([
          expect.objectContaining({ category: CATEGORIA_ANTICIPO_SIN_RESPUESTA, resolvedBy: 'SYSTEM', resolvedAt: expect.any(Date) }),
        ])
      },
    )

    it.each<[string, Extra]>([
      ['«No asistió»', NO_VINO],
      ['«Cancelada»', CANCELADA],
    ])('%s y el negocio ya se lo había quedado: «Reembolsado», y ya no ofrece devolverlo', async (_caso, extra) => {
      const r = await pagada({ ...extra, depositStatus: 'FORFEITED' })
      expect(sigueParaDevolver(r)).toBe(true)
      expect(await correr(enStripe(r, [[300]]))).toBe(1)
      const quedo = await leer(r.id)
      expect(quedo).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
      expect([sigueParaDevolver(quedo), await depositDecisionDe(quedo), await casos(r.id)]).toEqual([false, null, []])
    })

    const PAGO_TODO = cobroAceptadoDe({
      total: new Prisma.Decimal(300),
      hoy: new Prisma.Decimal(300),
      enLaCita: new Prisma.Decimal(0),
      precioVariable: false,
    }) as unknown as Prisma.InputJsonObject
    it.each<[string, Extra, boolean]>([
      ['Confirmada, hoy antes de su hora: todavía no hay nada que preguntar', {}, false],
      ['Confirmada, hoy antes de su hora, del personal', DEL_PERSONAL, false],
      ['Confirmada y ya empezó', EMPEZADA, true],
      ['Confirmada y ya empezó, del personal', { ...EMPEZADA, ...DEL_PERSONAL }, true],
      ['Confirmada y ya empezó, pagó todo: no debía nada en la caja', { ...EMPEZADA, cobroAceptado: PAGO_TODO }, false],
      ['«Llegó» antes de su hora, sin su cuenta', { status: 'CHECKED_IN', checkedInAt: hace(0) }, true],
      ['«Llegó» antes de su hora, sin su cuenta, del personal', { ...DEL_PERSONAL, status: 'CHECKED_IN', checkedInAt: hace(0) }, true],
      ['Terminada sin su cuenta', { ...EMPEZADA, status: 'COMPLETED', checkedInAt: hace(HORA) }, true],
    ])('🔴 nadie dijo qué pasó en la caja · %s', async (_caso, extra, quedaSuCaso) => {
      const r = await pagada(extra)
      const stripe = enStripe(r, [[300]])
      expect(await correr(stripe)).toBe(1)
      await correr(stripe)
      expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED' })
      const suyos = (await casos(r.id)).map(c => [c.category, c.resolvedAt, (c.expectedState as { motivo: string }).motivo])
      expect(suyos).toEqual(
        quedaSuCaso ? [[CATEGORIA_DEVUELTO_POR_FUERA, null, expect.stringContaining('nadie dijo qué pasó en la caja')]] : [],
      )
    })

    describe('a la vez que RECEPCIÓN decide', () => {
      const decidir = { REFUND: devolverAnticipo, KEEP: quedarseConElDeposito }
      beforeEach(() => {
        provider.listRefunds.mockReset().mockResolvedValue([])
        // El negocio ya devolvió ese cobro: Stripe no lo devuelve dos veces.
        provider.refund.mockReset().mockRejectedValue(Object.assign(new Error('already refunded'), { code: 'charge_already_refunded' }))
      })

      it.each(['REFUND', 'KEEP'] as const)('🔴 RECEPCIÓN escribe primero (%s) y la tarea la espera: no la pisa', async decision => {
        const r = await pagada(NO_VINO)
        let tarea: Promise<number> | undefined
        await prisma.$transaction(
          async tx => {
            await decidirDeposito(tx, { venueId: venueId!, reservationId: r.id, decision })
            tarea = correr(enStripe(r, [[300]]))
            await esperarQueEspere()
          },
          { timeout: 20_000 },
        )
        if (decision === 'REFUND') {
          // Pedida por RECEPCIÓN: la termina su dueño, que encuentra en Stripe la que ya hizo el negocio.
          expect(await tarea).toBe(0)
          expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: 'PENDING' })
          await devolverDepositoPedido(r.id, venueId!)
          expect(provider.refund).toHaveBeenCalledTimes(1)
        } else {
          // Se lo quedaba, pero el dinero ya regresó: manda lo que pasó.
          expect(await tarea).toBe(1)
          expect(provider.refund).not.toHaveBeenCalled()
        }
        expect(await leer(r.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
        expect(await casos(r.id)).toEqual([])
      })

      it.each(['REFUND', 'KEEP'] as const)(
        '🔴 la tarea escribe primero y RECEPCIÓN (%s) la espera: ni la pisa ni manda otra',
        async decision => {
          const r = await pagada(NO_VINO)
          // Un caso abierto que la tarea cierra DESPUÉS de escribir la cita: con él tomado, se queda a medias.
          const { id: suCaso } = await prisma.moneyAnomaly.create({
            data: {
              category: CATEGORIA_DEVOLUCION_RECHAZADA,
              stripeEventId: llaveDeDevolucionRechazada(r.id),
              reservationId: r.id,
              venueId,
              expectedState: {},
              observedState: {},
            },
          })
          let tarea: Promise<number> | undefined
          let recepcion: Promise<unknown> | undefined
          await prisma.$transaction(
            async tx => {
              await tx.$queryRaw`SELECT id FROM "MoneyAnomaly" WHERE id = ${suCaso} FOR UPDATE`
              tarea = correr(enStripe(r, [[300]]))
              await esperarQueEspere('MoneyAnomaly')
              recepcion = decidir[decision]({ venueId: venueId!, reservationId: r.id, staffId: staffId! }).catch(e => e)
              await esperarQueEspere('Reservation')
            },
            { timeout: 25_000 },
          )
          expect(await tarea).toBe(1)
          expect(await recepcion).toMatchObject({ code: 'DEPOSIT_ALREADY_REFUNDED' })
          expect(provider.refund).not.toHaveBeenCalled()
          expect(await leer(r.id)).toMatchObject({
            depositStatus: 'REFUNDED',
            refundStatus: 'SUCCEEDED',
            refundProcessorRef: `re_${r.depositProcessorRef}_0`,
          })
          expect(await casos(r.id)).toEqual([expect.objectContaining({ id: suCaso, resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })])
        },
      )
    })
  })

  it('un pedido en línea u otro cobro de la misma cuenta no mueve ninguna cita, y una cuenta que no contesta no tumba la vuelta', async () => {
    const r = await pagada()
    expect(await correr(enStripe({ ...r, depositProcessorRef: 'pi_de_un_pedido' } as Cita, [[300]]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    provider.listAccountRefunds.mockRejectedValue(new Error('Stripe no contestó'))
    await expect(registrarDevolucionesPorFuera()).resolves.toBe(0)
  })
})
