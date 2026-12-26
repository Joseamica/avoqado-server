// tests/integration/online-ordering/ligaDeStripe.ts
/**
 * hz:866db0a4:D5: cobros de liga de pago como los deja `finalizePaymentLinkCheckout`, y un Stripe en memoria que se porta como el de verdad:
 * la misma clave repite el mismo reembolso, regresa la comisión en proporción y enseña lo que el negocio devolvió por fuera.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'

type Estado = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED'
export interface Devuelto {
  refundId: string
  pi: string
  amountCents: number
  status: Estado
  failureReason: string | null
  metadata: Record<string, string>
  key: string | null
  cuenta: string
}

export function stripeEnMemoria(run: string) {
  const vivo = (d: Devuelto) => d.status === 'PENDING' || d.status === 'SUCCEEDED'
  const estado = (d: Devuelto) => ({ refundId: d.refundId, status: d.status, amountCents: d.amountCents, failureReason: d.failureReason })
  const s = {
    devueltos: [] as Devuelto[],
    /** Lo que Avoqado cobró de comisión por cobro, y de cuánto fue: Stripe la regresa en proporción. */
    comision: new Map<string, { cargoCents: number; feeCents: number; devueltaCents: number }>(),
    siguiente: 'SUCCEEDED' as Estado,
    /** `perdida`: Stripe lo hizo y la respuesta no llegó. `nunca`: no llegó ni la petición. */
    respuesta: 'llega' as 'llega' | 'perdida' | 'nunca',
    rechaza: null as Error | null,
    /** Al leer el cargo (`getChargeRefunds`). */
    alLeer: null as Error | null,
    /** El negocio lo devuelve desde su propio Stripe. */
    porFuera(pi: string, amountCents: number, metadata: Record<string, string> = {}, status: Estado = 'SUCCEEDED') {
      const d: Devuelto = {
        refundId: `re_fuera_${run}_${s.devueltos.length + 1}`,
        pi,
        amountCents,
        status,
        failureReason: null,
        metadata,
        key: null,
        cuenta: 'acct_itest_A',
      }
      s.devueltos.push(d)
      return d
    },
    rebota(refundId: string, failureReason = 'expired_or_canceled_card') {
      Object.assign(s.devueltos.find(d => d.refundId === refundId)!, { status: 'FAILED', failureReason })
    },
    de: (pi: string) => s.devueltos.filter(d => d.pi === pi),
    /** Los reembolsos de un cobro como los trae la lista de la cuenta (`listAccountRefunds`), sin los que `fuera` ya no enseña. */
    enLaLista: (pi: string, cargoCents = 120_000, fuera: string[] = []) =>
      s
        .de(pi)
        .filter(d => !fuera.includes(d.refundId))
        .map(d => ({
          ...estado(d),
          metadata: d.metadata,
          createdAt: new Date(),
          paymentIntentId: pi,
          chargeAmountCents: cargoCents,
          chargeRefundedCents: s
            .de(pi)
            .filter(vivo)
            .reduce((t, x) => t + x.amountCents, 0),
        })),
  }
  const cuentaDe = (m: any) => m.providerCredentials.connectAccountId as string
  const espias = {
    refund: jest.spyOn(StripeConnectProvider.prototype, 'refund').mockImplementation(async (m: any, p: any) => {
      if (s.rechaza) throw s.rechaza
      if (s.respuesta === 'nunca') throw new Error('socket hang up')
      let d = s.devueltos.find(x => x.key === p.idempotencyKey)
      if (!d) {
        d = {
          refundId: `re_liga_${run}_${s.devueltos.length + 1}`,
          pi: p.paymentIntentId,
          amountCents: p.amount,
          status: s.siguiente,
          failureReason: s.siguiente === 'FAILED' ? 'lost_or_stolen_card' : null,
          metadata: p.metadata,
          key: p.idempotencyKey,
          cuenta: cuentaDe(m),
        }
        s.devueltos.push(d)
        const c = s.comision.get(p.paymentIntentId)
        if (c && p.refundApplicationFee) c.devueltaCents += Math.round((c.feeCents * p.amount) / c.cargoCents)
      }
      if (s.respuesta === 'perdida') throw new Error('socket hang up')
      return { ...estado(d), amount: d.amountCents } as any
    }),
    getRefund: jest
      .spyOn(StripeConnectProvider.prototype, 'getRefund')
      .mockImplementation(async (_m: any, id: string) => estado(s.devueltos.find(d => d.refundId === id)!)),
    listRefunds: jest
      .spyOn(StripeConnectProvider.prototype, 'listRefunds')
      .mockImplementation(async (_m: any, pi: string) => s.de(pi).map(d => ({ ...estado(d), metadata: d.metadata }))),
    getChargeRefunds: jest.spyOn(StripeConnectProvider.prototype, 'getChargeRefunds').mockImplementation(async (_m: any, pi: string) => {
      if (s.alLeer) throw s.alLeer
      return {
        amountRefundedCents: s
          .de(pi)
          .filter(vivo)
          .reduce((t, d) => t + d.amountCents, 0),
        refunds: s.de(pi).map(d => ({ ...estado(d), metadata: d.metadata })),
      }
    }),
    comision: jest
      .spyOn(StripeConnectProvider.prototype, 'getApplicationFeeRefundedCents')
      .mockImplementation(async (_m: any, pi: string) => s.comision.get(pi)?.devueltaCents ?? 0),
  }
  return Object.assign(s, {
    espias,
    normal() {
      Object.assign(s, { siguiente: 'SUCCEEDED', respuesta: 'llega', rechaza: null, alLeer: null })
      for (const e of Object.values(espias)) e.mockClear()
    },
    quitar() {
      for (const e of Object.values(espias)) e.mockRestore()
    },
  })
}
export type StripeEnMemoria = ReturnType<typeof stripeEnMemoria>

