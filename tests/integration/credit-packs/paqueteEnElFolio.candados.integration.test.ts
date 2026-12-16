/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 17: los candados alrededor del paquete (diseño §3.3). Cada escritor que
 * puede mover su dinero, su cobro o sus clases por otro camino tiene aquí su rechazo y su «sin paquete: como hoy»:
 * Cambio, verificación de venta, «Reasignar cobro», devolución sin venta, cancelar una reserva, «Ajustar saldo», «Canjear», el canje de
 * varios saldos, «Sí llegó» y «Reembolsar compra». Los cruces con «Retirar el paquete» y «Ya se devolvió por fuera» van en sus suites.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cuid from 'cuid'
import { Prisma, type CreditPurchaseStatus } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { completeExchange, createExchange } from '@/services/exchanges/exchange.service'
import { ExchangeCardSettlementJob } from '@/jobs/exchange-card-settlement.job'
import { PaymentEffectsJob } from '@/jobs/payment-effects.job'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { editOrgSaleVerification } from '@/services/dashboard/sale-verification.org.dashboard.service'
import { createRefund } from '@/services/mobile/refund.mobile.service'
import { adjustItemBalance, redeemItemManually, refundPurchase } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { NO_SHOW_REFUND_REASON_PREFIX, rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import type { PaymentEffectClaim } from '@/services/tpv/paymentEffects.service'
import { textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { llaveDelCasoDelPaquete } from '@/services/creditPacks/paqueteEnElFolio'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'
import { seedCardSale } from '../exchanges/seedExchange'
import { elSaldo, enFila as todasEnFila } from './enFila'

jest.setTimeout(120_000)

const D = (n: number | string) => new Prisma.Decimal(n)

async function limpiarPaquetes(venueId: string) {
  if (!venueId) return
  await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
  await prisma.creditTransaction.deleteMany({ where: { venueId } })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
  await prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } })
}

