/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 16: puntos y sellos en una cuenta con paquete (diseño §3.3).
 *
 * El paquete no dio puntos ni sellos, así que: una devolución por importe no los quita (no se sabe qué se devolvió), la que sólo nombra
 * el paquete («Devolver paquete») tampoco, y la que nombra lo demás sí, como hoy. La que no cuenta vale 0 en el acumulado de la reversa
 * y en la lealtad que llega tarde. Las devoluciones (panel, puerta y terminal), la reversa directa y el trabajador de efectos son los de
 * verdad; sólo se simula el plan. Una cuenta sin paquete queda exactamente como hoy.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { PaymentEffectsJob } from '@/jobs/payment-effects.job'
import { issueRefund, type IssueRefundInput } from '@/services/dashboard/refund.dashboard.service'
import { describeSaleStamp, otorgarLealtadRespetandoReembolsos } from '@/services/shared/loyaltyOnLateCustomer'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import type { PaymentEffectClaim } from '@/services/tpv/paymentEffects.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import * as sellos from '@/services/wallet/stampLedger.service'
import { abrirTurno } from '../dashboard/sembrarCobroParaReembolso'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.setTimeout(120_000)

const D = (n: number) => new Prisma.Decimal(n)

let venueId = ''
let staffId = ''
let organizationId = ''
let packId = ''
let shakeId = ''
let reversaDirecta: jest.SpyInstance

