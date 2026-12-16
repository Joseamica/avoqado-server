/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 8: las clases entran al quedar pagado el folio.
 *
 * Una `describe` por fila «Entrega» del mapa de entradas (`docs/audit/2026-12-12-tienda-hibrida-fase-b/promesa.md`), cada una por su
 * entrada real: el cobro de la TPV, el reconciliador de la TPV, el abono del POS (con red, con saldo de tarjeta y por la cola sin red),
 * el pago manual del panel, «Liquidar saldo», «Liquidar todo», la captura de la tarjeta en línea, el Cambio, el barrido nocturno y el
 * efectivo tardío sobre un folio vencido. Lo que NO entrega (la captura afuera de un pedido rechazado, la nota de un folio cerrado)
 * se prueba igual. El folio se siembra con la forma de `crearCuentaDelPedidoEnTx` (renglón del paquete sin producto, con su foto y su
 * titular).
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { settleCustomerBalance } from '@/services/dashboard/customer.dashboard.service'
import { settleOrder } from '@/services/dashboard/order.dashboard.service'
import { payCashOrder, payGiftCardBalanceOnOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { recordOrderPayment, reconcileOrderFromPayments } from '@/services/tpv/payment.tpv.service'
import { acceptCardOnlineOrder } from '@/services/online-ordering/card/capture.service'
import { releaseCharge } from '@/services/online-ordering/card/release.service'
import { expireOnlineOrder } from '@/services/online-ordering/transitions.service'
import { syncPaidClosedFolios } from '@/services/online-ordering/folios.service'
import { exchangeSalePostingInTx } from '@/services/exchanges/exchangeSettle'
import { createExchange, type CreateExchangeBody } from '@/services/exchanges/exchange.service'
import * as reglaDelPaquete from '@/services/creditPacks/paqueteEnElFolio'
import { notarDineroEnFolioCerradoEnTx } from '@/services/shared/cuentaCancelada'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { buildCreditPackSnapshot, CREDIT_PACK_LINE_HELD } from '@/services/shared/creditPacksOnPaidOrder'
import { activarSobresDeCuentaPagadaEnTx } from '@/services/giftCards/giftCardLedger'
import { decryptGiftCardCode } from '@/services/giftCards/giftCardCode'
import { alQuedarPagadaEnTx, MOTIVO_CON_DESCUENTO, MOTIVO_SIN_DINERO } from '@/services/creditPacks/entregaDelFolio'
import { GiftCardReconciliationJob, defaults as nocheReal } from '@/jobs/giftCardReconciliation.job'
import { enFila, sinReintentoPorInterbloqueo } from '../credit-packs/enFila'
import { sembrarVentaDeTarjetas } from '../giftCards/sembrarTarjetasDeRegalo'
import type { TxConReintento } from '@/utils/serializableRetry'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn(async () => null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(),
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({ notifyOrderEvent: jest.fn() }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
const mockCapturados = new Map<string, number>()
const estadoStripe = (pi: string) => ({
  sessionStatus: null,
  paymentIntentId: pi,
  piStatus: 'succeeded',
  amountCapturableCents: 0,
  amountReceivedCents: mockCapturados.get(pi) ?? 10000,
  captureBefore: null,
  card: { brand: 'visa', last4: '4242', funding: 'credit' },
  paymentMethodType: 'card',
})
jest.mock('@/services/payments/provider-registry', () => ({
  getProvider: () => ({
    capture: async (_m: unknown, a: any) => estadoStripe(a.paymentIntentId),
    voidAuthorization: async (_m: unknown, a: any) => estadoStripe(a.paymentIntentId),
    getAuthorization: async (_m: unknown, a: any) => estadoStripe(a.paymentIntentId),
  }),
}))

jest.setTimeout(120_000)

const run = cuid()
let venueId: string
let orgId: string
let otroVenueId: string
let staffId: string
let merchantId: string
let serial: string
let shakeId: string
let paqueteA: string // $1,000 · 10 clases
let paqueteB: string // $500 · 5 clases
let paqueteSinCobrar: string
let clientaDeOtroNegocio: string
let seq = 0

const D = (n: number | string) => new Prisma.Decimal(n)

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  const sucursal = (slug: string) =>
    prisma.venue
      .create({ data: { organizationId: orgId, name: slug, slug, status: 'LIVE_DEMO', timezone: 'America/Mexico_City' } })
      .then(v => v.id)
  venueId = await sucursal(`${run}-a`)
  otroVenueId = await sucursal(`${run}-b`)
  staffId = (
    await prisma.staff.create({
      data: { email: `${run}-staff@example.test`, firstName: 'Caja', lastName: 'D18', venues: { create: { venueId, role: 'MANAGER' } } },
    })
  ).id
  serial = `AVQD-${cuid()}`
  await prisma.terminal.create({ data: { venueId, name: 'TPV D18', serialNumber: serial, type: 'TPV_ANDROID' } })
  await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [100] } })
  await prisma.venueSettings.upsert({
    where: { venueId },
    create: { venueId, exchangesEnabled: true },
    update: { exchangesEnabled: true },
  })
  const provider = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    update: {},
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  merchantId = (
    await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: run,
        contactEmail: `${run}@example.test`,
        publicKey: cuid(),
        secretKeyHash: cuid(),
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_test' },
      },
    })
  ).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${run}` } })
  shakeId = (
    await prisma.product.create({
      data: { venueId, sku: `SH-${run}`, name: 'Shake', categoryId: categoria.id, price: D(100), availableOnline: true },
    })
  ).id
  const yoga = (
    await prisma.product.create({
      data: { venueId, sku: `YO-${run}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: D(200) },
    })
  ).id
  const paquete = (name: string, price: number, clases: number) =>
    prisma.creditPack
      .create({ data: { venueId, name, price: D(price), validityDays: 30, items: { create: [{ productId: yoga, quantity: clases }] } } })
      .then(p => p.id)
  paqueteA = await paquete('10 clases', 1000, 10)
  paqueteB = await paquete('5 clases', 500, 5)
  paqueteSinCobrar = await paquete('Nunca cobrado', 700, 7)
  clientaDeOtroNegocio = (await prisma.customer.create({ data: { venueId: otroVenueId, firstName: 'Carla' } })).id
})

