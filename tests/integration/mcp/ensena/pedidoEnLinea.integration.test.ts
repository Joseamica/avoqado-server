/**
 * hz:39ee10e9:D9 · `online_order_respond`: qué se cobra, qué se le regresa a quien pidió y qué se le avisa, dicho antes del «sí».
 * La tarjeta (Stripe) y los avisos al cliente son dobles de prueba.
 */
let banco: 'cobra' | 'rechaza' | 'no contesta' | 'ya la cobró' = 'cobra'
jest.mock('@/services/payments/provider-registry', () => ({
  getProvider: () => {
    const estado = (paymentIntentId: string, amountReceivedCents = 0) => ({
      sessionStatus: null,
      paymentIntentId,
      piStatus: amountReceivedCents ? 'succeeded' : 'canceled',
      amountCapturableCents: 0,
      amountReceivedCents,
      captureBefore: null,
      card: { brand: 'visa', last4: '4242', funding: 'credit' },
      paymentMethodType: 'card',
    })
    const alSoltar = async (_m: unknown, a: any) => {
      if (banco === 'no contesta') throw new Error('Stripe no contestó')
      return estado(a.paymentIntentId, banco === 'ya la cobró' ? 20_000 : 0)
    }
    return {
      capture: async (_m: unknown, a: any) => estado(a.paymentIntentId, banco === 'cobra' ? a.amountCents : 0),
      voidAuthorization: alSoltar,
      getAuthorization: alSoltar,
    }
  },
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({ notifyOrderEvent: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
import cuid from 'cuid'
import { differenceInCalendarDays } from 'date-fns'
import { es } from 'date-fns/locale'
import { formatInTimeZone, toZonedTime } from 'date-fns-tz'
import { registerOnlineOrderingTools } from '@/mcp/tools/onlineOrdering'
import { getInboxOrder, type InboxOrder } from '@/services/online-ordering/inbox.service'
import { MOTIVO_BENEFICIO_REGRESADO } from '@/services/online-ordering/cortesiaDeFolio'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import type { Cambio } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, enZ, laFila, mundoDelAsistente, porDentro } from './_mundo'

const mundo = mundoDelAsistente('pedido-en-linea', registerOnlineOrderingTools)
const MIN = 60_000
const ZONA = 'America/Mexico_City'
const RESPONDE = 'online_order_respond'
let productId: string
let claseId: string
let merchantId: string
let n = 0

beforeAll(async () => {
  const { venueId, key } = mundo.m
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: key } })).id
  productId = (await prisma.product.create({ data: { venueId, categoryId, name: 'Licuado', sku: 'LIC', price: 200 } })).id
  claseId = (await prisma.product.create({ data: { venueId, categoryId, name: 'Yoga', sku: 'YOGA', price: 200, type: 'CLASS' } })).id
  await prisma.onlineOrderingSettings.create({ data: { venueId } })
  const providerId = (
    await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
  ).id
  merchantId = (
    await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: key,
        contactEmail: `${key}@example.test`,
        publicKey: cuid(),
        secretKeyHash: cuid(),
        providerId,
        providerCredentials: { connectAccountId: 'acct_prueba' },
      },
    })
  ).id
})
beforeEach(() => {
  banco = 'cobra'
  jest.mocked(notifyOrderEvent).mockClear()
})
afterEach(async () => {
  const v = { where: { venueId: mundo.m.venueId } }
  await prisma.walletPassOutbox.deleteMany(v)
  await prisma.creditTransaction.deleteMany(v)
  await prisma.creditPackPurchase.deleteMany(v)
  await prisma.creditPack.deleteMany(v)
  await prisma.kdsOrder.deleteMany(v)
  await prisma.inventoryPosting.deleteMany(v)
  await prisma.venueTransaction.deleteMany(v)
  await prisma.payment.deleteMany(v)
  await prisma.onlineOrderCharge.deleteMany(v)
  await prisma.onlineOrder.deleteMany(v)
  await prisma.order.deleteMany(v)
  await prisma.stampReward.deleteMany(v)
  await prisma.stampCard.deleteMany(v)
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId: mundo.m.venueId } } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId: mundo.m.venueId } } })
  await prisma.discount.deleteMany(v)
  await prisma.reservation.deleteMany(v)
  await prisma.classSession.deleteMany(v)
  await prisma.customer.deleteMany(v)
})
afterAll(async () => {
  if (!mundo.m) return
  await prisma.ecommerceMerchant.deleteMany({ where: { venueId: mundo.m.venueId } })
  await prisma.onlineOrderingSettings.deleteMany({ where: { venueId: mundo.m.venueId } })
  await prisma.product.deleteMany({ where: { venueId: mundo.m.venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId: mundo.m.venueId } })
})

