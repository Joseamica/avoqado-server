/**
 * hz:f0195707:D1: el POS (tablet y PC) registra el referido DESPUÉS de cobrar. La cuenta ya está pagada y su `onOrderPaid` ya corrió sin
 * encontrar a nadie, así que la captura tiene que calificarlo ella misma, una sola vez.
 */
import { Prisma, PaymentStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { activateReferralProgram } from '@/services/referrals/referralProgram.service'
import { captureReferral } from '@/services/referrals/referralCapture.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import { cleanupReferralFixtureData, ReferralFixtureIds, teardownReferralFixture } from '../../__helpers__/referral-fixture-cleanup'

jest.setTimeout(60000)

describe('hz:f0195707:D1 · el referido que se registra después de cobrar', () => {
  const fixture: ReferralFixtureIds = { venueId: undefined, organizationId: undefined, staffIds: [] }
  const llave = `${process.pid}-${Date.now()}`
  const CODIGO = 'TESTSMOKE-TRASCOBRO'
  let venueId: string
  let quienRecomendo: string
  let n = 0

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: { name: `Tras cobro ${llave}`, slug: `tras-cobro-${llave}`, email: `tras-cobro-${llave}@example.test`, phone: '5500000000' },
    })
    fixture.organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { organizationId: organization.id, name: `Tras cobro ${llave}`, slug: `tras-cobro-${llave}` },
    })
    fixture.venueId = venueId = venue.id
  })

  beforeEach(async () => {
    // Las devoluciones primero: el pago retiene a su orden.
    await prisma.payment.deleteMany({ where: { venueId } })
    await cleanupReferralFixtureData(prisma, venueId)
    await activateReferralProgram({
      venueId,
      newCustomerDiscountPercent: 10,
      tier1ReferralsRequired: 1,
      tier2ReferralsRequired: 50,
      tier3ReferralsRequired: 100,
      tiers: [
        { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 },
        { tierLevel: 2, rewardType: 'PERCENT_COUPON', rewardPercent: 20 },
        { tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 25 },
      ],
      rewardCouponExpiryDays: 90,
      codePrefix: 'TESTSMOKE',
    })
    const recomienda = await prisma.customer.create({
      data: { venueId, firstName: 'Quien', lastName: 'Recomienda', phone: '5599999100', referralCode: CODIGO },
    })
    quienRecomendo = recomienda.id
  })

  afterAll(async () => {
    if (venueId) await prisma.payment.deleteMany({ where: { venueId } })
    await teardownReferralFixture(prisma, fixture)
  })

  /** Una clienta nueva con su venta de $500 en el estado de pago que se pida. */
  async function venta(paymentStatus: PaymentStatus, pagado = 0) {
    n += 1
    const clienta = await prisma.customer.create({
      data: { venueId, firstName: 'Clienta', lastName: `Nueva ${n}`, phone: `5599999${200 + n}` },
    })
    const orden = await prisma.order.create({
      data: {
        venueId,
        customerId: clienta.id,
        orderNumber: `TEST-REF-TRAS-${llave}-${n}`,
        status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
        paymentStatus,
        subtotal: 500,
        taxAmount: 0,
        total: 500,
        paidAmount: pagado,
        remainingBalance: 500 - pagado,
        discountAmount: 0,
        tipAmount: 0,
      },
    })
    return { clienta: clienta.id, orden: orden.id }
  }

  /** Lo que hace el cobro que cierra la cuenta: confirma el PAID y después corre el gancho. */
  async function cobrar(orden: string) {
    await prisma.order.update({
      where: { id: orden },
      data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 500, remainingBalance: 0 },
    })
    await onOrderPaid({ orderId: orden, venueId })
  }

  const capturar = (v: { clienta: string; orden: string }) =>
    captureReferral({ venueId, referralCode: CODIGO, newCustomerId: v.clienta, capturedByStaffVenueId: '', intendedOrderId: v.orden })

  const referidosDe = (orden: string) => prisma.referral.findMany({ where: { venueId, qualifyingOrderId: orden } })

  /** Lo que ganó quien recomendó: su contador y sus premios (el registro, el descuento y el cupón). */
  async function loGanado() {
    const { referralCount, referralTier } = await prisma.customer.findUniqueOrThrow({ where: { id: quienRecomendo } })
    const premios = await prisma.referralRewardGrant.count({ where: { venueId, customerId: quienRecomendo } })
    const cupones = await prisma.couponCode.count({ where: { discount: { venueId, source: 'REFERRAL_TIER' } } })
    return { referralCount, referralTier, premios, cupones }
  }
  const UN_PREMIO = { referralCount: 1, referralTier: 'TIER_1', premios: 1, cupones: 1 }
  const NADA = { referralCount: 0, referralTier: null, premios: 0, cupones: 0 }

  it('la cuenta ya está pagada al registrar ⇒ califica y quien recomendó suma uno y recibe su premio', async () => {
    const v = await venta('PENDING')
    await cobrar(v.orden) // el gancho corre sin referido, como hoy en la tablet
    expect(await loGanado()).toEqual(NADA)

    await capturar(v)

    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'QUALIFIED', qualifiedAt: expect.any(Date) })])
    expect(await loGanado()).toEqual(UN_PREMIO)
  })

  it('la cuenta sigue sin pagar ⇒ queda pendiente y califica al pagarse, como hoy', async () => {
    const v = await venta('PENDING')
    await capturar(v)
    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'PENDING' })])
    expect(await loGanado()).toEqual(NADA)

    await cobrar(v.orden)
    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'QUALIFIED' })])
    expect(await loGanado()).toEqual(UN_PREMIO)
  })

  it('cobro en partes: con un abono queda pendiente; al completarse califica', async () => {
    const v = await venta('PARTIAL', 200)
    await capturar(v)
    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'PENDING' })])
    expect(await loGanado()).toEqual(NADA)

    await cobrar(v.orden)
    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'QUALIFIED' })])
    expect(await loGanado()).toEqual(UN_PREMIO)
  })

  it('registrar dos veces la misma venta no duplica el referido ni suma otra vez', async () => {
    const v = await venta('PAID', 500)
    await capturar(v)
    expect(await loGanado()).toEqual(UN_PREMIO)
    // El controlador lo contesta como 409 ORDER_ALREADY_CAPTURED.
    await expect(capturar(v)).rejects.toMatchObject({ code: 'P2002' })
    await onOrderPaid({ orderId: v.orden, venueId }) // y el efecto durable del cobro que llega tarde

    expect(await referidosDe(v.orden)).toHaveLength(1)
    expect(await loGanado()).toEqual(UN_PREMIO)
  })

  it('la venta ya se devolvió completa (sigue PAID con su devolución) ⇒ se anula y no premia', async () => {
    const v = await venta('PAID', 500)
    await prisma.payment.create({
      data: {
        venueId,
        orderId: v.orden,
        amount: new Prisma.Decimal(-500),
        tipAmount: 0,
        method: 'CASH',
        type: 'REFUND',
        status: 'COMPLETED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -500,
      },
    })
    await capturar(v)
    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'VOID', voidReason: 'ORDER_REFUNDED' })])
    expect(await loGanado()).toEqual(NADA)
  })

  it('la venta ya quedó REFUNDED ⇒ tampoco premia', async () => {
    const v = await venta('REFUNDED', 500)
    await capturar(v)
    expect((await referidosDe(v.orden)).map(r => r.status)).not.toContain('QUALIFIED')
    expect(await loGanado()).toEqual(NADA)
  })

  it('la cuenta se paga MIENTRAS se registra: la captura lo ve al terminar y califica', async () => {
    const v = await venta('PENDING')
    let tomada!: () => void
    let soltar!: () => void
    const candadoTomado = new Promise<void>(r => (tomada = r))
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    // Otra operación tiene la ficha de la clienta: la captura ya empezó (con la cuenta sin pagar) y espera aquí.
    const otra = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${v.clienta}))`
        tomada()
        await puedeTerminar
      },
      { timeout: 20000 },
    )
    await candadoTomado
    const captura = capturar(v)
    await new Promise(r => setTimeout(r, 400))
    expect(await referidosDe(v.orden)).toHaveLength(0) // de verdad sigue esperando

    await cobrar(v.orden) // el gancho del cobro corre completo sin encontrar referido
    soltar()
    await otra
    await captura

    expect(await referidosDe(v.orden)).toEqual([expect.objectContaining({ status: 'QUALIFIED' })])
    expect(await loGanado()).toEqual(UN_PREMIO)
  })

  it('cobro y registro a la vez, 12 ventas: cada una cuenta exactamente una vez y el premio sale una', async () => {
    const ventas = []
    for (let i = 0; i < 12; i++) ventas.push(await venta('PENDING'))
    for (const v of ventas) await Promise.all([cobrar(v.orden), capturar(v)])

    const referidos = await prisma.referral.findMany({ where: { venueId } })
    expect(referidos).toHaveLength(12)
    expect(referidos.every(r => r.status === 'QUALIFIED')).toBe(true)
    expect(await loGanado()).toEqual({ ...UN_PREMIO, referralCount: 12 })
  })
})