const pesos = (cents: number) => new Prisma.Decimal(cents).div(100)

/** Un negocio con dueña, gerente, mesero y su cuenta de Stripe. */
export async function negocioConLigas(run: string, marca: string) {
  const org = await prisma.organization.create({
    data: {
      name: `ITEST liga ${marca}`,
      slug: `itest-liga-org-${marca}-${run}`,
      email: `itest-liga-${marca}-${run}@t.mx`,
      phone: '5550000000',
    },
  })
  const venue = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: `ITEST liga ${marca}`,
      slug: `itest-liga-${marca}-${run}`,
      timezone: 'America/Mexico_City',
      address: 'X',
      city: 'CDMX',
      state: 'CDMX',
      zipCode: '04000',
    },
  })
  const persona = async (role: 'OWNER' | 'MANAGER' | 'WAITER') => {
    const p = await prisma.staff.create({
      data: { email: `itest-liga-${marca}-${role}-${run}@t.mx`, firstName: role, lastName: 'Liga' },
    })
    await prisma.staffVenue.create({ data: { venueId: venue.id, staffId: p.id, role } })
    return p.id
  }
  const [duena, gerente, mesero] = [await persona('OWNER'), await persona('MANAGER'), await persona('WAITER')]
  const provider = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    update: {},
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  const canal = await prisma.ecommerceMerchant.create({
    data: {
      venueId: venue.id,
      businessName: 'ITEST liga',
      contactEmail: `itest-liga-canal-${marca}-${run}@t.mx`,
      publicKey: `pk_test_itest_liga_${marca}_${run}`,
      secretKeyHash: `itest-liga-hash-${marca}-${run}`,
      providerId: provider.id,
      providerCredentials: { connectAccountId: 'acct_itest_A' },
      chargesEnabled: true,
      platformFeeBps: 100,
      sandboxMode: true,
    },
  })
  return { orgId: org.id, venueId: venue.id, duena, gerente, mesero, canalId: canal.id, providerId: provider.id }
}
export type NegocioConLigas = Awaited<ReturnType<typeof negocioConLigas>>