type Beneficio = 'puntos' | 'premio' | 'cupon' | 'descuento'
/** Un pedido de Ana López de $200, menos sus beneficios de $50 cada uno. Vence en 30 minutos. */
async function pedido(
  o: {
    beneficios?: Beneficio[]
    creditos?: number
    tarjeta?: boolean
    folio?: boolean
    total?: number
    estado?: 'PENDING_ACCEPTANCE' | 'ACCEPTED' | 'READY' | 'AWAITING_ARRIVAL'
    pagado?: boolean
    vence?: Date
    linea?: Record<string, unknown>
  } = {},
) {
  const { venueId } = mundo.m
  const beneficios = o.beneficios ?? []
  const total = o.total ?? 200 - 50 * beneficios.length
  const customerId = (
    await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'López', loyaltyPoints: 10 }, select: { id: true } })
  ).id
  const orderNumber = `P${++n}${cuid().slice(-5).toUpperCase()}`
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber,
      source: 'WEB',
      type: 'PICKUP',
      customerId,
      customerName: 'Ana López',
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: 200,
      discountAmount: 200 - total,
      taxAmount: 0,
      total,
      paidAmount: o.pagado ? total : 0,
      remainingBalance: o.pagado ? 0 : total,
      status: o.estado && o.estado !== 'PENDING_ACCEPTANCE' ? 'CONFIRMED' : 'PENDING',
      paymentStatus: o.pagado ? 'PAID' : 'PENDING',
      orderCustomers: { create: { customerId, isPrimary: true } },
      items: { create: { productId, productName: 'Licuado', quantity: 1, unitPrice: 200, taxAmount: 0, total: 200 } },
      ...(o.pagado
        ? {
            payments: {
              create: {
                venueId,
                amount: total,
                feePercentage: 0,
                feeAmount: 0,
                netAmount: total,
                method: 'CREDIT_CARD',
                status: 'COMPLETED',
              },
            },
          }
        : {}),
    },
  })
  const filas = {} as Record<Beneficio, string>
  const ids = {} as Record<Beneficio, string>
  for (const b of beneficios) {
    const fila = { orderId: order.id, type: 'FIXED_AMOUNT' as const, name: b, value: 50, amount: 50 }
    if (b === 'puntos') {
      ids[b] = (await prisma.loyaltyTransaction.create({ data: { customerId, type: 'REDEEM', points: -500, orderId: order.id } })).id
      filas[b] = (await prisma.orderDiscount.create({ data: { ...fila, loyaltyTransactionId: ids[b] } })).id
    } else if (b === 'premio') {
      filas[b] = (await prisma.orderDiscount.create({ data: fila })).id
      const carta = await prisma.stampCard.create({
        data: { customerId, venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
      })
      ids[b] = (
        await prisma.stampReward.create({
          data: {
            stampCardId: carta.id,
            customerId,
            venueId,
            rewardType: 'FIXED_AMOUNT',
            rewardValue: 50,
            rewardLabel: 'Café gratis',
            status: 'REDEEMED',
            redeemedAt: new Date(),
            orderDiscountId: filas[b],
          },
        })
      ).id
    } else {
      const d = await prisma.discount.create({
        data: {
          venueId,
          name: 'Lunes feliz',
          type: 'FIXED_AMOUNT',
          value: 50,
          scope: 'ORDER',
          active: true,
          maxTotalUses: 5,
          currentUses: 3,
        },
      })
      ids[b] = d.id
      const couponCodeId =
        b === 'cupon' ? (await prisma.couponCode.create({ data: { discountId: d.id, code: `ANA${n}`, maxUses: 1 } })).id : null
      filas[b] = (await prisma.orderDiscount.create({ data: { ...fila, name: d.name, discountId: d.id, couponCodeId } })).id
    }
  }
  let saldoId = ''
  let compraId = ''
  if (o.creditos) {
    const pack = await prisma.creditPack.create({ data: { venueId, name: 'Diez clases', price: 1500 } })
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId,
        creditPackId: pack.id,
        amountPaid: 1500,
        status: 'ACTIVE',
        itemBalances: { create: { productId: claseId, originalQuantity: 10, remainingQuantity: 4 } },
      },
      include: { itemBalances: true },
    })
    saldoId = compra.itemBalances[0].id
    compraId = compra.id
    await prisma.creditTransaction.create({
      data: {
        venueId,
        customerId,
        creditPackPurchaseId: compra.id,
        creditItemBalanceId: saldoId,
        type: 'REDEEM',
        quantity: -o.creditos,
        orderId: order.id,
      },
    })
  }
  const vence = o.vence ?? new Date(Date.now() + 30 * MIN)
  const online = await prisma.onlineOrder.create({
    data: {
      venueId,
      orderId: order.id,
      trackingToken: cuid(),
      paymentMode: o.tarjeta ? 'CARD_ONLINE' : 'PAY_AT_PICKUP',
      requiresAcceptance: !o.folio,
      status: o.estado ?? 'PENDING_ACCEPTANCE',
      acceptDeadlineAt: vence,
      ...o.linea,
    },
  })
  const paymentIntentId = `pi_${cuid()}`
  if (o.tarjeta)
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
        checkoutExpiresAt: new Date(Date.now() + 30 * MIN),
        platformFeeBps: 0,
        applicationFeeCents: 0,
        amount: total,
        paymentIntentId,
        status: o.pagado ? 'CAPTURED' : 'AUTHORIZED',
        ...(o.pagado ? { capturedAt: new Date(), capturedAmount: total } : {}),
        merchantSnapshot: { connectAccountId: 'acct_prueba', sandboxMode: true, providerCode: 'STRIPE_CONNECT' },
      },
    })
  return {
    orderId: order.id,
    onlineId: online.id,
    orderNumber,
    customerId,
    filas,
    ids,
    saldoId,
    compraId,
    paymentIntentId,
    vence,
    total,
    cupon: `ANA${n}`,
  }
}
type Pedido = Awaited<ReturnType<typeof pedido>>

/** Una clase de hoy que ya empezó y termina en dos horas, con su reserva. */
async function claseDeHoy() {
  const { venueId } = mundo.m
  const termina = new Date(Date.now() + 120 * MIN)
  const clase = { startsAt: new Date(Date.now() - 10 * MIN), endsAt: termina, duration: 130 }
  const { id: classSessionId } = await prisma.classSession.create({ data: { venueId, productId: claseId, capacity: 10, ...clase } })
  const { id: reservaId } = await prisma.reservation.create({
    data: {
      venueId,
      classSessionId,
      productId: claseId,
      confirmationCode: cuid(),
      blockedEndsAt: termina,
      status: 'CONFIRMED',
      statusLog: [],
      ...clase,
    },
  })
  return { reservaId, termina }
}