afterAll(async () => {
  const venues = [venueId, otroVenueId].filter(Boolean)
  const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: { in: venues } } } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: venueId } } }))
  await step(() => prisma.posSyncIntent.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.paymentEffect.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.onlineOrderCharge.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.walletPassOutbox.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId: { in: venues } } } }))
  await step(() => prisma.exchangeCreditLink.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.exchange.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.inventoryPosting.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.payment.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.order.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.shift.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId: { in: venues } } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.giftCardActivity.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.giftCard.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.product.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.notification.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.giftCardSettings.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.terminal.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.venue.deleteMany({ where: { id: { in: venues } } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

const fotoDe = async (packId: string) =>
  buildCreditPackSnapshot(
    await prisma.creditPack.findUniqueOrThrow({
      where: { id: packId },
      select: {
        id: true,
        name: true,
        price: true,
        currency: true,
        validityDays: true,
        items: { select: { productId: true, quantity: true } },
      },
    }),
  )

type RenglonDePaquete = { packId: string; precio?: number; descuento?: number; titular?: string }

/** Un folio de «Nadie» con la forma de `crearCuentaDelPedidoEnTx`: renglones de paquete (foto + titular) y, si se pide, un shake. */
async function folio(o: { paquetes?: RenglonDePaquete[]; shake?: boolean; equipo?: boolean; vencido?: boolean; tarjeta?: boolean } = {}) {
  const clienta = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
  const paquetes = o.paquetes ?? [{ packId: paqueteA }]
  const fotos = await Promise.all(paquetes.map(r => fotoDe(r.packId)))
  const renglones = paquetes.map((r, i) => ({
    precio: r.precio ?? Number(fotos[i].price),
    descuento: r.descuento ?? 0,
  }))
  const subtotal = renglones.reduce((s, r) => s + r.precio, 0) + (o.shake ? 100 : 0)
  const descuento = renglones.reduce((s, r) => s + r.descuento, 0)
  const total = subtotal - descuento
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      type: 'PICKUP',
      originSystem: 'AVOQADO',
      contratoDePrecio: 'IVA_INCLUIDO',
      customerId: clienta,
      subtotal: D(subtotal),
      discountAmount: D(descuento),
      taxAmount: D(0),
      total: D(total),
      remainingBalance: D(total),
      createdById: staffId,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      orderCustomers: { create: { customerId: clienta, isPrimary: true } },
    },
  })
  const lineas: string[] = []
  for (const [i, r] of paquetes.entries()) {
    const l = await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productId: null,
        productName: fotos[i].name,
        quantity: 1,
        unitPrice: D(renglones[i].precio),
        discountAmount: D(renglones[i].descuento),
        taxAmount: D(0),
        total: D(renglones[i].precio),
        sequence: i,
        creditPackId: r.packId,
        creditPackSnapshot: fotos[i] as unknown as Prisma.InputJsonValue,
        creditPackLineTitular: { create: { venueId, customerId: r.titular ?? clienta } },
      },
    })
    lineas.push(l.id)
  }
  if (o.shake) {
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productId: shakeId,
        productName: 'Shake',
        quantity: 1,
        unitPrice: D(100),
        taxAmount: D(0),
        total: D(100),
        sequence: paquetes.length,
      },
    })
  }
  const online = await prisma.onlineOrder.create({
    data: {
      venueId,
      orderId: orden.id,
      trackingToken: cuid(),
      paymentMode: o.tarjeta ? 'CARD_ONLINE' : 'PAY_AT_PICKUP',
      requiresAcceptance: o.equipo === true,
      channel: o.equipo ? null : 'QR',
      status: 'PENDING_ACCEPTANCE',
      acceptDeadlineAt: o.vencido ? new Date(Date.now() - 60_000) : new Date(Date.now() + 30 * 60_000),
    },
  })
  if (o.tarjeta) {
    const pi = `pi_${cuid()}`
    mockCapturados.set(pi, Math.round(total * 100))
    await prisma.onlineOrderCharge.create({
      data: {
        venueId,
        onlineOrderId: online.id,
        ecommerceMerchantId: merchantId,
        idempotencyKey: cuid(),
        trackingToken: cuid(),
        customerPhone: '+525555000000',
        request: {},
        requestHash: cuid(),
        checkoutExpiresAt: new Date(Date.now() + 30 * 60_000),
        platformFeeBps: 0,
        applicationFeeCents: 0,
        amount: D(total),
        paymentIntentId: pi,
        status: 'AUTHORIZED',
        merchantSnapshot: { connectAccountId: 'acct_test', sandboxMode: true, providerCode: 'STRIPE_CONNECT' },
      },
    })
  }
  return { orderId: orden.id, onlineOrderId: online.id, clienta, lineas, total }
}