let seq = 0
/** Una liga ya pagada con tarjeta. Sin `items` es de monto (`FAST`); con ellos, de productos (`REGULAR`). Comisión de Avoqado: 1 %. */
export async function ligaPagada(
  n: NegocioConLigas,
  stripe: StripeEnMemoria,
  o: { ventaCents?: number; propinaCents?: number; items?: Array<{ nombre: string; cantidad: number; totalCents: number }> } = {},
  pago: Partial<Prisma.PaymentUncheckedCreateInput> = {},
) {
  const propina = o.propinaCents ?? 0
  const venta = o.items ? o.items.reduce((t, i) => t + i.totalCents, 0) : (o.ventaCents ?? 120_000)
  const fee = Math.round((venta + propina) / 100)
  const pi = `pi_liga_${n.venueId.slice(-6)}_${Date.now()}_${++seq}`
  const order = await prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `PL-${Date.now()}-${seq}`,
      type: 'TAKEOUT',
      source: 'PAYMENT_LINK',
      status: 'COMPLETED',
      completedAt: new Date(),
      subtotal: pesos(venta),
      taxAmount: pesos(0),
      tipAmount: pesos(propina),
      total: pesos(venta + propina),
      paidAmount: pesos(venta + propina),
      remainingBalance: pesos(0),
      paymentStatus: 'PAID',
    },
  })
  const items = []
  for (const i of o.items ?? [])
    items.push(
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productName: i.nombre,
          quantity: i.cantidad,
          unitPrice: pesos(Math.round(i.totalCents / i.cantidad)),
          taxAmount: pesos(0),
          total: pesos(i.totalCents),
        },
      }),
    )
  const payment = await prisma.payment.create({
    data: {
      venueId: n.venueId,
      orderId: order.id,
      ecommerceMerchantId: n.canalId,
      amount: pesos(venta),
      tipAmount: pesos(propina),
      method: 'CREDIT_CARD',
      source: 'WEB',
      status: 'COMPLETED',
      type: o.items ? 'REGULAR' : 'FAST',
      splitType: 'FULLPAYMENT',
      fundsFlow: 'AVOQADO_PROCESSED',
      processor: 'stripe',
      processorId: pi,
      feePercentage: new Prisma.Decimal('0.01'),
      feeAmount: pesos(fee),
      netAmount: pesos(venta + propina - fee),
      maskedPan: '************4242',
      idempotencyKey: pi,
      ...pago,
    },
  })
  stripe.comision.set(pi, { cargoCents: venta + propina, feeCents: fee, devueltaCents: 0 })
  return { orderId: order.id, paymentId: payment.id, pi, items, feeCents: fee }
}
export type Liga = Awaited<ReturnType<typeof ligaPagada>>

/** Sólo lo de esta sucursal. */
export async function borrarNegocioConLigas(n: NegocioConLigas | undefined) {
  if (!n?.venueId) return // sin sucursal no se borra nada: Prisma ignora un filtro undefined y vaciaría las tablas
  const v = { venueId: n.venueId }
  await prisma.onlineOrderCardRefundReversal.deleteMany({ where: v })
  await prisma.onlineOrderCardRefund.deleteMany({ where: v })
  await prisma.exchangeCreditLink.deleteMany({ where: v })
  await prisma.exchange.deleteMany({ where: v })
  await prisma.notification.deleteMany({ where: v })
  await prisma.cashDrawerEvent.deleteMany({ where: v })
  await prisma.cashDrawerSession.deleteMany({ where: v })
  await prisma.moneyAnomaly.deleteMany({ where: v })
  await prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: n.venueId } } })
  await prisma.activityLog.deleteMany({ where: v })
  await prisma.paymentEffect.deleteMany({ where: v })
  await prisma.inventoryPosting.deleteMany({ where: v })
  await prisma.venueTransaction.deleteMany({ where: v })
  await prisma.payment.deleteMany({ where: { ...v, type: 'REFUND' } })
  await prisma.payment.deleteMany({ where: v })
  await prisma.shift.deleteMany({ where: v })
  await prisma.orderItem.deleteMany({ where: { order: v } })
  await prisma.order.deleteMany({ where: v })
  await prisma.ecommerceMerchant.deleteMany({ where: v })
  await prisma.staffVenue.deleteMany({ where: v })
  await prisma.venue.deleteMany({ where: { id: n.venueId } })
  await prisma.staff.deleteMany({ where: { id: { in: [n.duena, n.gerente, n.mesero] } } })
  await prisma.organization.deleteMany({ where: { id: n.orgId } })
}