/** Con el día si no es hoy: la suite también corre cerca de la medianoche. */
const alas = (f: Date) => {
  const dias = differenceInCalendarDays(toZonedTime(f, ZONA), toZonedTime(new Date(), ZONA))
  const dia = dias === 0 ? '' : dias === 1 ? 'mañana ' : `el ${formatInTimeZone(f, ZONA, 'd MMM', { locale: es })} `
  return `${dia}a las ${formatInTimeZone(f, ZONA, 'HH:mm')}`
}
const pide = (p: Pedido, action: string, mas: Record<string, unknown> = {}) => ({
  venueId: mundo.m.venueId,
  orderId: p.orderId,
  action,
  ...mas,
})
const estado = (p: Pedido, de: string, a: string): Efecto => ({
  tabla: 'OnlineOrder',
  es: { orderId: p.orderId },
  de: { status: de },
  a: { status: a },
})
const cargo = (p: Pedido, de: string, a: string): Efecto => ({
  tabla: 'OnlineOrderCharge',
  es: { onlineOrderId: p.onlineId, amount: p.total },
  de: { status: de },
  a: { status: a },
})
/** Se le pidió el cobro al banco, una sola vez. */
const cobrada = (p: Pedido, a: string, mas: Record<string, unknown> = {}): Efecto => ({
  ...cargo(p, 'AUTHORIZED', a),
  de: { status: 'AUTHORIZED', attempts: 0 },
  a: { status: a, attempts: 1, ...mas },
})
const cuenta = (p: Pedido, de: string, a: string): Efecto => ({
  tabla: 'Order',
  es: { id: p.orderId, total: p.total },
  de: { status: de },
  a: { status: a },
})
/** El beneficio vuelve y su fila se queda en la cuenta anulada como cortesía del mismo importe: el precio que vio no cambia. */
const cortesia = (p: Pedido, b: Beneficio, enlace?: string): Efecto => ({
  tabla: 'OrderDiscount',
  es: { id: p.filas[b], orderId: p.orderId, amount: 50 },
  de: { isComp: false, ...(enlace ? { [enlace]: expect.any(String) } : {}) },
  a: { isComp: true, compReason: MOTIVO_BENEFICIO_REGRESADO, ...(enlace ? { [enlace]: null } : {}) },
})
const vuelvenPuntos = (p: Pedido): Efecto[] => [
  { tabla: 'Customer', es: { id: p.customerId, firstName: 'Ana' }, de: { loyaltyPoints: 10 }, a: { loyaltyPoints: 510 } },
  { tabla: 'LoyaltyTransaction', es: { customerId: p.customerId, orderId: p.orderId }, a: { type: 'ADJUST', points: 500 } },
  cortesia(p, 'puntos', 'loyaltyTransactionId'),
]
const vuelvePremio = (p: Pedido): Efecto[] => [
  {
    tabla: 'StampReward',
    es: { id: p.ids.premio, customerId: p.customerId, rewardLabel: 'Café gratis' },
    de: { status: 'REDEEMED', orderDiscountId: p.filas.premio },
    a: { status: 'PENDING', orderDiscountId: null },
  },
  cortesia(p, 'premio'),
]
const vuelveElUso = (p: Pedido): Efecto[] => [
  { tabla: 'Discount', es: { id: p.ids.descuento, name: 'Lunes feliz' }, de: { currentUses: 3 }, a: { currentUses: 2 } },
  cortesia(p, 'descuento', 'discountId'),
]
const vuelvenCreditos = (p: Pedido, cuantos: number): Efecto[] => [
  { tabla: 'CreditItemBalance', es: { id: p.saldoId }, de: { remainingQuantity: 4 }, a: { remainingQuantity: 4 + cuantos } },
  {
    tabla: 'CreditTransaction',
    es: { customerId: p.customerId, orderId: p.orderId, creditItemBalanceId: p.saldoId, creditPackPurchaseId: p.compraId },
    a: { type: 'REFUND', quantity: cuantos },
  },
]
const INTERNO = (p: Pedido): NonNullable<Caso['interno']> => ({
  'OnlineOrder.staffAnsweredAt': 'la hora en que alguien del negocio contestó',
  'OnlineOrder.rejectedAt': 'la hora del rechazo, ahora mismo',
  'OnlineOrder.cancelledAt': 'la hora de la cancelación, ahora mismo',
  'OnlineOrder.cancelledBy': 'quien confirma',
  'OnlineOrder.acceptedAt': 'la hora de aceptarlo, ahora mismo',
  'OnlineOrder.readyAt': 'la hora de marcarlo, ahora mismo',
  'OnlineOrder.completedAt': 'la hora de marcarlo, ahora mismo',
  'OnlineOrder.estimatedReadyAt': 'los minutos que se dijeron, contados desde ahora',
  'Order.completedAt': 'la hora de cerrarla, ahora mismo',
  'Order.kitchenPendingAt': 'el aviso interno para armar la comanda',
  'LoyaltyTransaction.reason': 'el motivo que lee el negocio en el historial',
  'LoyaltyTransaction.createdById': [expect.any(String), 'quien confirma'],
  'CreditTransaction.reason': 'el motivo que lee el negocio en el historial',
  'OnlineOrderCharge.releasedAt': 'la hora de soltarla, ahora mismo',
  'OnlineOrderCharge.capturedAt': 'la hora del cobro, ahora mismo',
  'OnlineOrderCharge.lastError': 'por qué no pasó, para soporte',
  'Payment.method': 'la tarjeta que dejó',
  'Payment.cardBrand': 'la tarjeta que dejó',
  'Payment.maskedPan': 'la tarjeta que dejó',
  'Payment.source': 'entró por la tienda en línea',
  'Payment.fundsFlow': 'lo deposita Avoqado',
  'Payment.processor': 'la tarjeta en línea entra por Stripe',
  'Payment.idempotencyKey': 'la llave del cobro',
  ...porDentro('Payment', ['feeAmount', 'feePercentage'], 'lo que retiene Avoqado, que aquí es 0'),
  ...porDentro('InventoryPosting', ['effectKind', 'sourceKind', 'skipReason', 'payloadSnapshot'], 'el vale que descuenta las existencias'),
  'InventoryPosting.status': ['SKIPPED', 'este negocio no lleva existencias: el vale nace omitido'],
  'Order.loyaltyStaffId': [mundo.m.owner, 'quien confirma'],
  'WalletPassOutbox.customerId': [p.customerId, 'de quien pidió'],
  WalletPassOutbox: 'el aviso para que su tarjeta digital se ponga al día',
  KdsOrder: 'la comanda de lo que se prepara',
  KdsOrderItem: 'la comanda de lo que se prepara',
})
/** Lo que la herramienta ya devolvía en `preview`, sin cambios. */
const ficha = (p: Pedido, accion: string, mas: Record<string, unknown> = {}) => ({
  preview: {
    accion,
    pedido: p.orderNumber,
    cliente: 'Ana López',
    total: p.total,
    platillos: ['1 × Licuado'],
    efecto: expect.any(String),
    ...mas,
  },
})
const avisado = (p: Pedido, ...eventos: string[]) => ({
  leer: () =>
    jest
      .mocked(notifyOrderEvent)
      .mock.calls.filter(([id]) => id === p.orderId)
      .map(([, e]) => e),
  es: eventos,
})
const base = (p: Pedido, ...eventos: string[]) => ({
  c: mundo.c,
  interno: INTERNO(p),
  // «por $200.00» es lo que ya decía el pedido: ni se guarda ni cambia.
  conocidos: [mundo.m.venueId, mundo.m.owner, p.orderId, p.onlineId, p.customerId, `$${p.total.toFixed(2)}`],
  mandado: avisado(p, ...eventos),
})
const vence = (p: Pedido) => ({
  dice: `Vence ${alas(p.vence)}: si nadie lo acepta antes, se cancela solo.`,
  regla: 'lo cierra el barrido de pedidos vencidos: tests/integration/online-ordering/lifecycle',
})