/** Lo que recibió la clienta: compras (con su renglón), clases y la marca del paquete. */
async function entregado(orderItemId: string) {
  const compras = await prisma.creditPackPurchase.findMany({ where: { venueId, orderItemId }, include: { itemBalances: true }, take: 5 })
  return { compras: compras.length, clases: compras.flatMap(c => c.itemBalances).reduce((s, b) => s + b.originalQuantity, 0) }
}
const retenido = (orderItemId: string) =>
  prisma.moneyAnomaly.findUnique({
    where: { stripeEventId_category: { stripeEventId: `order-item:${orderItemId}`, category: CREDIT_PACK_LINE_HELD } },
  })
const marca = async (packId: string) => (await prisma.creditPack.findUniqueOrThrow({ where: { id: packId } })).soldInStoreAt
const cuenta = (orderId: string) => prisma.order.findUniqueOrThrow({ where: { id: orderId } })

const efectivoDeLaTpv = (orderId: string, centavos: number) =>
  recordOrderPayment(
    venueId,
    orderId,
    {
      amount: centavos,
      tip: 0,
      method: 'CASH',
      source: 'TPV',
      status: 'COMPLETED',
      splitType: 'FULLPAYMENT',
      staffId,
      idempotencyKey: cuid(),
      paidProductsId: [],
      deviceSerialNumber: serial,
      currency: 'MXN',
      isInternational: false,
    } as any,
    staffId,
  )
const efectivoDelPos = (orderId: string, centavos: number, extra: { idempotencyKey?: string; isOfflineReplay?: boolean } = {}) =>
  payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: extra.idempotencyKey ?? cuid(), ...extra })
async function colaSinRed(orderId: string, centavos: number, id: string) {
  const [ack] = await processIntents({
    venueId,
    staffId,
    deviceId: `aparato-${run}`,
    intents: [{ id, seq: ++seq, type: 'PAY_CASH', payload: { orderId, amountCents: centavos, tipCents: 0, method: 'CASH' } }],
    authorizeIntent: () => true,
  })
  return ack
}
/** Un cobro ya guardado (como lo dejaría un camino de antes de este cambio) y la cuenta pagada, sin pasar por la entrega. */
async function pagadoSinEntrega(orderId: string, monto: number, marcarPagada = true) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: D(monto),
      tipAmount: D(0),
      method: 'CASH',
      source: 'POS',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: D(0),
      feeAmount: D(0),
      netAmount: D(monto),
      processedById: staffId,
    },
  })
  if (marcarPagada)
    await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PAID', paidAmount: D(monto), remainingBalance: D(0) } })
}
/** El barrido nocturno real, sólo con la pasada de paquetes y sólo sobre este negocio (la base desechable la comparten las suites). */
const noche = () =>
  new GiftCardReconciliationJob({
    cron: { start: jest.fn(), stop: jest.fn() },
    buscarCuentasPagadasConPendientes: async () => [],
    buscarSaldosDescuadrados: async () => [],
    buscarCobrosConSaldoSinCanje: async () => [],
    buscarReembolsosSinReverso: async () => [],
    buscarCancelacionesAtoradas: async () => [],
    buscarCandidatasSinRespaldo: async () => [],
    buscarCandidatasEnCero: async () => [],
    // Una sola página sin tope, filtrada a este negocio: ni la paginación ni lo que dejen otras suites se comen los de aquí.
    buscarFoliosConPaquetePorEntregar: async o =>
      o.despuesDe
        ? []
        : (await nocheReal.buscarFoliosConPaquetePorEntregar({ despuesDe: null, limite: 2_147_483_647 })).filter(
            c => c.venueId === venueId,
          ),
  }).runNow()