/** Espera a que `cuantas` sesiones estén detenidas en un candado cuya consulta nombre `texto`. Se pregunta desde la transacción que lo tiene. */
async function esperarBloqueado(tx: Prisma.TransactionClient, texto: string, cuantas = 1) {
  const limite = Date.now() + 10_000
  while (Date.now() < limite) {
    await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`%${texto}%`}`
    if (n >= cuantas) return
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`nadie llegó a esperar el candado de ${texto}`)
}

const asentar = (p: Promise<unknown>) =>
  p.then(
    valor => ({ ok: true as const, valor, error: null }),
    (error: { code?: string; message?: string; statusCode?: number }) => ({ ok: false as const, valor: null, error }),
  )

// ── Cambio de producto ──────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Cambio de producto', () => {
  type Venta = Awaited<ReturnType<typeof venta>>
  let v: Venta | null = null

  afterEach(async () => {
    if (!v) return
    const { s } = v
    v = null
    await limpiarPaquetes(s.venueId)
    await s.cleanup()
    await prisma.creditPack.deleteMany({ where: { venueId: s.venueId } })
  })

  /**
   * Una venta de $1,100 cobrada en la terminal: un shake de $100 y, junto a él, un paquete entregado de $1,000 (`paquete: false` pone en
   * su lugar un producto de $1,000). `otro` cuesta $100 y `caro`, $130.
   */
  async function venta(o: { paquete: boolean }) {
    const s = await seedCardSale({ provider: 'BLUMON', amounts: [1100] })
    const { venueId } = s
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    const shake = s.order.items[0].id
    await prisma.orderItem.update({ where: { id: shake }, data: { unitPrice: D(100), total: D(100) } })
    await prisma.product.updateMany({ where: { venueId }, data: { price: D(100) } })
    await prisma.product.update({ where: { id: s.products[3].id }, data: { price: D(130) } })
    const yoga = await prisma.product.create({
      data: { venueId, categoryId: s.products[0].categoryId, sku: `YO-${cuid()}`, name: 'Yoga', type: 'CLASS', price: D(200) },
    })
    const pack = await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga.id, quantity: 10 }] } },
    })
    const mil = await prisma.orderItem.create({
      data: {
        orderId: s.order.id,
        productId: o.paquete ? null : s.products[4].id,
        productName: o.paquete ? '10 clases' : 'Pesas',
        quantity: 1,
        unitPrice: D(1000),
        taxAmount: D(0),
        total: D(1000),
        creditPackId: o.paquete ? pack.id : null,
      },
    })
    if (o.paquete)
      await prisma.creditPackPurchase.create({
        data: {
          venueId,
          customerId: s.customer.id,
          creditPackId: pack.id,
          amountPaid: D(1000),
          orderItemId: mil.id,
          itemBalances: { create: [{ productId: yoga.id, originalQuantity: 10, remainingQuantity: 10 }] },
        },
      })
    return { s, shake, mil: mil.id, otro: s.products[1].id, caro: s.products[3].id }
  }

  const parejo = (x: Venta, devuelve: string) =>
    createExchange(
      x.s.input(
        x.s.body({
          returned: [{ orderItemId: devuelve, quantity: 1, restock: false, reason: 'TASTE' }],
          taken: [{ productId: x.otro, quantity: 1 }],
        }),
      ),
    )
  const conDiferencia = (x: Venta) =>
    createExchange(
      x.s.input(
        x.s.body({
          returned: [{ orderItemId: x.shake, quantity: 1, restock: false, reason: 'TASTE' }],
          taken: [{ productId: x.caro, quantity: 1 }],
          settlement: { kind: 'COLLECT', method: 'CARD_TERMINAL', expectedDifferenceCents: 3000 },
        }),
      ),
    )
  const otraCajeraDevuelve = (x: Venta, centavos: number) =>
    issueRefund({
      venueId: x.s.venueId,
      paymentId: x.s.payments[0].id,
      amount: centavos,
      reason: 'RETURNED_GOODS',
      staffId: x.s.staffId,
    })
  const cambios = (x: Venta) => prisma.exchange.count({ where: { venueId: x.s.venueId } })
  const devoluciones = (x: Venta) => prisma.payment.count({ where: { venueId: x.s.venueId, type: 'REFUND' } })

  it('cambiar el renglón del paquete → PACK_NO_EXCHANGE y no se escribe nada', async () => {
    v = await venta({ paquete: true })
    const { s } = v
    await expect(parejo(v, v.mil)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PACK_NO_EXCHANGE',
      message: textoDePaquete('PACK_NO_EXCHANGE'),
    })
    expect(await cambios(v)).toBe(0)
    expect(await devoluciones(v)).toBe(0)
    expect(await prisma.order.count({ where: { venueId: s.venueId } })).toBe(1)
  })

  it('cambiar el shake sigue: el paquete conserva su compra y no se abre su caso', async () => {
    v = await venta({ paquete: true })
    const { exchange } = await parejo(v, v.shake)
    expect(exchange).toMatchObject({ status: 'COMPLETED', returnedCents: 10_000, takenCents: 10_000 })
    expect(await prisma.creditPackPurchase.findFirstOrThrow({ where: { orderItemId: v.mil } })).toMatchObject({ status: 'ACTIVE' })
    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: llaveDelCasoDelPaquete(v.s.order.id) } })).toBe(0)
  })

  it('cambiar el shake por algo de $70: se van los puntos de los $30 devueltos y el sello se queda', async () => {
    v = await venta({ paquete: true })
    const { venueId, customer, order, products, payments, drawer } = v.s
    await prisma.product.update({ where: { id: products[2].id }, data: { price: D(70) } })
    // Cobrada en efectivo: los $30 salen de la gaveta.
    await prisma.payment.update({
      where: { id: payments[0].id },
      data: { method: 'CASH', source: 'POS', fundsFlow: 'CASH_DRAWER', merchantAccountId: null, terminalId: null },
    })
    const premios = async () => ({
      puntos: (await prisma.customer.findUniqueOrThrow({ where: { id: customer.id } })).loyaltyPoints - customer.loyaltyPoints,
      sellos: (await prisma.stampCard.aggregate({ where: { customerId: customer.id }, _sum: { stampsEarned: true } }))._sum.stampsEarned,
    })
    await awardLoyaltyForPaidOrder({ venueId, orderId: order.id, orderTotal: 1100, legacyCustomer: customer })
    expect(await premios()).toEqual({ puntos: 100, sellos: 1 })

    const { exchange } = await createExchange(
      v.s.input(
        v.s.body({
          returned: [{ orderItemId: v.shake, quantity: 1, restock: false, reason: 'TASTE' }],
          taken: [{ productId: products[2].id, quantity: 1 }],
          settlement: { kind: 'PAYOUT', method: 'CASH', expectedDifferenceCents: -3000, cashDrawerSessionId: drawer.id },
        }),
      ),
    )
    expect(exchange).toMatchObject({ status: 'COMPLETED', returnedCents: 10_000, takenCents: 7_000 })
    // Las reversas que encoló la diferencia, por el trabajador de producción.
    const reversas = await prisma.paymentEffect.findMany({
      where: { venueId, kind: { in: ['LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'] } },
      take: 5,
    })
    expect(reversas.map(e => e.kind).sort()).toEqual(['LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'])
    for (const { id } of reversas) {
      const fila = await prisma.paymentEffect.update({
        where: { id },
        data: { status: 'PROCESSING', claimToken: cuid(), leaseUntil: new Date(Date.now() + 120_000), attempts: { increment: 1 } },
      })
      const job = new PaymentEffectsJob({
        cron: { start: jest.fn(), stop: jest.fn() },
        claim: async () => [fila as unknown as PaymentEffectClaim],
      })
      expect(await job.runNow()).toEqual({ applied: 1, failed: 0, skipped: 0 })
    }
    expect(await premios()).toEqual({ puntos: 70, sellos: 1 })
  })

  it('sin paquete: como hoy, el renglón de $1,000 sí se cambia', async () => {
    v = await venta({ paquete: false })
    const x = v
    const { exchange } = await createExchange(
      x.s.input(
        x.s.body({
          returned: [{ orderItemId: x.mil, quantity: 1, restock: false, reason: 'TASTE' }],
          taken: [{ productId: x.s.products[4].id, quantity: 1, inheritsFromOrderItemId: x.mil }],
        }),
      ),
    )
    expect(exchange).toMatchObject({ status: 'COMPLETED', returnedCents: 100_000 })
  })

  it('el Cambio del shake respeta el tope: si ya se devolvieron $100 por importe → PACK_MONEY_RESERVED', async () => {
    v = await venta({ paquete: true })
    await otraCajeraDevuelve(v, 10_000)
    await expect(parejo(v, v.shake)).rejects.toMatchObject({ statusCode: 400, code: 'PACK_MONEY_RESERVED' })
    expect(await cambios(v)).toBe(0)
    expect(await devoluciones(v)).toBe(1)
  })

  it('con la diferencia en la terminal también se topa ANTES de cobrarla: no queda un Cambio esperando a la terminal', async () => {
    v = await venta({ paquete: true })
    await otraCajeraDevuelve(v, 10_000)
    await expect(conDiferencia(v)).rejects.toMatchObject({ statusCode: 400, code: 'PACK_MONEY_RESERVED' })
    expect(await cambios(v)).toBe(0)
  })

  it('Cambio de un shake por algo de $130 en un folio con paquete; otra cajera devuelve $100 por importe; la terminal cobra los $30 → el Cambio queda «Requiere revisión» (NEEDS_REVIEW), no pendiente, y el barrido no lo repite', async () => {
    v = await venta({ paquete: true })
    const { s } = v
    const { exchange: e } = await conDiferencia(v)
    expect(e.status).toBe('PENDING_PAYMENT')
    await otraCajeraDevuelve(v, 10_000)
    const cobro = await s.terminalCharge(e.newOrderId, 3_000)

    const cerrado = await completeExchange({ venueId: s.venueId, exchangeId: e.id, actorStaffId: s.staffId })
    expect(cerrado).toMatchObject({ status: 'NEEDS_REVIEW', reviewReason: 'PACK_MONEY_RESERVED', chargePaymentId: cobro.id })
    const fila = await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })
    expect(fila).toMatchObject({ status: 'NEEDS_REVIEW', reviewReason: 'PACK_MONEY_RESERVED' })
    // Nada del Cambio salió del folio: sólo está la devolución de la otra cajera, y el paquete sigue entero.
    expect(await devoluciones(v)).toBe(1)
    expect(await prisma.exchangeCreditLink.count({ where: { exchangeId: e.id } })).toBe(0)
    expect(await prisma.creditPackPurchase.findFirstOrThrow({ where: { orderItemId: v.mil } })).toMatchObject({ status: 'ACTIVE' })

    // El más viejo de la base: cada vuelta toma 50 de toda la base; si el barrido lo considerara suyo, sería el primero.
    await prisma.exchange.update({ where: { id: e.id }, data: { createdAt: new Date('2000-01-01T00:00:00Z') } })
    const barrido = new ExchangeCardSettlementJob()
    await barrido.run()
    await barrido.run()
    expect(await prisma.exchange.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({
      status: 'NEEDS_REVIEW',
      resultRevision: fila.resultRevision,
    })
    expect(await prisma.activityLog.count({ where: { entityId: e.id, action: 'EXCHANGE_NEEDS_REVIEW' } })).toBe(1)
  })

  it('sin paquete: como hoy, el mismo recorrido cierra el Cambio', async () => {
    v = await venta({ paquete: false })
    const { s } = v
    const { exchange: e } = await conDiferencia(v)
    await otraCajeraDevuelve(v, 10_000)
    await s.terminalCharge(e.newOrderId, 3_000)
    expect(await completeExchange({ venueId: s.venueId, exchangeId: e.id, actorStaffId: s.staffId })).toMatchObject({ status: 'COMPLETED' })
  })
})

// ── Lo demás: un negocio con su paquete y su clienta ────────────────────────────────────────────────────────────────────────────

describe('los demás candados', () => {
  const negocios: string[] = []
  let organizationId = ''
  let venueId = ''
  let staffId = ''
  let staffVenueId = ''
  let clienta = ''
  let yoga = ''
  let pilates = ''
  let packId = ''

  beforeAll(async () => {
    ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('d18-candados'))
    negocios.push(venueId)
    await prisma.staffVenue.updateMany({ where: { venueId, staffId }, data: { role: 'OWNER' } })
    staffVenueId = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId } })).id
    clienta = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${cuid()}` } })
    const clase = (name: string) =>
      prisma.product
        .create({ data: { venueId, sku: `${name}-${cuid()}`, name, type: 'CLASS', categoryId: categoria.id, price: D(200) } })
        .then(p => p.id)
    yoga = await clase('Yoga')
    pilates = await clase('Pilates')
    packId = (
      await prisma.creditPack.create({
        data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga, quantity: 10 }] } },
      })
    ).id
  })

  afterAll(async () => {
    const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
    for (const id of negocios.filter(Boolean)) {
      await paso(() => prisma.saleVerification.deleteMany({ where: { venueId: id } }))
      await paso(() => limpiarPaquetes(id))
      await paso(() => prisma.calendarSyncOutbox.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.reservation.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.classSession.deleteMany({ where: { venueId: id } }))
      await paso(() => limpiarNegocioDePrueba(id))
      await paso(() => prisma.creditPack.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.product.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.menuCategory.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.customer.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.activityLog.deleteMany({ where: { venueId: id } }))
    }
    await prisma.$disconnect()
  })

  /** Una cuenta de un solo renglón de `importe`, cobrada en efectivo las veces que diga `cobros` (0 = sin pagar). */
  async function cuenta(o: { paquete: boolean; importe?: number; cobros?: number }) {
    const importe = o.importe ?? 1000
    const cobros = o.cobros ?? 1
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `D18-${cuid()}`,
        type: 'TAKEOUT',
        source: 'TPV',
        customerId: clienta,
        createdById: staffId,
        status: cobros ? 'COMPLETED' : 'PENDING',
        paymentStatus: cobros ? 'PAID' : 'PENDING',
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: D(importe),
        taxAmount: D(0),
        total: D(importe),
        paidAmount: D(importe * cobros),
        remainingBalance: D(cobros ? 0 : importe),
      },
    })
    const renglon = await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productName: o.paquete ? '10 clases' : 'Pesas',
        quantity: 1,
        unitPrice: D(importe),
        taxAmount: D(0),
        total: D(importe),
        creditPackId: o.paquete ? packId : null,
      },
    })
    const pagos: string[] = []
    for (let i = 0; i < cobros; i++)
      pagos.push(
        (
          await prisma.payment.create({
            data: {
              venueId,
              orderId: orden.id,
              amount: D(importe),
              tipAmount: D(0),
              netAmount: D(importe),
              feeAmount: D(0),
              feePercentage: D(0),
              method: 'CASH',
              status: 'COMPLETED',
              type: 'REGULAR',
              processedById: staffId,
            },
          })
        ).id,
      )
    return { id: orden.id, orderNumber: orden.orderNumber, renglon: renglon.id, pagos }
  }

  /** Una compra de la clienta con un saldo por producto. */
  async function compra(
    o: {
      clases?: number
      productos?: string[]
      status?: CreditPurchaseStatus
      restan?: number
      orderItemId?: string
      customerId?: string
    } = {},
  ) {
    const clases = o.clases ?? 3
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId: o.customerId ?? clienta,
        creditPackId: packId,
        amountPaid: D(1000),
        status: o.status ?? 'ACTIVE',
        orderItemId: o.orderItemId,
        itemBalances: {
          create: (o.productos ?? [yoga]).map(productId => ({
            productId,
            originalQuantity: clases,
            remainingQuantity: o.restan ?? clases,
          })),
        },
      },
      include: { itemBalances: true },
    })
    const saldoDe = (productId: string) => c.itemBalances.find(b => b.productId === productId)!.id
    return { id: c.id, quien: c.customerId, saldos: c.itemBalances.map(b => b.id), saldoDe }
  }
  const restan = async (balanceId: string) =>
    (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId } })).remainingQuantity
  const estado = async (purchaseId: string) => (await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: purchaseId } })).status

  async function reserva(classSessionId?: string, quien = clienta) {
    const startsAt = new Date(Date.now() + 48 * 3_600_000)
    const endsAt = new Date(startsAt.getTime() + 3_600_000)
    return prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: cuid(),
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        customerId: quien,
        productId: yoga,
        classSessionId,
      },
      select: { id: true, confirmationCode: true, startsAt: true },
    })
  }
  const canjear = (r: { id: string; confirmationCode: string }, balanceIds: string[], quien = clienta) =>
    prisma.$transaction(
      tx =>
        redeemCreditsForReservation(tx, {
          venueId,
          reservationId: r.id,
          confirmationCode: r.confirmationCode,
          balanceIds,
          creditsPerBalance: 1,
          customerId: quien,
        }),
      { timeout: 20_000 },
    )
  const cancelar = (r: { id: string; startsAt: Date }, reasonPrefix?: string) =>
    refundCreditsForReservation({
      venueId,
      reservationId: r.id,
      startsAt: r.startsAt,
      reasonPrefix,
      policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
    })

  /** Corre `llamada` mientras otra transacción tiene la fila del saldo; con ella ya esperando, `alEsperar` escribe y se suelta. */
  async function mientrasEspera<T>(
    balanceId: string,
    llamada: () => Promise<unknown>,
    alEsperar: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    let enCurso!: ReturnType<typeof asentar>
    const visto = await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id = ${balanceId} FOR UPDATE`
        enCurso = asentar(llamada())
        await esperarBloqueado(tx, 'CreditItemBalance')
        return alEsperar(tx)
      },
      { timeout: 20_000 },
    )
    return { visto, resultado: await enCurso }
  }
  /**
   * La carrera, con orden fijo: otra transacción tiene una fila (`tomar`); llega `primera` y se forma, llega `segunda` y se forma, y entonces
   * se suelta. Si sus candados se cruzan, Postgres mata a una de las dos (40P01); ninguna se reintenta sola.
   */
  async function enFila(
    tomar: (tx: Prisma.TransactionClient) => Promise<unknown>,
    primera: () => Promise<unknown>,
    segunda: () => Promise<unknown>,
  ) {
    const enCurso: ReturnType<typeof asentar>[] = []
    await prisma.$transaction(
      async tx => {
        await tomar(tx)
        for (const operacion of [primera, segunda]) {
          enCurso.push(asentar(operacion()))
          await esperarBloqueado(tx, 'Credit', enCurso.length)
        }
      },
      { timeout: 30_000 },
    )
    return Promise.all(enCurso)
  }
  const tomarSaldo = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id = ${id} FOR UPDATE`
  const tomarCompra = (id: string) => (tx: Prisma.TransactionClient) =>
    tx.$queryRaw`SELECT id FROM "CreditPackPurchase" WHERE id = ${id} FOR UPDATE`
  async function clase(productId: string) {
    const startsAt = new Date(Date.now() + 48 * 3_600_000)
    return prisma.classSession.create({
      data: { venueId, productId, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), duration: 60, capacity: 10 },
    })
  }

  /** «Retirar el paquete» llegó primero: la compra queda devuelta (a propósito sin tocar el saldo: aquí sólo la compra puede frenar). */
  const marcarDevuelta = (purchaseId: string) => (tx: Prisma.TransactionClient) =>
    tx.creditPackPurchase.update({ where: { id: purchaseId }, data: { status: 'REFUNDED' } })

  describe('editar la verificación de una venta', () => {
    async function verificada(paquete: boolean) {
      const c = await cuenta({ paquete })
      const sv = await prisma.saleVerification.create({
        data: { venueId, paymentId: c.pagos[0], staffId, photos: [], status: 'PENDING', isPortabilidad: false },
      })
      return { ...c, sv: sv.id }
    }
    const editar = (saleVerificationId: string, cambios: object) =>
      editOrgSaleVerification(organizationId, { saleVerificationId, editedById: staffId, reason: 'corrección de prueba', ...cambios })

    it.each([
      ['el importe', { amount: 500 }],
      ['la forma de pago', { paymentForm: 'OTHER' as const }],
      ['el tipo de venta', { isPortabilidad: true }],
    ])('con renglón de paquete, %s → PACK_IN_SALE_LOCKED y no se escribe nada', async (_que, cambios) => {
      const c = await verificada(true)
      await expect(editar(c.sv, cambios)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PACK_IN_SALE_LOCKED',
        message: textoDePaquete('PACK_IN_SALE_LOCKED'),
      })
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: c.pagos[0] } })).toMatchObject({ amount: D(1000), method: 'CASH' })
      expect(await prisma.orderItem.findUniqueOrThrow({ where: { id: c.renglon } })).toMatchObject({ total: D(1000) })
      expect(await prisma.saleVerification.findUniqueOrThrow({ where: { id: c.sv } })).toMatchObject({ isPortabilidad: false })
      expect(await prisma.activityLog.count({ where: { entityId: c.sv } })).toBe(0)
    })

    it('sin paquete: como hoy, corregir el importe mueve la cuenta', async () => {
      const c = await verificada(false)
      await editar(c.sv, { amount: 500 })
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: c.pagos[0] } })).toMatchObject({ amount: D(500) })
      expect(await prisma.order.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ total: D(500), paymentStatus: 'PAID' })
    })
  })

  it('reasignar un cobro desde o hacia una cuenta con paquete → PACK_PAYMENT_LOCKED; sin paquete, como hoy, sí se puede (el script real, en simulación)', async () => {
    const conPaquetePagada = await cuenta({ paquete: true, cobros: 2 })
    const conPaqueteSinPagar = await cuenta({ paquete: true, cobros: 0 })
    const pagada = await cuenta({ paquete: false, cobros: 2 })
    const sinPagar = await cuenta({ paquete: false, cobros: 0 })
    const caso = (de: typeof pagada, a: typeof pagada, motivo: string) => ({
      paymentId: de.pagos[1],
      deOrden: de.orderNumber,
      aOrden: a.orderNumber,
      motivo,
    })
    const dir = mkdtempSync(join(tmpdir(), 'd18-reasignar-'))
    let salida = ''
    try {
      writeFileSync(
        join(dir, 'plan.json'),
        JSON.stringify({
          casos: [
            caso(conPaquetePagada, sinPagar, 'DESDE'),
            caso(pagada, conPaqueteSinPagar, 'HACIA'),
            caso(pagada, sinPagar, 'SIN-PAQUETE'),
          ],
        }),
      )
      salida = execFileSync(
        join(process.cwd(), 'node_modules/.bin/tsx'),
        ['scripts/reasignar-cobro-a-su-orden.ts', '--plan', join(dir, 'plan.json')],
        { encoding: 'utf8', env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL }, timeout: 90_000 },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    const [, desde, hacia, sinPaquete] = salida.split('── Caso ')
    const rechazo = `PACK_PAYMENT_LOCKED: ${textoDePaquete('PACK_PAYMENT_LOCKED')}`
    for (const bloque of [desde, hacia]) {
      expect(bloque).toContain('NO SE MUEVE')
      expect(bloque.match(/ · /g) && bloque.split('\n').filter(l => l.startsWith('      · '))).toEqual([`      · ${rechazo}`])
    }
    expect(sinPaquete).toContain('SE PUEDE MOVER')
    expect(sinPaquete).not.toContain('PACK_PAYMENT_LOCKED')
  })

  describe('la devolución sin venta', () => {
    const devolver = (id: string, quien: string) =>
      createRefund({ venueId: id, amount: 5000, reason: 'Producto defectuoso', method: 'CASH', staffId: quien })
    async function otroNegocio(soldInStoreAt: Date | null) {
      const n = await crearNegocioDePrueba('d18-sin-venta')
      negocios.push(n.venueId)
      const pack = await prisma.creditPack.create({ data: { venueId: n.venueId, name: 'Pack', price: D(1000), soldInStoreAt } })
      return { ...n, pack: pack.id }
    }
    const escritos = async (id: string) => [
      await prisma.order.count({ where: { venueId: id } }),
      await prisma.payment.count({ where: { venueId: id } }),
    ]

    it('folio con paquete creado y nunca cobrado → la devolución sin venta sigue', async () => {
      const n = await otroNegocio(null)
      await prisma.order.create({
        data: {
          venueId: n.venueId,
          orderNumber: cuid(),
          subtotal: D(1000),
          taxAmount: D(0),
          total: D(1000),
          items: {
            create: [{ productName: 'Pack', quantity: 1, unitPrice: D(1000), taxAmount: D(0), total: D(1000), creditPackId: n.pack }],
          },
        },
      })
      // Y que OTRO negocio ya haya vendido uno no la frena.
      await otroNegocio(new Date())
      expect(await devolver(n.venueId, n.staffId)).toMatchObject({ amount: 5000, method: 'CASH' })
    })

    it('ya vendido → PACK_REFUND_WITHOUT_SALE, aunque hoy ya no lo ofrezca, y no se escribe nada', async () => {
      const n = await otroNegocio(new Date())
      await prisma.creditPack.update({ where: { id: n.pack }, data: { active: false } })
      await expect(devolver(n.venueId, n.staffId)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PACK_REFUND_WITHOUT_SALE',
        message: textoDePaquete('PACK_REFUND_WITHOUT_SALE'),
      })
      expect(await escritos(n.venueId)).toEqual([0, 0])
    })

    it('el primer paquete se vende mientras espera el candado «primer-sobre»: la que decide es la lectura de adentro', async () => {
      const n = await otroNegocio(null)
      let enCurso!: ReturnType<typeof asentar>
      await prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'primer-sobre:' + n.venueId}))::text`
          enCurso = asentar(devolver(n.venueId, n.staffId))
          await esperarBloqueado(tx, 'pg_advisory_xact_lock')
          await tx.creditPack.update({ where: { id: n.pack }, data: { soldInStoreAt: new Date() } })
        },
        { timeout: 20_000 },
      )
      expect((await enCurso).error).toMatchObject({ code: 'PACK_REFUND_WITHOUT_SALE' })
      expect(await escritos(n.venueId)).toEqual([0, 0])
    })
  })

  describe('cancelar una reserva', () => {
    it('no regresa la clase a una compra devuelta (REFUNDED), también si se devolvió mientras la cancelación esperaba su saldo', async () => {
      const devuelta = await compra()
      const r1 = await reserva()
      await canjear(r1, devuelta.saldos)
      await prisma.creditPackPurchase.update({ where: { id: devuelta.id }, data: { status: 'REFUNDED' } })
      await prisma.creditItemBalance.update({ where: { id: devuelta.saldos[0] }, data: { remainingQuantity: 0 } })
      expect(await cancelar(r1)).toMatchObject({ creditsRefunded: 0 })
      expect(await restan(devuelta.saldos[0])).toBe(0)
      expect(await estado(devuelta.id)).toBe('REFUNDED')

      const alMismoTiempo = await compra()
      const r2 = await reserva()
      await canjear(r2, alMismoTiempo.saldos)
      const { resultado } = await mientrasEspera(alMismoTiempo.saldos[0], () => cancelar(r2), marcarDevuelta(alMismoTiempo.id))
      expect(resultado).toMatchObject({ ok: true, valor: { creditsRefunded: 0 } })
      expect(await restan(alMismoTiempo.saldos[0])).toBe(2)
      expect(await prisma.creditTransaction.count({ where: { reservationId: { in: [r1.id, r2.id] }, type: 'REFUND' } })).toBe(0)
    })

    it('como hoy: sí regresa a una compra agotada (EXHAUSTED) y la reactiva, y a una activa', async () => {
      const agotada = await compra({ clases: 1 })
      const r = await reserva()
      await canjear(r, agotada.saldos)
      expect(await estado(agotada.id)).toBe('EXHAUSTED')
      expect(await cancelar(r)).toMatchObject({ creditsRefunded: 1 })
      expect(await restan(agotada.saldos[0])).toBe(1)
      expect(await estado(agotada.id)).toBe('ACTIVE')

      const activa = await compra()
      const r2 = await reserva()
      await canjear(r2, activa.saldos)
      expect(await cancelar(r2)).toMatchObject({ creditsRefunded: 1 })
      expect(await restan(activa.saldos[0])).toBe(3)
    })
  })

  describe('«Ajustar saldo»', () => {
    const ajustar = (balanceId: string, n: number) => adjustItemBalance(venueId, balanceId, n, 'corrección', staffVenueId)

    it('rechaza una compra devuelta, hacia arriba y hacia abajo, también si se devolvió mientras esperaba', async () => {
      const c = await compra({ status: 'REFUNDED' })
      for (const n of [1, -1])
        await expect(ajustar(c.saldos[0], n)).rejects.toMatchObject({ statusCode: 409, code: 'PACK_ALREADY_REFUNDED' })
      const alMismoTiempo = await compra()
      const { resultado } = await mientrasEspera(
        alMismoTiempo.saldos[0],
        () => ajustar(alMismoTiempo.saldos[0], 1),
        marcarDevuelta(alMismoTiempo.id),
      )
      expect(resultado.error).toMatchObject({ code: 'PACK_ALREADY_REFUNDED' })
      for (const b of [c.saldos[0], alMismoTiempo.saldos[0]]) {
        expect(await restan(b)).toBe(3)
        expect(await prisma.creditTransaction.count({ where: { creditItemBalanceId: b } })).toBe(0)
      }
    })

    it('como hoy: ajusta una activa y reactiva una agotada', async () => {
      const activa = await compra()
      await ajustar(activa.saldos[0], -1)
      expect(await restan(activa.saldos[0])).toBe(2)
      const agotada = await compra({ status: 'EXHAUSTED', restan: 0 })
      await ajustar(agotada.saldos[0], 2)
      expect(await restan(agotada.saldos[0])).toBe(2)
      expect(await estado(agotada.id)).toBe('ACTIVE')
    })
  })

  describe('«Canjear» a mano', () => {
    const canjearAMano = (balanceId: string) => redeemItemManually(venueId, balanceId, staffVenueId, 'mostrador')

    it('exige la compra ACTIVA releída bajo su candado: si se devolvió mientras esperaba, no gasta la clase', async () => {
      const c = await compra()
      const { resultado } = await mientrasEspera(c.saldos[0], () => canjearAMano(c.saldos[0]), marcarDevuelta(c.id))
      expect(resultado.error).toMatchObject({ statusCode: 400, message: 'La compra de creditos ya no esta activa' })
      expect(await restan(c.saldos[0])).toBe(3)
      expect(await estado(c.id)).toBe('REFUNDED')
      expect(await prisma.creditTransaction.count({ where: { creditPackPurchaseId: c.id } })).toBe(0)
    })

    it('como hoy: gasta una clase y, al acabarse, la compra queda agotada', async () => {
      const c = await compra({ clases: 2 })
      await canjearAMano(c.saldos[0])
      expect([await restan(c.saldos[0]), await estado(c.id)]).toEqual([1, 'ACTIVE'])
      await canjearAMano(c.saldos[0])
      expect([await restan(c.saldos[0]), await estado(c.id)]).toEqual([0, 'EXHAUSTED'])
    })
  })

  describe('el canje y la cancelación de varios saldos', () => {
    /** Dos saldos de compras distintas: `primero` es el de id menor. La petición los manda al revés. */
    async function dosSaldos() {
      const [a, b] = [await compra(), await compra({ productos: [pilates] })]
      const [primero, segundo] = [a.saldos[0], b.saldos[0]].sort()
      return { primero, segundo }
    }
    /** ¿El segundo saldo sigue libre mientras la otra operación espera el primero? Sólo si los toma por id. */
    const segundoLibre = (segundo: string) => async (tx: Prisma.TransactionClient) =>
      (await tx.$queryRaw<unknown[]>`SELECT id FROM "CreditItemBalance" WHERE id = ${segundo} FOR UPDATE SKIP LOCKED`).length === 1

    it('el canje los toma todos por id antes de recorrerlos en el orden de la petición', async () => {
      const { primero, segundo } = await dosSaldos()
      const r = await reserva()
      const { visto, resultado } = await mientrasEspera(primero, () => canjear(r, [segundo, primero]), segundoLibre(segundo))
      expect(visto).toBe(true)
      expect(resultado).toMatchObject({
        ok: true,
        valor: { creditsUsed: 2, balances: [{ balanceId: segundo }, { balanceId: primero }] },
      })
      expect([await restan(primero), await restan(segundo)]).toEqual([2, 2])
    })

    it('cancelar la reserva también los toma todos por id, y regresa las dos clases', async () => {
      const { primero, segundo } = await dosSaldos()
      const r = await reserva()
      await canjear(r, [segundo, primero])
      const { visto, resultado } = await mientrasEspera(primero, () => cancelar(r), segundoLibre(segundo))
      expect(visto).toBe(true)
      expect(resultado).toMatchObject({ ok: true, valor: { creditsRefunded: 2 } })
      expect([await restan(primero), await restan(segundo)]).toEqual([3, 3])
    })

    it('cancelar una CLASE toma por id los saldos de todas sus reservas antes de devolver la primera', async () => {
      const { primero, segundo } = await dosSaldos()
      const { id } = await clase(yoga)
      for (const saldo of [segundo, primero]) await canjear(await reserva(id), [saldo])
      const { visto, resultado } = await mientrasEspera(primero, () => cancelClassSession(venueId, id), segundoLibre(segundo))
      expect(visto).toBe(true)
      expect(resultado).toMatchObject({ ok: true, valor: { status: 'CANCELLED' } })
      expect([await restan(primero), await restan(segundo)]).toEqual([3, 3])
    })
  })

  // Guardar un movimiento de créditos toma su compra (FOR KEY SHARE, por la llave foránea) y choca con quien la tiene FOR UPDATE: todas las
  // compras de una operación se toman de una vez y por id, justo después de sus saldos.
  describe('las compras también, en un solo lote por id', () => {
    /** Dos compras de Yoga y Pilates; `primera` es la de id menor. */
    async function dosCompras(otraClienta = clienta) {
      const productos = [yoga, pilates]
      const compras = [await compra({ productos }), await compra({ productos, customerId: otraClienta })]
      const [primera, segunda] = compras.sort((a, b) => (a.id < b.id ? -1 : 1))
      return { primera, segunda }
    }
    const saldosDe = async (...compras: Array<{ saldos: string[] }>) => Promise.all(compras.flatMap(c => c.saldos).map(restan))

    it('se cancelan a la vez la clase de Yoga y la de Pilates de las mismas dos clientas: las dos se cancelan', async () => {
      const berta = (await prisma.customer.create({ data: { venueId, firstName: 'Berta' } })).id
      const { primera, segunda } = await dosCompras(berta)
      const [deYoga, dePilates] = [await clase(yoga), await clase(pilates)]
      // En cada clase reservaron en orden distinto: sus compras se recorrían cruzadas.
      for (const c of [primera, segunda]) await canjear(await reserva(deYoga.id, c.quien), [c.saldoDe(yoga)], c.quien)
      for (const c of [segunda, primera]) await canjear(await reserva(dePilates.id, c.quien), [c.saldoDe(pilates)], c.quien)

      const r = await enFila(
        tomarCompra(primera.id),
        () => cancelClassSession(venueId, deYoga.id),
        () => cancelClassSession(venueId, dePilates.id),
      )

      expect(r.map(x => x.error)).toEqual([null, null])
      expect(r).toMatchObject([{ valor: { status: 'CANCELLED' } }, { valor: { status: 'CANCELLED' } }])
      expect(await saldosDe(primera, segunda)).toEqual([3, 3, 3, 3])
    })

    it('«Reembolsar compra» de un paquete de dos productos mientras se cancela una reserva suya: pasan las dos', async () => {
      const p = await compra({ productos: [yoga, pilates] })
      const segundo = [...p.saldos].sort()[1]
      const res = await reserva()
      await canjear(res, [segundo])

      const r = await enFila(
        tomarSaldo(segundo),
        () => cancelar(res),
        () => refundPurchase(venueId, p.id, staffVenueId, 'ya no la quiere'),
      )

      expect(r.map(x => x.error)).toEqual([null, null])
      expect([...(await saldosDe(p)), await estado(p.id)]).toEqual([0, 0, 'REFUNDED'])
    })

    it('un canje de dos paquetes mientras se cancela otra reserva de los mismos dos: pasan los dos', async () => {
      const { primera, segunda } = await dosCompras()
      const anterior = await reserva()
      await canjear(anterior, [primera.saldoDe(pilates), segunda.saldoDe(pilates)])
      const nueva = await reserva()

      const r = await enFila(
        tomarCompra(primera.id),
        () => cancelar(anterior),
        () => canjear(nueva, [segunda.saldoDe(yoga), primera.saldoDe(yoga)]),
      )

      expect(r.map(x => x.error)).toEqual([null, null])
      expect([await restan(primera.saldoDe(yoga)), await restan(segunda.saldoDe(yoga))]).toEqual([2, 2])
      expect([await restan(primera.saldoDe(pilates)), await restan(segunda.saldoDe(pilates))]).toEqual([3, 3])
    })

    it('«Sí llegó» de una cita pagada con dos paquetes mientras se cancela otra reserva de los mismos dos: pasan los dos', async () => {
      const idMenor = cuid()
      const { primera, segunda } = await dosCompras()
      // Los saldos van al revés que sus compras: descontarlos por su id tomaba primero la compra de id mayor.
      await prisma.creditItemBalance.update({ where: { id: segunda.saldoDe(pilates) }, data: { id: idMenor } })
      const noLlego = await reserva()
      await canjear(noLlego, [primera.saldoDe(pilates), idMenor])
      await prisma.reservation.update({ where: { id: noLlego.id }, data: { status: 'NO_SHOW' } })
      await cancelar(noLlego, NO_SHOW_REFUND_REASON_PREFIX)
      const otra = await reserva()
      await canjear(otra, [primera.saldoDe(yoga), segunda.saldoDe(yoga)])

      const r = await enFila(
        tomarCompra(primera.id),
        () => cancelar(otra),
        () =>
          prisma.$transaction(tx =>
            undoNoShow(tx, {
              reservationId: noLlego.id,
              venueId,
              actor: { type: 'HUMAN', staffId },
              source: 'DASHBOARD',
              now: new Date(),
            }),
          ),
      )

      expect(r.map(x => x.error)).toEqual([null, null])
      expect(r[1].valor).toMatchObject({ outcome: 'UNDONE', plan: { creditToReconsume: 2 } })
      expect([await restan(primera.saldoDe(yoga)), await restan(segunda.saldoDe(yoga))]).toEqual([3, 3])
      expect([await restan(primera.saldoDe(pilates)), await restan(idMenor)]).toEqual([2, 2])
    })
  })

  it('cambiar de clase una reserva de un paquete ya devuelto: dice que ya no está activo, no «Disponibles: 0», y no cambia nada', async () => {
    const p = await compra()
    const [vieja, nueva] = [await clase(yoga), await clase(yoga)]
    const r = await reserva(vieja.id)
    await canjear(r, p.saldos)
    await refundPurchase(venueId, p.id, staffVenueId, 'ya no la quiere')

    await expect(
      rescheduleClassReservation({
        venueId,
        reservationId: r.id,
        newClassSessionId: nueva.id,
        rescheduledBy: staffId,
        audiencia: 'PERSONAL',
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: 'Los creditos ya no estan activos' })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({
      status: 'CONFIRMED',
      classSessionId: vieja.id,
    })
    expect(await restan(p.saldos[0])).toBe(0)
  })

  describe('«Reembolsar compra»', () => {
    it('de una compra pagada en un folio → PACK_PURCHASE_IN_FOLIO con su número, y no se toca nada', async () => {
      const c = await cuenta({ paquete: true })
      const p = await compra({ orderItemId: c.renglon })
      await expect(refundPurchase(venueId, p.id, staffVenueId, 'ya no la quiere')).rejects.toMatchObject({
        statusCode: 400,
        code: 'PACK_PURCHASE_IN_FOLIO',
        message: textoDePaquete('PACK_PURCHASE_IN_FOLIO', { folio: c.orderNumber }),
        details: { folio: c.orderNumber },
      })
      expect([await restan(p.saldos[0]), await estado(p.id)]).toEqual([3, 'ACTIVE'])
    })

    it('sin folio: como hoy, anula sus clases', async () => {
      const p = await compra()
      await refundPurchase(venueId, p.id, staffVenueId, 'ya no la quiere')
      expect([await restan(p.saldos[0]), await estado(p.id)]).toEqual([0, 'REFUNDED'])
    })

    // Lo que decide se relee ya con sus candados: lo leído antes de esperarlos puede ser viejo.
    const anulados = (purchaseId: string) =>
      prisma.creditTransaction.findMany({
        where: { creditPackPurchaseId: purchaseId, type: 'REFUND', reason: 'ya no la quiere' },
        select: { quantity: true },
        take: 5,
      })
    const reembolsar = (purchaseId: string) => () => asentar(refundPurchase(venueId, purchaseId, staffVenueId, 'ya no la quiere'))

    it('dos a la vez de la misma compra: pasa una; la otra dice que ya fue reembolsada y no asienta nada', async () => {
      const p = await compra()
      const [primera, segunda] = await todasEnFila(elSaldo(p.saldos[0]), [reembolsar(p.id), reembolsar(p.id)])
      expect(primera.valor).toEqual({ refunded: true, purchaseId: p.id })
      expect(segunda.error).toMatchObject({ statusCode: 400, message: 'Esta compra ya fue reembolsada' })
      expect([await restan(p.saldos[0]), await estado(p.id), await anulados(p.id)]).toEqual([0, 'REFUNDED', [{ quantity: -3 }]])
    })

    it('se cancela una reserva suya mientras espera: anula también la clase que regresó', async () => {
      const p = await compra({ clases: 1 })
      const r = await reserva()
      await canjear(r, p.saldos)
      const [cancelada, reembolso] = await todasEnFila(elSaldo(p.saldos[0]), [() => cancelar(r), reembolsar(p.id)])
      expect(cancelada).toMatchObject({ creditsRefunded: 1 })
      expect(reembolso.error).toBeNull()
      expect([await restan(p.saldos[0]), await estado(p.id), await anulados(p.id)]).toEqual([0, 'REFUNDED', [{ quantity: -1 }]])
    })
  })
})