const rechaza = (p: Pedido, motivo: string, porque: string) => ({
  dice: `Rechazar el pedido ${p.orderNumber} de Ana L. por $${p.total.toFixed(2)}, ${porque}: se cancela y se le avisa que no se le cobró nada.`,
  guarda: [
    { ...estado(p, 'PENDING_ACCEPTANCE', 'REJECTED'), a: { status: 'REJECTED', rejectReason: motivo } },
    cuenta(p, 'PENDING', 'CANCELLED'),
  ],
})
const quedoRechazado = (p: Pedido, mas = '') => ({
  ok: true,
  status: 'REJECTED',
  estimatedReadyAt: null,
  mensaje: `Se rechazó el pedido ${p.orderNumber} de Ana L. y se le avisa que no se le cobró nada.${mas}`,
})

const YA_SE_SOLTO = ' Lo apartado en su tarjeta ya se liberó: a esa tarjeta no se le cobró nada.'
const FALTAN = ' Falta que se pongan al día las existencias: es aparte, y aquí todavía no se confirma.'

ensena(
  'online_order_respond',
  'rechazar · regresa sus puntos',
  ['venueId', 'orderId', 'action=REJECT', 'reason=OUT_OF_ITEMS', 'note'],
  async () => {
    const p = await pedido({ beneficios: ['puntos'] })
    return {
      ...base(p, 'REJECTED'),
      pedir: pide(p, 'REJECT', { reason: 'OUT_OF_ITEMS', note: 'sin fresa' }),
      mensaje: [
        rechaza(p, 'OUT_OF_ITEMS', 'porque se agotó algo de lo que pidió'),
        {
          dice: 'Se guarda tu nota: «sin fresa».',
          guarda: { tabla: 'OnlineOrder', es: { orderId: p.orderId }, de: { rejectNote: null }, a: { rejectNote: 'sin fresa' } },
        },
        { dice: 'Ana L. recupera los 500 puntos que usó en el pedido.', guarda: vuelvenPuntos(p) },
      ],
      datos: ficha(p, 'RECHAZAR', { motivo: 'OUT_OF_ITEMS', nota: 'sin fresa' }),
      contesta: quedoRechazado(p, ' Ana L. recuperó los 500 puntos que usó en el pedido.'),
    }
  },
)

ensena('online_order_respond', 'rechazar · con tarjeta y premio', ['venueId', 'orderId', 'action=REJECT', 'reason=CLOSED'], async () => {
  const p = await pedido({ beneficios: ['premio'], tarjeta: true })
  return {
    ...base(p, 'REJECTED'),
    pedir: pide(p, 'REJECT', { reason: 'CLOSED' }),
    mensaje: [
      rechaza(p, 'CLOSED', 'porque el negocio está cerrado'),
      { dice: 'Lo apartado en su tarjeta se libera: no se le cobra nada.', guarda: cargo(p, 'AUTHORIZED', 'RELEASED') },
      { dice: 'Ana L. recupera el premio «Café gratis» que usó en el pedido.', guarda: vuelvePremio(p) },
    ],
    datos: ficha(p, 'RECHAZAR', { motivo: 'CLOSED', nota: null }),
    contesta: quedoRechazado(p, `${YA_SE_SOLTO} Ana L. recuperó el premio «Café gratis» que usó en el pedido.`),
  }
})