describe('1 · TPV: cobro de la cuenta (`settleStandalonePaymentInTx`)', () => {
  it('efectivo en la barra que salda el folio entrega una vez: una compra con orderItemId y 10 clases; soldInStoreAt queda puesto', async () => {
    const f = await folio({ shake: true })
    expect(await marca(paqueteA)).toBeNull()
    await efectivoDeLaTpv(f.orderId, 110_000)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    const compra = await prisma.creditPackPurchase.findUniqueOrThrow({ where: { orderItemId: f.lineas[0] } })
    expect(compra.customerId).toBe(f.clienta)
    expect(compra.amountPaid.toFixed(2)).toBe('1000.00')
    expect(await marca(paqueteA)).toBeInstanceOf(Date)
    // La noche que sigue no entrega otra vez.
    await noche()
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('lo que ya se pidió se entrega', () => {
  it('la clase dejó de aceptar paquetes de créditos, se desactivó y se archivó después de pedir: al pagar, entran sus clases', async () => {
    const f = await folio()
    const clase = { venueId, sku: `YO-${run}` }
    await prisma.product.updateMany({ where: clase, data: { allowCreditRedemption: false, active: false, deletedAt: new Date() } })
    try {
      await efectivoDeLaTpv(f.orderId, 100_000)
      expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
      expect(await retenido(f.lineas[0])).toBeNull()
    } finally {
      await prisma.product.updateMany({ where: clase, data: { allowCreditRedemption: true, active: true, deletedAt: null } })
    }
  })
})

describe('2 · TPV: totales tras un cobro suelto (`reconcileOrderFromPayments`)', () => {
  it('cobro suelto conciliado a la cuenta del folio que la salda → entrega', async () => {
    const f = await folio()
    await pagadoSinEntrega(f.orderId, 1000, false)
    await reconcileOrderFromPayments(f.orderId)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('3–4 · POS: abono que salda (`registrarAbonoEnTx`)', () => {
  it('abono parcial no entrega; el abono que salda sí, por su endpoint real (efectivo)', async () => {
    const f = await folio({ shake: true })
    await efectivoDelPos(f.orderId, 60_000)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PARTIAL')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
    expect(await retenido(f.lineas[0])).toBeNull()
    await efectivoDelPos(f.orderId, 50_000)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })

  it('el abono que salda con el saldo de una tarjeta de regalo también entrega', async () => {
    const f = await folio({ shake: true })
    await efectivoDelPos(f.orderId, 100_000)
    const venta = await sembrarVentaDeTarjetas({ venueId, organizationId: orgId, staffId, montos: [100], metodo: 'CASH' })
    const tarjeta = await prisma.giftCard.findUniqueOrThrow({ where: { id: venta.giftCardIds[0] } })
    await payGiftCardBalanceOnOrder(venueId, f.orderId, {
      idempotencyKey: cuid(),
      proof: { kind: 'CODE', code: decryptGiftCardCode(tarjeta.codeEnc) } as never,
      amount: D(100),
      tip: D(0),
      staffId,
      deviceId: null,
    })
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })

  it('POS sin red: la cola reproduce el PAY_CASH que salda dos veces con la misma llave → una sola entrega', async () => {
    const f = await folio()
    const id = cuid()
    expect(await colaSinRed(f.orderId, 100_000, id)).toMatchObject({ status: 'ACKED' })
    expect(await colaSinRed(f.orderId, 100_000, id)).toMatchObject({ status: 'ACKED' })
    expect(await prisma.payment.count({ where: { orderId: f.orderId } })).toBe(1)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('5 · panel: pago manual (`createManualPayment`)', () => {
  it('pago manual de $999.99 a un folio de $1,000 que la caja da por pagado → entrega', async () => {
    const f = await folio()
    await createManualPayment(venueId, staffId, { orderId: f.orderId, amount: '999.99', tipAmount: '0', method: 'CASH', source: 'OTHER' })
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect(await retenido(f.lineas[0])).toBeNull()
  })
})

describe('6 · panel: «Liquidar saldo» (`settleCustomerBalance`)', () => {
  it('«Liquidar saldo» de la clienta que salda el folio → entrega', async () => {
    const f = await folio()
    await settleCustomerBalance(venueId, f.clienta, 'Pagó en caja', staffId)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('7 · panel: «Liquidar todo» (`settleOrder`)', () => {
  it('«Liquidar todo» → entrega', async () => {
    const f = await folio({ shake: true })
    await settleOrder(venueId, f.orderId, 'Pagó en caja', staffId)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('9 · tarjeta en línea (`finishCapture`)', () => {
  it('la captura de una cuenta SIN paquete sigue como hoy (un folio con paquete no se cobra en línea)', async () => {
    const f = await folio({ paquetes: [], shake: true, equipo: true, tarjeta: true })
    expect(await acceptCardOnlineOrder({ venueId, orderId: f.orderId, staffId })).toMatchObject({ outcome: 'OK' })
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await prisma.creditPackPurchase.count({ where: { venueId, orderItem: { orderId: f.orderId } } })).toBe(0)
  })
})

describe('15 · Cambio de producto (`exchangeSalePostingInTx`)', () => {
  it('Cambio sobre una cuenta con paquete: el gancho no entrega dos veces', async () => {
    const f = await folio({ shake: true })
    await efectivoDelPos(f.orderId, 110_000)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    for (let i = 0; i < 2; i++) {
      await prisma.$transaction(async tx => {
        await lockExistingOrderForPayment(tx, { venueId, orderId: f.orderId })
        await exchangeSalePostingInTx(tx as unknown as TxConReintento, venueId, f.orderId, staffId)
      }, ORDER_LOCK_WAIT_BUDGET)
    }
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })

  /** El Cambio real (la operación del POS y el panel): regresan esos renglones y se lleva un shake por cada uno, al mismo precio. */
  const cambiar = async (orderId: string, originalPaymentId: string, orderItemIds: string[]) => {
    const body: CreateExchangeBody = {
      idempotencyKey: cuid(),
      originalPaymentId,
      returned: orderItemIds.map(orderItemId => ({ orderItemId, quantity: 1, restock: false, reason: 'TASTE' })),
      taken: orderItemIds.map(inheritsFromOrderItemId => ({ productId: shakeId, quantity: 1, inheritsFromOrderItemId })),
      settlement: { kind: 'EVEN', method: null, expectedDifferenceCents: 0 },
      staffId,
      deviceId: `aparato-${run}`,
      createdAtLocal: new Date().toISOString(),
    }
    return (await createExchange({ venueId, actorStaffId: staffId, body })).exchange
  }
  const renglonesDeShake = async (orderId: string) =>
    (await prisma.orderItem.findMany({ where: { orderId, creditPackId: null }, orderBy: { sequence: 'asc' }, take: 5 })).map(l => l.id)
  const cobrosDe = async (orderId: string) =>
    (await prisma.payment.findMany({ where: { orderId, type: { not: 'REFUND' } }, orderBy: { createdAt: 'asc' }, take: 5 })).map(p => p.id)

  it('Cambio REAL del shake en un folio pagado con paquete: las clases se entregaron una sola vez, también tras la noche', async () => {
    const f = await folio({ shake: true })
    await efectivoDelPos(f.orderId, 110_000)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })

    const cambio = await cambiar(f.orderId, (await cobrosDe(f.orderId))[0], await renglonesDeShake(f.orderId))

    expect(cambio).toMatchObject({ status: 'COMPLETED', returnedCents: 10_000, takenCents: 10_000 })
    expect((await cuenta(cambio.newOrderId)).paymentStatus).toBe('PAID')
    await noche()
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect(await prisma.creditPackPurchase.count({ where: { venueId, customerId: f.clienta } })).toBe(1)
  })

  describe('el caso de la cuenta en el Cambio', () => {
    /**
     * Folio de $1,200 (shake y galleta de `pieza` pesos, paquete de $1,000 y, si la pieza vale $0, $200 de otra cosa) pagado en dos cobros,
     * con $250 ya devueltos en la terminal: conserva $950 de los $1,000 del paquete. Su caso está abierto, vencido y escalado.
     */
    async function folioConCasoAbierto(pieza: number) {
      const f = await folio({ shake: true })
      const [shake] = await renglonesDeShake(f.orderId)
      await prisma.orderItem.update({ where: { id: shake }, data: { unitPrice: D(pieza), total: D(pieza) } })
      const otro = (precio: number, sequence: number) =>
        prisma.orderItem.create({
          data: {
            orderId: f.orderId,
            productId: shakeId,
            productName: 'Galleta',
            quantity: 1,
            unitPrice: D(precio),
            taxAmount: D(0),
            total: D(precio),
            sequence,
          },
        })
      const galleta = (await otro(pieza, 2)).id
      if (pieza === 0) await otro(200, 3)
      await prisma.order.update({ where: { id: f.orderId }, data: { subtotal: D(1200), total: D(1200), remainingBalance: D(1200) } })
      await efectivoDelPos(f.orderId, 5_000)
      await efectivoDelPos(f.orderId, 115_000)
      expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
      const cobros = await cobrosDe(f.orderId)
      await movimiento(f.orderId, -250, { originalPaymentId: cobros[1] })
      await prisma.$transaction(async tx => {
        await lockExistingOrderForPayment(tx, { venueId, orderId: f.orderId })
        expect(await reglaDelPaquete.recalcularCasoDelPaqueteEnTx(tx, { venueId, orderId: f.orderId, motivo: 'siembra' })).toBe('ABIERTO')
      }, ORDER_LOCK_WAIT_BUDGET)
      const dueAt = new Date(Date.now() - 86_400_000)
      const escalatedAt = new Date(Date.now() - 3_600_000)
      const { id } = await casoDe(f.orderId)
      await prisma.moneyAnomaly.update({ where: { id }, data: { dueAt, escalatedAt } })
      return { ...f, piezas: [shake, galleta], cobros, caso: { id, dueAt, escalatedAt } }
    }
    const movimiento = (orderId: string, pesos: number, processorData?: Prisma.InputJsonValue) =>
      prisma.payment.create({
        data: {
          venueId,
          orderId,
          amount: D(pesos),
          tipAmount: D(0),
          netAmount: D(pesos),
          feeAmount: D(0),
          feePercentage: D(0),
          method: 'CASH',
          source: 'TPV',
          status: 'COMPLETED',
          type: pesos < 0 ? 'REFUND' : 'REGULAR',
          processedById: staffId,
          ...(processorData ? { processorData } : {}),
        },
      })
    const casoDe = async (orderId: string) => {
      const filas = await prisma.moneyAnomaly.findMany({
        where: { category: reglaDelPaquete.CREDIT_PACK_UNBACKED, stripeEventId: reglaDelPaquete.llaveDelCasoDelPaquete(orderId) },
        take: 5,
      })
      expect(filas).toHaveLength(1)
      return filas[0]
    }
    afterEach(() => jest.restoreAllMocks())

    it('Cambio de dos piezas en una cuenta con paquete y caso abierto → el caso queda con su estado final, su plazo y su escalado, recalculado una vez', async () => {
      const f = await folioConCasoAbierto(100)
      // Otra caja cobró el folio de nuevo: los números ya están en regla, pero cobrar no recalcula el caso; lo hace el Cambio.
      await movimiento(f.orderId, 1200)
      const recalculo = jest.spyOn(reglaDelPaquete, 'recalcularCasoDelPaqueteEnTx')

      const cambio = await cambiar(f.orderId, f.cobros[0], f.piezas)

      expect(cambio).toMatchObject({ status: 'COMPLETED', returnedCents: 20_000 })
      expect(cambio.refundPaymentIds).toHaveLength(2) // $50 del primer cobro y $150 del segundo: dos asientos, un recálculo
      expect(recalculo).toHaveBeenCalledTimes(1)
      const caso = await casoDe(f.orderId)
      expect(caso).toMatchObject({
        id: f.caso.id,
        resolutionKind: 'EXPLICADO',
        resolution: `Cambio ${cambio.newOrderNumber}`,
        resolvedBy: staffId,
        dueAt: f.caso.dueAt,
        escalatedAt: f.caso.escalatedAt,
      })
      expect(caso.resolvedAt).toBeInstanceOf(Date)
    })

    it('si la cuenta sigue rota (las piezas costaron $0), el caso sigue abierto con el mismo plazo y escalado, recalculado una vez', async () => {
      const f = await folioConCasoAbierto(0)
      const recalculo = jest.spyOn(reglaDelPaquete, 'recalcularCasoDelPaqueteEnTx')

      expect(await cambiar(f.orderId, f.cobros[0], f.piezas)).toMatchObject({ status: 'COMPLETED', returnedCents: 0 })

      expect(recalculo).toHaveBeenCalledTimes(1)
      expect(await casoDe(f.orderId)).toMatchObject({
        id: f.caso.id,
        resolvedAt: null,
        amount: D(50),
        dueAt: f.caso.dueAt,
        escalatedAt: f.caso.escalatedAt,
      })
    })
  })
})

describe('16 · barrido nocturno (`giftCardReconciliation.job.ts`, pasada de paquetes)', () => {
  it('cuenta PAID sin compra → entrega; con HELD abierto y la condición ya cumplida → entrega y cierra el HELD en la misma tx; con la condición aún fallando → no', async () => {
    const pagada = await folio()
    await pagadoSinEntrega(pagada.orderId, 1000)

    const corta = await folio()
    await pagadoSinEntrega(corta.orderId, 900)

    let r = await noche()
    expect(r).toMatchObject({ fallidas: 0 })
    expect(r.foliosConPaqueteEntregados).toBeGreaterThanOrEqual(1)
    expect(await entregado(pagada.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect(await entregado(corta.lineas[0])).toEqual({ compras: 0, clases: 0 })
    const caso = await retenido(corta.lineas[0])
    expect(caso).toMatchObject({ venueId, resolvedAt: null })
    expect(caso?.observedState).toEqual({ motivo: MOTIVO_SIN_DINERO })
    expect(caso?.expectedState).toMatchObject({ venueId, orderId: corta.orderId, orderItemId: corta.lineas[0], folio: expect.any(String) })

    // Otra noche, sin dinero nuevo: sigue retenido, el mismo caso.
    r = await noche()
    expect(await entregado(corta.lineas[0])).toEqual({ compras: 0, clases: 0 })
    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: `order-item:${corta.lineas[0]}` } })).toBe(1)

    // Llega el resto: la noche entrega y cierra el caso en esa misma transacción.
    await pagadoSinEntrega(corta.orderId, 100, false)
    r = await noche()
    expect(r.foliosConPaqueteEntregados).toBeGreaterThanOrEqual(1)
    expect(await entregado(corta.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect(await retenido(corta.lineas[0])).toMatchObject({
      resolvedBy: 'SYSTEM',
      resolutionKind: 'EXPLICADO',
      resolution: 'Entregado al quedar pagado',
      resolvedAt: expect.any(Date),
    })
  })
})

it('entregar cierra sólo el caso retenido de ese negocio', async () => {
  const f = await folio()
  await prisma.moneyAnomaly.create({
    data: {
      category: CREDIT_PACK_LINE_HELD,
      stripeEventId: `order-item:${f.lineas[0]}`,
      venueId: otroVenueId,
      expectedState: {},
      observedState: {},
    },
  })
  await efectivoDelPos(f.orderId, 100_000)
  expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  expect(await retenido(f.lineas[0])).toMatchObject({ venueId: otroVenueId, resolvedAt: null })
})

describe('17 · efectivo tardío a un folio de «Nadie» vencido', () => {
  it('entrega en la tx del cobro; revivirlo no entrega dos veces', async () => {
    const f = await folio({ vencido: true })
    expect(await expireOnlineOrder({ venueId, orderId: f.orderId })).toMatchObject({ outcome: 'OK', status: 'EXPIRED' })
    await efectivoDelPos(f.orderId, 100_000, { isOfflineReplay: true })
    expect((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: f.onlineOrderId } })).status).toBe('EXPIRED')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    await syncPaidClosedFolios({ venueId }, () => new Date())
    expect((await prisma.onlineOrder.findUniqueOrThrow({ where: { id: f.onlineOrderId } })).status).not.toBe('EXPIRED')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
  })
})

describe('dos cajas cobran a la vez dos folios con los mismos dos paquetes', () => {
  sinReintentoPorInterbloqueo()

  it('es la primera venta de los dos y los renglones van al revés: no se traban, los dos quedan pagados y con sus clases', async () => {
    const [x, y] = await Promise.all(
      ['Nuevo X', 'Nuevo Y'].map(name =>
        prisma.creditPack.create({
          data: {
            venueId,
            name,
            price: D(1000),
            validityDays: 30,
            items: { create: [{ product: { connect: { venueId_sku: { venueId, sku: `YO-${run}` } } }, quantity: 10 }] },
          },
        }),
      ),
    )
    const uno = await folio({ paquetes: [{ packId: x.id }, { packId: y.id }] })
    const otro = await folio({ paquetes: [{ packId: y.id }, { packId: x.id }] })
    // Otra transacción tiene los dos paquetes hasta que las dos cajas esperan. `NO KEY`: las compras (llave foránea) pasan; la marca no.
    await enFila(
      tx => tx.$queryRaw`SELECT id FROM "CreditPack" WHERE id IN (${x.id}, ${y.id}) FOR NO KEY UPDATE`,
      [uno, otro].map(f => () => efectivoDeLaTpv(f.orderId, 200_000)),
    )
    for (const f of [uno, otro]) {
      expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
      for (const l of f.lineas) expect(await entregado(l)).toEqual({ compras: 1, clases: 10 })
    }
    expect(await marca(x.id)).toBeInstanceOf(Date)
    expect(await marca(y.id)).toBeInstanceOf(Date)
  })
})

describe('condición 4 · el renglón del paquete intacto', () => {
  it('renglón del paquete con descuento colado → retiene con CREDIT_PACK_LINE_HELD', async () => {
    const f = await folio({ paquetes: [{ packId: paqueteA, descuento: 100 }] })
    await efectivoDelPos(f.orderId, 90_000)
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
    expect((await retenido(f.lineas[0]))?.observedState).toEqual({ motivo: MOTIVO_CON_DESCUENTO })
    // Retener también es «este negocio ya vendió un paquete en su tienda».
    expect(await marca(paqueteA)).toBeInstanceOf(Date)
  })

  it('dos paquetes, uno válido y otro con precio distinto al de su foto → sólo el válido recibe compra; el otro queda retenido sin clases', async () => {
    const f = await folio({ paquetes: [{ packId: paqueteA }, { packId: paqueteB, precio: 600 }] })
    await efectivoDelPos(f.orderId, 160_000)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect(await entregado(f.lineas[1])).toEqual({ compras: 0, clases: 0 })
    expect((await retenido(f.lineas[1]))?.observedState).toEqual({ motivo: MOTIVO_CON_DESCUENTO })
    expect(await retenido(f.lineas[0])).toBeNull()
  })

  it('dos paquetes: uno devuelto con la puerta y el otro retenido ya corregido → el barrido entrega el retenido aunque lo conservado ya no cubra los dos', async () => {
    const f = await folio({ paquetes: [{ packId: paqueteA }, { packId: paqueteB, titular: clientaDeOtroNegocio }] })
    await efectivoDelPos(f.orderId, 150_000)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect((await retenido(f.lineas[1]))?.observedState).toEqual({ motivo: 'la titular no es clienta del negocio' })
    // «Devolver paquete» de A (Task 19): su compra REFUNDED y el dinero fuera de la cuenta.
    await prisma.creditPackPurchase.update({ where: { orderItemId: f.lineas[0] }, data: { status: 'REFUNDED' } })
    await prisma.payment.create({
      data: {
        venueId,
        orderId: f.orderId,
        amount: D(-1000),
        tipAmount: D(0),
        method: 'CASH',
        source: 'OTHER',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: D(0),
        feeAmount: D(0),
        netAmount: D(-1000),
      },
    })
    // Se corrige la titular de B.
    await prisma.creditPackLineTitular.update({ where: { orderItemId: f.lineas[1] }, data: { customerId: f.clienta } })
    await noche()
    expect(await entregado(f.lineas[1])).toEqual({ compras: 1, clases: 5 })
    expect(await retenido(f.lineas[1])).toMatchObject({ resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO' })
  })
})

describe('✗ · lo que NO entrega', () => {
  it('✗ captura afuera sobre un pedido rechazado (card/release.service.ts) → NO entrega', async () => {
    const f = await folio({ equipo: true, tarjeta: true })
    await prisma.onlineOrder.update({ where: { id: f.onlineOrderId }, data: { status: 'REJECTED', rejectedAt: new Date() } })
    const cargo = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { onlineOrderId: f.onlineOrderId } })
    await prisma.onlineOrderCharge.update({ where: { id: cargo.id }, data: { status: 'RELEASING' } })
    expect(await releaseCharge(cargo.id)).toBe('CAPTURED_OUTSIDE')
    expect((await cuenta(f.orderId)).paymentStatus).toBe('PAID')
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
    // Ni la noche: «Mi equipo» no entrega.
    await noche()
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
    expect(await retenido(f.lineas[0])).toBeNull()
  })

  it('✗ folio cerrado que recibe dinero sin revivir (notarDineroEnFolioCerradoEnTx) → NO entrega', async () => {
    const f = await folio({ vencido: true })
    expect(await expireOnlineOrder({ venueId, orderId: f.orderId })).toMatchObject({ outcome: 'OK' })
    await pagadoSinEntrega(f.orderId, 1000, false)
    await prisma.$transaction(async tx => {
      await lockExistingOrderForPayment(tx, { venueId, orderId: f.orderId })
      await notarDineroEnFolioCerradoEnTx(tx, {
        venueId,
        orderId: f.orderId,
        entra: D(1000),
        source: 'WEB',
        reabierta: false,
        canal: 'prueba',
      })
    }, ORDER_LOCK_WAIT_BUDGET)
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
  })

  it('folio con paquete creado y nunca cobrado → soldInStoreAt sigue en null', async () => {
    const f = await folio({ paquetes: [{ packId: paqueteSinCobrar }] })
    await noche()
    expect(await entregado(f.lineas[0])).toEqual({ compras: 0, clases: 0 })
    expect(await marca(paqueteSinCobrar)).toBeNull()
  })
})

describe('los renglones que pasa quien cobra deciden si hay que preguntar por el paquete', () => {
  const gancho = (orderId: string, items?: Parameters<typeof alQuedarPagadaEnTx>[1]['items']) =>
    prisma.$transaction(
      tx => alQuedarPagadaEnTx(tx as unknown as TxConReintento, { venueId, orderId, staffId, items }),
      ORDER_LOCK_WAIT_BUDGET,
    )

  it('una lista vacía o sin `creditPackId` no dice que no haya: se pregunta y se entrega', async () => {
    for (const items of [undefined, [], [{ giftCardId: null }], [{ giftCardId: null, creditPackId: null }, { giftCardId: null }]]) {
      const f = await folio()
      await pagadoSinEntrega(f.orderId, 1000)
      expect((await gancho(f.orderId, items)).paquetes).toEqual({ delivered: 1, held: 0 })
      expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    }
  })

  it('con un renglón de paquete entre los que pasa, se entrega', async () => {
    const f = await folio({ shake: true })
    await pagadoSinEntrega(f.orderId, 1100)
    const items = await prisma.orderItem.findMany({ where: { orderId: f.orderId }, take: 5 })
    expect((await gancho(f.orderId, items)).paquetes).toEqual({ delivered: 1, held: 0 })
  })

  it('dinero que llega a una venta ya pagada (el cobro sólo pasa el renglón de tarjeta de regalo, aquí ninguno) → entrega lo retenido', async () => {
    const f = await folio()
    await pagadoSinEntrega(f.orderId, 900)
    await noche()
    expect(await retenido(f.lineas[0])).toMatchObject({ resolvedAt: null })
    await efectivoDelPos(f.orderId, 10_000, { isOfflineReplay: true })
    expect(await entregado(f.lineas[0])).toEqual({ compras: 1, clases: 10 })
    expect((await retenido(f.lineas[0]))?.resolvedAt).not.toBeNull()
  })
})

describe('una cuenta sin paquete se porta como hoy', () => {
  it('una cuenta sin paquete: alQuedarPagadaEnTx da lo mismo que activarSobres… y paquetes = null', async () => {
    const f = await folio({ paquetes: [], shake: true })
    await pagadoSinEntrega(f.orderId, 100)
    const [sobres, gancho] = await prisma.$transaction(async tx => {
      await lockExistingOrderForPayment(tx, { venueId, orderId: f.orderId })
      const t = tx as unknown as TxConReintento
      return [
        await activarSobresDeCuentaPagadaEnTx(t, { venueId, orderId: f.orderId, staffId }),
        await alQuedarPagadaEnTx(t, { venueId, orderId: f.orderId, staffId }),
      ]
    }, ORDER_LOCK_WAIT_BUDGET)
    expect(gancho).toEqual({ ...sobres, paquetes: null })
    expect(sobres).toEqual({ activated: [] })
  })
})
