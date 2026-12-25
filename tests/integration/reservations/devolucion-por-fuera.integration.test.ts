/**
 * Integration (REAL DB) — hz:0e9fdf20:D6: el negocio devolvió un depósito desde su PROPIO Stripe. La cita dice «Reembolsado» y la caja cobra
 * completo; si sólo devolvió una parte, o la cuenta ya se lo había descontado, la cita no cambia y nace su caso de dinero.
 *
 * Antes: la cita seguía en «Pagado» y al llegar se le descontaba un dinero que ya se le había regresado. Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { listAccountRefunds: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { checkInReservationAndOpenOrder, undoCheckInConSello, type CheckInActor } from '@/services/reservation/checkIn.service'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { registrarDevolucionesPorFuera, CATEGORIA_DEVUELTO_POR_FUERA } from '@/services/payments/devolucionesPorFuera'
import { CATEGORIA_DEVOLUCION_RECHAZADA, llaveDeDevolucionRechazada } from '@/services/moneyCases/depositosRechazados'
import { devolucionPedida } from '@/services/payments/devolucionDelDeposito'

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

  /** Lo que Stripe contesta de un cobro de $300: `partes` en pesos; `devuelto` es lo que dice el cargo (cuenta también lo pendiente). */
  const enStripe = (r: Cita, partes: Array<[number, string?]>, devuelto = partes.reduce((s, [n]) => s + n, 0)) =>
    partes.map(([pesos, status = 'SUCCEEDED'], i) => ({
      refundId: `re_${r.depositProcessorRef}_${i}`,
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

  it('🔴 la llegada y la vuelta a la vez: o la cuenta nace sin descuento, o queda su caso; nunca las dos cosas ni ninguna', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await pagada()
      await Promise.all([llegada(r.id), correr(enStripe(r, [[300]]))])
      const descontado = (await pagosDeSusCuentas(r.id)).length
      const { depositStatus } = await leer(r.id)
      expect({ descontado, depositStatus, casos: (await casos(r.id)).length }).toEqual(
        descontado ? { descontado: 1, depositStatus: 'PAID', casos: 1 } : { descontado: 0, depositStatus: 'REFUNDED', casos: 0 },
      )
    }
  })

  it('un pedido en línea u otro cobro de la misma cuenta no mueve ninguna cita, y una cuenta que no contesta no tumba la vuelta', async () => {
    const r = await pagada()
    expect(await correr(enStripe({ ...r, depositProcessorRef: 'pi_de_un_pedido' } as Cita, [[300]]))).toBe(0)
    expect(await leer(r.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: null })
    provider.listAccountRefunds.mockRejectedValue(new Error('Stripe no contestó'))
    await expect(registrarDevolucionesPorFuera()).resolves.toBe(0)
  })
})