ensena('online_order_respond', 'rechazar · sin nada que regresar', ['venueId', 'orderId', 'action=REJECT', 'reason=TOO_BUSY'], async () => {
  const p = await pedido()
  return {
    ...base(p, 'REJECTED'),
    pedir: pide(p, 'REJECT', { reason: 'TOO_BUSY' }),
    mensaje: [rechaza(p, 'TOO_BUSY', 'porque hay demasiados pedidos')],
    datos: ficha(p, 'RECHAZAR', { motivo: 'TOO_BUSY', nota: null }),
    contesta: quedoRechazado(p),
  }
})

ensena('online_order_respond', 'rechazar · regresa su cupón', ['venueId', 'orderId', 'action=REJECT', 'reason=OTHER'], async () => {
  const p = await pedido({ beneficios: ['cupon'] })
  return {
    ...base(p, 'REJECTED'),
    pedir: pide(p, 'REJECT', { reason: 'OTHER' }),
    mensaje: [
      rechaza(p, 'OTHER', 'por otro motivo'),
      { dice: `Ana L. recupera el cupón ${p.cupon} que usó en el pedido.`, guarda: cortesia(p, 'cupon', 'couponCodeId') },
    ],
    datos: ficha(p, 'RECHAZAR', { motivo: 'OTHER', nota: null }),
    contesta: quedoRechazado(p, ` Ana L. recuperó el cupón ${p.cupon} que usó en el pedido.`),
    interno: { ...INTERNO(p), 'OrderDiscount.discountId': 'el cupón suelta también su descuento' },
  }
})

const prepara = (p: Pedido, minutos: number, efectos: Efecto[]) => ({
  dice: `Aceptar el pedido ${p.orderNumber} de Ana L. por $${p.total.toFixed(2)}: pasa a preparación y se le avisa que estará listo en unos ${minutos} minutos.`,
  guarda: [estado(p, 'PENDING_ACCEPTANCE', 'ACCEPTED'), ...efectos],
})
/** Para cuándo estará nace al aceptarlo: se contesta la hora que quedó guardada. */
const quedoAceptado =
  (p: Pedido, mas = '') =>
  (guardado: Cambio[]) => ({
    ok: true,
    status: 'ACCEPTED',
    estimatedReadyAt: enZ(laFila(guardado, 'OnlineOrder').estimatedReadyAt),
    mensaje: `Ya se prepara el pedido ${p.orderNumber} de Ana L. y se le avisa.${mas}`,
  })
const siNoPasa = 'Si el banco no acepta el cobro, el pedido se rechaza solo y no se le cobra nada'

ensena('online_order_respond', 'aceptar · se paga al recoger', ['venueId', 'orderId', 'action=ACCEPT', 'estimatedMinutes'], async () => {
  const p = await pedido({ beneficios: ['puntos'] })
  return {
    ...base(p, 'ACCEPTED'),
    pedir: pide(p, 'ACCEPT', { estimatedMinutes: 25 }),
    mensaje: [
      prepara(p, 25, [cuenta(p, 'PENDING', 'CONFIRMED')]),
      { dice: 'Se cobra al recogerlo.', sigueIgual: { tabla: 'Order', es: { id: p.orderId, paymentStatus: 'PENDING', paidAmount: 0 } } },
      vence(p),
    ],
    datos: ficha(p, 'ACEPTAR', { minutos: 25 }),
    contesta: quedoAceptado(p),
  }
})

ensena('online_order_respond', 'aceptar · con tarjeta', ['venueId', 'orderId', 'action=ACCEPT'], async () => {
  const p = await pedido({ tarjeta: true })
  return {
    ...base(p, 'ACCEPTED'),
    pedir: pide(p, 'ACCEPT'),
    mensaje: [
      prepara(p, 15, []),
      {
        dice: 'Se cobran $200.00 a la tarjeta que dejó apartada; cuenta para la visita y los puntos de Ana L., y las existencias.',
        guarda: [
          cobrada(p, 'CAPTURED', { capturedAmount: 200 }),
          {
            tabla: 'Payment',
            es: { orderId: p.orderId, venueId: mundo.m.venueId, ecommerceMerchantId: merchantId, processorId: p.paymentIntentId },
            a: { amount: 200, tipAmount: 0, netAmount: 200, status: 'COMPLETED' },
          },
          {
            tabla: 'Order',
            es: { id: p.orderId, customerId: p.customerId },
            de: { paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: 200, loyaltyEligibleAt: null, status: 'PENDING' },
            a: {
              paymentStatus: 'PAID',
              paidAmount: 200,
              remainingBalance: 0,
              loyaltyEligibleAt: expect.any(String),
              status: 'CONFIRMED',
            },
          },
          { tabla: 'InventoryPosting', es: { orderId: p.orderId }, a: {} },
        ],
      },
      { dice: `${siNoPasa}.`, regla: 'lo decide el banco: caso «el banco no la acepta»' },
      vence(p),
    ],
    datos: ficha(p, 'ACEPTAR', { minutos: 15 }),
    contesta: quedoAceptado(
      p,
      ' Se cobraron $200.00 a su tarjeta. Falta que se pongan al día la visita y los puntos de Ana L., y las existencias: es aparte, y aquí todavía no se confirma.',
    ),
  }
})