beforeAll(async () => {
  ;({ venueId, staffId, organizationId } = await crearNegocioDePrueba('d18-lealtad'))
  await abrirTurno(venueId, staffId)
  await prisma.loyaltyConfig.create({
    data: { venueId, active: true, pointsPerDollar: 1, pointsPerVisit: 0, stampsEnabled: true, stampsRequired: 100, maxStampsPerDay: 0 },
  })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${cuid()}` } })
  const producto = (name: string, price: number, extra: object = {}) =>
    prisma.product.create({ data: { venueId, sku: cuid(), name, categoryId: categoria.id, price: D(price), ...extra } })
  shakeId = (await producto('Shake', 100)).id
  const yoga = await producto('Yoga', 200, { type: 'CLASS' })
  packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga.id, quantity: 10 }] } },
    })
  ).id
  // La llamada directa de la devolución corre sin `await`: se espía (sin cambiarla) para esperarla.
  reversaDirecta = jest.spyOn(sellos, 'reverseStampForOrder')
})

afterEach(() => reversaDirecta.mockClear())

afterAll(async () => {
  reversaDirecta?.mockRestore()
  const step = (fn: () => Promise<unknown>) => fn().catch(error => console.warn('paqueteEnElFolio.lealtad: limpieza', String(error)))
  if (venueId) {
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.folioPackNotice.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId } } }))
    await step(() => prisma.stampEvent.deleteMany({ where: { venueId } }))
    await step(() => prisma.stampCard.deleteMany({ where: { venueId } }))
    await step(() => prisma.transactionCost.deleteMany({ where: { payment: { venueId } } }))
    await step(() => limpiarNegocioDePrueba(venueId))
    await step(() => prisma.shift.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.loyaltyConfig.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    await step(() => prisma.organization.deleteMany({ where: { id: organizationId } }))
  }
  await prisma.$disconnect()
})

/** Una cuenta pagada de Ana: `shakes` de $100 (o gratis) y, salvo `paquete: false`, un paquete de $1,000 ya entregado. */
async function cuenta(o: { shakes?: number; paquete?: boolean; shakeGratis?: boolean } = {}) {
  const conPaquete = o.paquete !== false
  const shakes = o.shakes ?? 1
  const total = (o.shakeGratis ? 0 : shakes * 100) + (conPaquete ? 1000 : 0)
  const ana = await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Prueba' } })
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      type: 'TAKEOUT',
      customerId: ana.id,
      createdById: staffId,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: D(total),
      taxAmount: D(0),
      total: D(total),
      paidAmount: D(total),
      remainingBalance: D(0),
      loyaltyEligibleAt: new Date(),
      orderCustomers: { create: { customerId: ana.id, isPrimary: true } },
    },
  })
  const renglon = (data: object) =>
    prisma.orderItem.create({
      data: { orderId: orden.id, quantity: 1, taxAmount: D(0), ...data } as Prisma.OrderItemUncheckedCreateInput,
    })
  const deShake: string[] = []
  for (let i = 0; i < shakes; i++)
    deShake.push(
      (
        await renglon({
          productId: shakeId,
          productName: 'Shake',
          unitPrice: D(100),
          total: D(100),
          discountAmount: D(o.shakeGratis ? 100 : 0),
          sequence: i,
        })
      ).id,
    )
  let paquete = ''
  if (conPaquete) {
    paquete = (await renglon({ productName: '10 clases', unitPrice: D(1000), total: D(1000), sequence: shakes, creditPackId: packId })).id
    await prisma.creditPackPurchase.create({
      data: { venueId, customerId: ana.id, creditPackId: packId, amountPaid: D(1000), orderItemId: paquete, status: 'ACTIVE' },
    })
  }
  const cobro = await prisma.payment.create({
    data: {
      venueId,
      orderId: orden.id,
      amount: D(total),
      tipAmount: D(0),
      netAmount: D(total),
      feeAmount: D(0),
      feePercentage: D(0),
      method: 'CASH',
      source: 'POS',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      type: 'REGULAR',
      splitType: 'FULLPAYMENT',
      processedById: staffId,
    },
  })
  const lealtad = {
    venueId,
    orderId: orden.id,
    orderTotal: total,
    legacyCustomer: { id: ana.id, firstName: 'Ana', lastName: 'Prueba' },
  }
  return { orderId: orden.id, customerId: ana.id, cobro: cobro.id, shakes: deShake, paquete, lealtad }
}
type Cuenta = Awaited<ReturnType<typeof cuenta>>

/** La misma cuenta, que ya le dio sus puntos y su sello a Ana por el camino del cobro. */
async function cuentaPremiada(o: Parameters<typeof cuenta>[0] = {}) {
  const c = await cuenta(o)
  expect((await awardLoyaltyForPaidOrder(c.lealtad)).complete).toBe(true)
  expect(await premios(c)).toEqual({ puntos: (o.shakes ?? 1) * 100, sellos: 1 })
  return c
}

/** Lo que Ana tiene hoy: su saldo de puntos y los sellos de su cartilla. */
async function premios(c: Cuenta) {
  const { loyaltyPoints } = await prisma.customer.findUniqueOrThrow({ where: { id: c.customerId }, select: { loyaltyPoints: true } })
  const cartillas = await prisma.stampCard.aggregate({ where: { venueId, customerId: c.customerId }, _sum: { stampsEarned: true } })
  return { puntos: loyaltyPoints, sellos: cartillas._sum.stampsEarned ?? 0 }
}

const panel = (c: Cuenta, input: Partial<IssueRefundInput>) =>
  issueRefund({ venueId, paymentId: c.cobro, reason: 'RETURNED_GOODS', staffId, ...input } as IssueRefundInput)

/** «Devolver paquete», como lo arma la puerta: su asiento nombra sólo el renglón del paquete. */
const puerta = async (c: Cuenta, amountCents: number) =>
  panel(c, {
    paquete: {
      orderItemId: c.paquete,
      amountCents,
      devolucionesDelFolioVistas: (
        await prisma.payment.findMany({ where: { orderId: c.orderId, type: 'REFUND' }, select: { id: true }, take: 10 })
      ).map(p => p.id),
      bajoCandado: async (tx: Prisma.TransactionClient) => {
        await tx.creditPackPurchase.updateMany({ where: { venueId, orderItemId: c.paquete }, data: { status: 'REFUNDED' } })
      },
    },
  })

/** La terminal ya devolvió a la tarjeta y avisa: siempre por importe. */
const terminal = (c: Cuenta, cents: number) =>
  recordRefund(
    venueId,
    {
      venueId,
      originalPaymentId: c.cobro,
      amount: cents,
      reason: 'CUSTOMER_REQUEST',
      authorizationNumber: 'AUT-1',
      referenceNumber: `REF-${cuid()}`,
      isPartialRefund: true,
      currency: 'MXN',
    } as Parameters<typeof recordRefund>[1],
    staffId,
  )

/** Espera la llamada directa y corre los efectos de ESTA devolución (puntos y sello) con el trabajador de producción. */
async function terminaLaReversa(refundPaymentId: string) {
  for (let i = 0; i < 100 && reversaDirecta.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 20))
  expect(reversaDirecta).toHaveBeenCalled()
  await Promise.all(reversaDirecta.mock.results.map(r => r.value))
  for (const kind of ['LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL']) {
    const fila = await prisma.paymentEffect.findFirstOrThrow({ where: { venueId, paymentId: refundPaymentId, kind } })
    const claimToken = cuid()
    const leaseUntil = new Date(Date.now() + 120_000)
    await prisma.paymentEffect.update({
      where: { id: fila.id },
      data: { status: 'PROCESSING', claimToken, leaseUntil, attempts: { increment: 1 } },
    })
    const claim = { ...fila, claimToken, leaseUntil, attempts: fila.attempts + 1 } as PaymentEffectClaim
    const job = new PaymentEffectsJob({ cron: { start: jest.fn(), stop: jest.fn() }, claim: async () => [claim] })
    expect(await job.runNow()).toEqual({ applied: 1, failed: 0, skipped: 0 })
  }
}

describe('hz:433063d4:D18 · puntos y sellos ya otorgados · Postgres real', () => {
  it('cuenta con paquete: $100 por importe no quita puntos ni sellos; por el renglón del shake sí', async () => {
    const porImporte = await cuentaPremiada()
    await terminaLaReversa((await panel(porImporte, { amount: 10000 })).refundId)
    expect(await premios(porImporte)).toEqual({ puntos: 100, sellos: 1 })
    expect(await prisma.loyaltyTransaction.count({ where: { orderId: porImporte.orderId, type: 'ADJUST' } })).toBe(0)
    expect(await prisma.stampEvent.count({ where: { orderId: porImporte.orderId, type: 'REVERSAL' } })).toBe(0)

    reversaDirecta.mockClear()
    const porRenglon = await cuentaPremiada()
    await terminaLaReversa((await panel(porRenglon, { items: [{ orderItemId: porRenglon.shakes[0] }] })).refundId)
    expect(await premios(porRenglon)).toEqual({ puntos: 0, sellos: 0 })
  })

  it('la terminal devuelve $100 por importe: Ana conserva sus puntos y su sello', async () => {
    const c = await cuentaPremiada()
    await terminaLaReversa((await terminal(c, 10000)).id)
    expect(await premios(c)).toEqual({ puntos: 100, sellos: 1 })
  })

  it('«Devolver paquete» de $1,000 no borra los puntos del shake ni su sello', async () => {
    const c = await cuentaPremiada()
    await terminaLaReversa((await puerta(c, 100000)).refundId)
    expect(await premios(c)).toEqual({ puntos: 100, sellos: 1 })
  })

  it('la que no cuenta vale 0 en el acumulado: $50 por importe, el paquete y luego un shake de dos → sólo los puntos de ese shake', async () => {
    const c = await cuentaPremiada({ shakes: 2 })
    await terminaLaReversa((await panel(c, { amount: 5000 })).refundId)
    reversaDirecta.mockClear()
    await terminaLaReversa((await puerta(c, 100000)).refundId)
    expect(await premios(c)).toEqual({ puntos: 200, sellos: 1 })

    reversaDirecta.mockClear()
    await terminaLaReversa((await panel(c, { items: [{ orderItemId: c.shakes[0] }] })).refundId)
    // Con los $50 o el paquete en el acumulado se irían más de 100. El sello se va completo, como en cualquier venta.
    expect(await premios(c)).toEqual({ puntos: 100, sellos: 0 })
    const reversas = await prisma.loyaltyTransaction.findMany({ where: { orderId: c.orderId, type: 'ADJUST' }, take: 10 })
    expect(reversas.map(r => r.points)).toEqual([-100])
  })

  it('una cuenta sin paquete, como hoy: por importe quita puntos y sello', async () => {
    const c = await cuentaPremiada({ shakes: 2, paquete: false })
    await terminaLaReversa((await panel(c, { amount: 5000 })).refundId)
    expect(await premios(c)).toEqual({ puntos: 150, sellos: 0 })
  })
})

describe('hz:433063d4:D18 · una promoción «×2 en el shake» con un paquete en la misma venta · Postres real', () => {
  beforeAll(() =>
    prisma.loyaltyPromotion.create({
      data: {
        venueId,
        name: 'Shake ×2',
        kind: 'MULTIPLY',
        multiplier: 2,
        startsAt: new Date('2026-01-01T00:00:00Z'),
        productIds: [shakeId],
      },
    }),
  )
  // Las demás pruebas de la suite son sin promoción.
  afterAll(async () => {
    await prisma.loyaltyPromotion.deleteMany({ where: { venueId } })
  })

  it.each([{ paquete: true }, { paquete: false }])(
    'paquete: $paquete → un shake de $100 gana 200 puntos y dos sellos; dos, 400; y al devolver uno por su renglón se va lo suyo',
    async ({ paquete }) => {
      const uno = await cuenta({ paquete })
      expect((await awardLoyaltyForPaidOrder(uno.lealtad)).complete).toBe(true)
      expect(await premios(uno)).toEqual({ puntos: 200, sellos: 2 })
      await terminaLaReversa((await panel(uno, { items: [{ orderItemId: uno.shakes[0] }] })).refundId)
      expect(await premios(uno)).toEqual({ puntos: 0, sellos: 0 })

      const dos = await cuenta({ shakes: 2, paquete })
      expect((await awardLoyaltyForPaidOrder(dos.lealtad)).complete).toBe(true)
      expect(await premios(dos)).toEqual({ puntos: 400, sellos: 2 })
      if (paquete) {
        reversaDirecta.mockClear()
        await terminaLaReversa((await puerta(dos, 100000)).refundId)
        expect(await premios(dos)).toEqual({ puntos: 400, sellos: 2 })
      }
      reversaDirecta.mockClear()
      await terminaLaReversa((await panel(dos, { items: [{ orderItemId: dos.shakes[0] }] })).refundId)
      expect(await premios(dos)).toEqual({ puntos: 200, sellos: 0 })
    },
  )
})

describe('hz:433063d4:D18 · la lealtad que llega después de la devolución · Postgres real', () => {
  it.each([
    { caso: 'por importe', devolver: (c: Cuenta) => panel(c, { amount: 10000 }) },
    { caso: 'sólo el paquete (la puerta)', devolver: (c: Cuenta) => puerta(c, 100000) },
  ])('cuenta con paquete y devolución $caso → gana los puntos del shake y su sello, y nada se los quita después', async ({ devolver }) => {
    const c = await cuenta()
    const { refundId } = await devolver(c)
    expect((await describeSaleStamp({ venueId, orderId: c.orderId, customerId: c.customerId })).reason).not.toBe('NOT_PAID')

    expect(await otorgarLealtadRespetandoReembolsos(c.lealtad)).toMatchObject({
      complete: true,
      reembolsada: false,
      otorgado: { sello: true, puntos: true },
    })
    expect(await premios(c)).toEqual({ puntos: 100, sellos: 1 })
    // El efecto de la devolución corre al final, y una segunda vuelta del reconciliador tampoco los toca.
    await terminaLaReversa(refundId)
    expect(await otorgarLealtadRespetandoReembolsos(c.lealtad)).toMatchObject({ complete: true, reembolsada: false })
    expect(await premios(c)).toEqual({ puntos: 100, sellos: 1 })
  })

  it('shake gratis y paquete pagado → no gana nada, tampoco tarde; «Devolver paquete» no tiene qué quitar', async () => {
    const c = await cuenta({ shakeGratis: true })
    expect((await awardLoyaltyForPaidOrder(c.lealtad)).complete).toBe(true)
    expect(await premios(c)).toEqual({ puntos: 0, sellos: 0 })
    await terminaLaReversa((await puerta(c, 100000)).refundId)
    expect(await premios(c)).toEqual({ puntos: 0, sellos: 0 })

    const tarde = await cuenta({ shakeGratis: true })
    expect(await otorgarLealtadRespetandoReembolsos(tarde.lealtad)).toMatchObject({ complete: true, reembolsada: false })
    expect(await premios(tarde)).toEqual({ puntos: 0, sellos: 0 })
  })

  it('cuenta con paquete y el shake devuelto por su renglón → no gana nada, como hoy', async () => {
    const c = await cuenta()
    const { refundId } = await panel(c, { items: [{ orderItemId: c.shakes[0] }] })
    expect((await describeSaleStamp({ venueId, orderId: c.orderId, customerId: c.customerId })).reason).toBe('NOT_PAID')
    expect(await otorgarLealtadRespetandoReembolsos(c.lealtad)).toMatchObject({ complete: true, reembolsada: true })
    await terminaLaReversa(refundId)
    expect(await premios(c)).toEqual({ puntos: 0, sellos: 0 })
  })

  it('las guardas finales del otorgamiento (sin el envoltorio): por importe otorga; por el renglón del shake no', async () => {
    const porImporte = await cuenta()
    await panel(porImporte, { amount: 10000 })
    await awardLoyaltyForPaidOrder(porImporte.lealtad)
    expect(await premios(porImporte)).toEqual({ puntos: 100, sellos: 1 })

    const porRenglon = await cuenta()
    await panel(porRenglon, { items: [{ orderItemId: porRenglon.shakes[0] }] })
    await awardLoyaltyForPaidOrder(porRenglon.lealtad)
    expect(await premios(porRenglon)).toEqual({ puntos: 0, sellos: 0 })
  })

  it('una cuenta sin paquete, como hoy: devuelta por importe no gana nada', async () => {
    const c = await cuenta({ shakes: 2, paquete: false })
    await panel(c, { amount: 5000 })
    expect(await otorgarLealtadRespetandoReembolsos(c.lealtad)).toMatchObject({ complete: true, reembolsada: true })
    expect(await premios(c)).toEqual({ puntos: 0, sellos: 0 })
  })
})