ensena('online_order_respond', 'aceptar · el banco no la acepta', ['venueId', 'orderId', 'action=ACCEPT'], async () => {
  const p = await pedido({ tarjeta: true, beneficios: ['puntos'], creditos: 2 })
  banco = 'rechaza'
  const suyo = 'los 500 puntos y 2 créditos de su paquete (Yoga)'
  return {
    ...base(p, 'REJECTED'),
    pedir: pide(p, 'ACCEPT'),
    mensaje: [
      {
        dice: `Aceptar el pedido ${p.orderNumber} de Ana L. por $150.00: pasa a preparación y se le avisa que estará listo en unos 15 minutos.`,
        regla: 'sólo si el banco acepta el cobro: caso «con tarjeta»',
      },
      {
        dice: 'Se cobran $150.00 a la tarjeta que dejó apartada; cuenta para la visita y los puntos de Ana L., y las existencias.',
        regla: 'sólo si el banco acepta el cobro: caso «con tarjeta»',
      },
      {
        dice: `${siNoPasa}: Ana L. recupera ${suyo} que usó en el pedido.`,
        guarda: [
          { ...estado(p, 'PENDING_ACCEPTANCE', 'REJECTED'), a: { status: 'REJECTED', rejectReason: 'PAYMENT_FAILED' } },
          cuenta(p, 'PENDING', 'CANCELLED'),
          cobrada(p, 'CAPTURE_FAILED'),
          ...vuelvenPuntos(p),
          ...vuelvenCreditos(p, 2),
        ],
      },
      vence(p),
    ],
    datos: ficha(p, 'ACEPTAR', { minutos: 15 }),
    contesta: {
      ok: false,
      status: 'REJECTED',
      error: `No se pudo cobrar la tarjeta: el pedido se rechazó.${YA_SE_SOLTO} Ana L. recuperó ${suyo} que usó en el pedido.`,
    },
  }
})

ensena('online_order_respond', 'aceptar · su premio lo dejó en $0', ['venueId', 'orderId', 'action=ACCEPT'], async () => {
  const p = await pedido({ beneficios: ['premio'], total: 0 })
  return {
    ...base(p, 'ACCEPTED'),
    pedir: pide(p, 'ACCEPT'),
    mensaje: [
      prepara(p, 15, []),
      {
        dice: 'No hay nada que cobrar: queda pagado y cuenta para las existencias.',
        guarda: [
          {
            tabla: 'Order',
            es: { id: p.orderId, total: 0, paidAmount: 0 },
            de: { paymentStatus: 'PENDING', status: 'PENDING' },
            a: { paymentStatus: 'PAID', status: 'COMPLETED' },
          },
          { tabla: 'InventoryPosting', es: { orderId: p.orderId }, a: {} },
        ],
      },
      vence(p),
    ],
    datos: ficha(p, 'ACEPTAR', { minutos: 15 }),
    contesta: quedoAceptado(p, FALTAN),
  }
})

ensena('online_order_respond', 'cancelar regresa el descuento y sus créditos', ['venueId', 'orderId', 'action=CANCEL'], async () => {
  const p = await pedido({ estado: 'ACCEPTED', beneficios: ['descuento'], creditos: 1 })
  const suyo = 'el uso del descuento «Lunes feliz» y 1 crédito de su paquete (Yoga)'
  return {
    ...base(p, 'CANCELLED'),
    pedir: pide(p, 'CANCEL'),
    mensaje: [
      {
        dice: `Cancelar el pedido ${p.orderNumber} de Ana L. por $150.00: su cuenta se cancela y se le avisa.`,
        guarda: [estado(p, 'ACCEPTED', 'CANCELLED_BY_STAFF'), cuenta(p, 'CONFIRMED', 'CANCELLED')],
      },
      { dice: `Ana L. recupera ${suyo} que usó en el pedido.`, guarda: [...vuelveElUso(p), ...vuelvenCreditos(p, 1)] },
    ],
    datos: ficha(p, 'CANCELAR'),
    contesta: {
      ok: true,
      status: 'CANCELLED_BY_STAFF',
      estimatedReadyAt: null,
      mensaje: `Se canceló el pedido ${p.orderNumber} de Ana L. y se le avisa. Ana L. recuperó ${suyo} que usó en el pedido.`,
    },
  }
})

ensena('online_order_respond', 'marcar listo', ['venueId', 'orderId', 'action=READY'], async () => {
  const p = await pedido({ estado: 'ACCEPTED' })
  return {
    ...base(p, 'READY'),
    pedir: pide(p, 'READY'),
    mensaje: [
      {
        dice: `Marcar listo el pedido ${p.orderNumber} de Ana L.: se le avisa que ya puede recogerlo.`,
        guarda: [estado(p, 'ACCEPTED', 'READY'), cuenta(p, 'CONFIRMED', 'READY')],
      },
    ],
    datos: ficha(p, 'LISTO'),
    contesta: {
      ok: true,
      status: 'READY',
      estimatedReadyAt: null,
      mensaje: `Quedó listo el pedido ${p.orderNumber} de Ana L. y se le avisa que ya puede recogerlo.`,
    },
  }
})

ensena('online_order_respond', 'marcar entregado', ['venueId', 'orderId', 'action=DELIVERED'], async () => {
  const p = await pedido({ estado: 'READY', pagado: true })
  return {
    ...base(p),
    pedir: pide(p, 'DELIVERED'),
    mensaje: [
      {
        dice: `Marcar entregado el pedido ${p.orderNumber} de Ana L.: queda cerrado.`,
        guarda: [estado(p, 'READY', 'COMPLETED'), cuenta(p, 'CONFIRMED', 'COMPLETED')],
      },
    ],
    datos: ficha(p, 'ENTREGADO'),
    contesta: { ok: true, status: 'COMPLETED', estimatedReadyAt: null, mensaje: `El pedido ${p.orderNumber} de Ana L. quedó entregado.` },
  }
})

ensena('online_order_respond', 'preparar ya', ['venueId', 'orderId', 'action=PREPARE_NOW'], async () => {
  const { reservaId, termina } = await claseDeHoy()
  const p = await pedido({ estado: 'AWAITING_ARRIVAL', pagado: true, folio: true, linea: { salidaDeReservaId: reservaId } })
  const { salida } = (await getInboxOrder({ venueId: mundo.m.venueId, orderId: p.orderId })) as InboxOrder
  return {
    ...base(p, 'ACCEPTED'),
    pedir: pide(p, 'PREPARE_NOW'),
    mensaje: [
      {
        dice: `Preparar ya el pedido ${p.orderNumber} de Ana L.: su clase termina ${alas(termina)}, pero se manda a preparar en este momento, no ${alas(new Date(salida!.sale!))}, y se le avisa.`,
        guarda: estado(p, 'AWAITING_ARRIVAL', 'ACCEPTED'),
      },
    ],
    datos: ficha(p, 'PREPARAR YA', { nota: null }),
    contesta: quedoAceptado(p),
    interno: { ...INTERNO(p), 'OnlineOrder.arrivedAt': 'la hora en que salió a prepararse, ahora mismo' },
  }
})

ensena(
  'online_order_respond',
  'ya se entregó sin registrar la llegada',
  ['venueId', 'orderId', 'action=DELIVERED_NO_ARRIVAL'],
  async () => {
    const vencio = new Date(Date.now() - 5 * MIN)
    const p = await pedido({
      estado: 'AWAITING_ARRIVAL',
      pagado: true,
      tarjeta: true,
      folio: true,
      linea: { pickupDeadlineAt: vencio, noArrivalAt: vencio },
    })
    return {
      ...base(p),
      pedir: pide(p, 'DELIVERED_NO_ARRIVAL'),
      mensaje: [
        {
          dice: `Marcar entregado el pedido ${p.orderNumber} de Ana L.: ya se cobraron $200.00 a su tarjeta y venció ${alas(vencio)} sin que nadie registrara su llegada.`,
          guarda: [estado(p, 'AWAITING_ARRIVAL', 'COMPLETED'), cuenta(p, 'CONFIRMED', 'COMPLETED')],
        },
        {
          dice: 'Con tu sí queda dicho que se lo llevó, y cuenta para las existencias.',
          guarda: { tabla: 'InventoryPosting', es: { orderId: p.orderId }, a: {} },
        },
        {
          dice: 'No mueve dinero, no manda comanda y no se le avisa.',
          sigueIgual: { tabla: 'Payment', es: { orderId: p.orderId, amount: 200, status: 'COMPLETED' } },
        },
      ],
      datos: ficha(p, 'YA SE ENTREGÓ'),
      contesta: {
        ok: true,
        status: 'COMPLETED',
        estimatedReadyAt: null,
        mensaje: `El pedido ${p.orderNumber} de Ana L. quedó entregado.${FALTAN}`,
      },
    }
  },
)

describe('la tarjeta, como quedó y no como se pidió', () => {
  const responde = async (p: Pedido, action: string, mas = {}) => {
    const vista = await mundo.c.call(RESPONDE, pide(p, action, mas))
    // Los dos textos dicen lo mismo: antes uno prometía cobrar lo que el otro soltaba.
    expect(vista.preview.efecto).toBe(vista.mensaje)
    return {
      vista,
      hecho: await mundo.c.call(RESPONDE, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }),
    }
  }

  it.each([
    ['no contesta', ' Todavía no se confirma que se haya liberado lo apartado en su tarjeta: se sigue intentando solo.', 'RELEASING'],
    [
      'ya la cobró',
      ' OJO: su tarjeta ya se había cobrado en el Stripe del negocio y no se liberó: revisa si hay que devolvérselo.',
      'CAPTURED',
    ],
  ] as const)('🔴 al rechazarlo, Stripe %s: lo dice', async (como, dice, status) => {
    const p = await pedido({ tarjeta: true })
    banco = como
    expect((await responde(p, 'REJECT', { reason: 'CLOSED' })).hecho).toEqual(quedoRechazado(p, dice))
    expect(await prisma.onlineOrderCharge.findFirst({ where: { onlineOrderId: p.onlineId } })).toMatchObject({ status })
  })

  it('🔴 ya estaba pagado por otro lado: no dice que cobrará la tarjeta, y al terminar dice que se liberó', async () => {
    const p = await pedido({ tarjeta: true })
    await prisma.order.update({ where: { id: p.orderId }, data: { paymentStatus: 'PAID', paidAmount: 200, remainingBalance: 0 } })
    const { vista, hecho } = await responde(p, 'ACCEPT')
    expect(vista.mensaje).toContain('Ya está pagado: lo apartado en su tarjeta se libera.')
    expect(vista.mensaje).not.toContain('Se cobra')
    expect(hecho.mensaje).toBe(`Ya se prepara el pedido ${p.orderNumber} de Ana L. y se le avisa.${YA_SE_SOLTO}`)
  })

  it('🔴 con un abono por otro lado: dice que no se acepta y que sólo se libera', async () => {
    const p = await pedido({ tarjeta: true })
    await prisma.order.update({ where: { id: p.orderId }, data: { paymentStatus: 'PARTIAL', paidAmount: 50, remainingBalance: 150 } })
    const { vista, hecho } = await responde(p, 'ACCEPT')
    expect(vista.mensaje).toContain('ya tiene un pago por otro medio, así que no se acepta; sólo se libera lo apartado en su tarjeta.')
    expect(vista.mensaje).not.toContain('Se cobra')
    expect(hecho).toMatchObject({ ok: false, code: 'ORDER_HAS_PAYMENTS' })
    expect(hecho.error).toMatch(new RegExp(`usa el reembolso de la cuenta\\.${YA_SE_SOLTO}$`))
    expect(await prisma.onlineOrderCharge.findFirst({ where: { onlineOrderId: p.onlineId } })).toMatchObject({ status: 'RELEASED' })
  })

  it('🔴 con un abono por otro lado y la tarjeta ya cobrada a mano en Stripe: avisa que hay que revisarla', async () => {
    const p = await pedido({ tarjeta: true })
    banco = 'ya la cobró'
    await prisma.order.update({ where: { id: p.orderId }, data: { paymentStatus: 'PARTIAL', paidAmount: 50, remainingBalance: 150 } })
    const { hecho } = await responde(p, 'ACCEPT')
    expect(hecho).toMatchObject({ ok: false, code: 'ORDER_HAS_PAYMENTS' })
    expect(hecho.error).toMatch(/OJO: su tarjeta ya se había cobrado en el Stripe del negocio/)
  })

  it.each([
    ['al rechazarlo', 'REJECT', { reason: 'CLOSED' }, {}],
    ['al aceptarlo con un abono', 'ACCEPT', {}, { paymentStatus: 'PARTIAL', paidAmount: 50, remainingBalance: 150 }],
    ['al aceptarlo ya pagado', 'ACCEPT', {}, { paymentStatus: 'PAID', paidAmount: 200, remainingBalance: 0 }],
    ['al aceptarlo cobrándola', 'ACCEPT', {}, {}],
  ] as const)(
    '🔴 %s, no se pudo leer en qué quedó la tarjeta: lo dice, y no que «se sigue intentando»',
    async (_c, action, mas, cuenta) => {
      const p = await pedido({ tarjeta: true })
      await prisma.order.update({ where: { id: p.orderId }, data: cuenta })
      const vista = await mundo.c.call(RESPONDE, pide(p, action, mas))
      const real = prisma.onlineOrderCharge.findFirst.bind(prisma.onlineOrderCharge)
      const leer = jest
        .spyOn(prisma.onlineOrderCharge, 'findFirst')
        .mockImplementation(((a: any) => (a.where?.onlineOrder ? Promise.reject(new Error('se cayó la conexión')) : real(a))) as any)
      const hecho = await mundo.c.call(RESPONDE, {
        ...{ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken },
      })
      leer.mockRestore()
      const dicho = hecho.mensaje ?? hecho.error
      expect(dicho).toContain('No pude leer en qué quedó lo apartado en su tarjeta: revisa el pedido antes de pedirle otro pago')
      expect(dicho).not.toMatch(/se sigue intentando|Ya estaba pagado|Se cobraron/)
    },
  )

  it('🔴 la terminan de pagar por otra vía después de leerlo: no dice que se cobró la tarjeta', async () => {
    const p = await pedido({ tarjeta: true })
    const vista = await mundo.c.call(RESPONDE, pide(p, 'ACCEPT'))
    expect(vista.mensaje).toContain('Se cobran $')
    const hecho = await confirmarMientras(mundo.c, RESPONDE, vista, tx =>
      tx.order.update({ where: { id: p.orderId }, data: { paymentStatus: 'PAID', paidAmount: 200, remainingBalance: 0 } }),
    )
    expect(hecho.mensaje).toBe(
      `Ya se prepara el pedido ${p.orderNumber} de Ana L. y se le avisa. Ya estaba pagado por otra vía.${YA_SE_SOLTO}`,
    )
  })
})

describe('lo que ya no se puede', () => {
  const responde = (p: Pedido, action: string, mas = {}) => mundo.c.call(RESPONDE, pide(p, action, mas))

  it('si le devolvieron sus puntos mientras se leía, no se aplica y pide otra vista previa', async () => {
    const p = await pedido({ beneficios: ['puntos'] })
    await comprobarQueSeDetiene(mundo.c, RESPONDE, {
      pedir: pide(p, 'REJECT', { reason: 'CLOSED' }),
      entretanto: () => prisma.orderDiscount.delete({ where: { id: p.filas.puntos } }),
    })
  })

  it('con dinero no se rechaza ni se cancela, vencido no se acepta y sin cobrar no se entrega: se dice sin pedir el «sí»', async () => {
    const vencido = await pedido({ vence: new Date(Date.now() - MIN) })
    const abonado = await pedido({ pagado: true })
    const preparado = await pedido({ pagado: true, estado: 'ACCEPTED' })
    const sinCobrar = await pedido({ estado: 'READY' })
    for (const [p, action, mas, dice] of [
      [vencido, 'ACCEPT', {}, `Este pedido venció ${alas(vencido.vence)} sin que nadie lo aceptara. No se aplicó nada.`],
      [abonado, 'REJECT', { reason: 'CLOSED' }, expect.stringContaining('ya tiene un cobro')],
      [preparado, 'CANCEL', {}, expect.stringContaining('ya tiene un cobro')],
      [sinCobrar, 'DELIVERED', {}, 'Cobra el pedido antes de marcarlo entregado.'],
    ] as const) {
      const r = await responde(p, action, mas)
      expect(r).toMatchObject({ ok: false, error: dice })
      expect(r).not.toHaveProperty('requiresConfirmation')
    }
  })

  it('un premio al que ya le faltan sellos no se promete de vuelta', async () => {
    const p = await pedido({ beneficios: ['premio'] })
    await prisma.stampCard.updateMany({ where: { customerId: p.customerId }, data: { stampsEarned: 6 } })
    expect((await responde(p, 'REJECT', { reason: 'CLOSED' })).mensaje).toContain(
      'No recupera el premio «Café gratis»: a su tarjeta le faltan sellos y vuelve a tenerlo al completarla.',
    )
  })
})
