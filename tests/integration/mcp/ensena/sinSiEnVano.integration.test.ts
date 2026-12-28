/** hz:3d4be3d8:D1 · Cuentas, cobros, tienda en línea y lealtad: el asistente no pide un «sí» para algo que el SERVIDOR rechaza. */
// Stripe se revisa después de la caja; aquí no se le pregunta a nadie.
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  ...jest.requireActual('@/services/online-ordering/card/refund.service'),
  revisarStripeAntesDeOtroMedio: jest.fn(async () => null),
}))

import { registerAccountingTools } from '@/mcp/tools/accounting'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { registerDeliveryChannelTools } from '@/mcp/tools/deliveryChannels'
import { registerDiscountTools } from '@/mcp/tools/discounts'
import { registerGiftCardTools } from '@/mcp/tools/giftCards'
import { registerLoyaltyTools } from '@/mcp/tools/loyalty'
import { registerOnlineOrderingTools } from '@/mcp/tools/onlineOrdering'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerPaymentLinkTools } from '@/mcp/tools/paymentLinks'
import { registerServiceChargeTools } from '@/mcp/tools/service-charges'
import { registerTableTools } from '@/mcp/tools/tables'
import prisma from '@/utils/prismaClient'
import type { Prisma } from '@prisma/client'
import { sembrarVentaDeTarjetas } from '../../giftCards/sembrarTarjetasDeRegalo'
import { agregarRenglon, categoria, orden } from '../../commission/_mundoComisiones'
import { mundoDelAsistente } from './_mundo'
import { sinSiEnVano } from './_sinSiEnVano'

afterAll(async () => {
  if (!mundo.m) return
  const where = { venueId: mundo.m.venueId }
  await prisma.table.updateMany({ where, data: { currentOrderId: null } })
  await prisma.onlineOrderCardRefundReversal.deleteMany({ where })
  await prisma.onlineOrderCardRefund.deleteMany({ where })
  await prisma.onlineOrderCharge.deleteMany({ where })
  await prisma.onlineOrder.deleteMany({ where })
  await prisma.onlineOrderingSettings.deleteMany({ where })
  // La libreta del saldo sólo se escribe: en esta base desechable se quita sin sus candados, con su negocio.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.giftCardActivity.deleteMany({ where })
    await tx.giftCard.deleteMany({ where })
  })
  await prisma.payment.deleteMany({ where })
  await prisma.order.deleteMany({ where })
  await prisma.table.deleteMany({ where })
  await prisma.serviceCharge.deleteMany({ where })
  await prisma.deliveryChannelLink.deleteMany({ where })
  await prisma.paymentLink.deleteMany({ where })
  await prisma.ecommerceMerchant.deleteMany({ where })
  await prisma.creditPackPurchase.deleteMany({ where })
  await prisma.creditPack.deleteMany({ where })
  await prisma.discount.deleteMany({ where })
  await prisma.loyaltyConfig.deleteMany({ where })
  await prisma.fiscalEmisor.deleteMany({ where })
})
const mundo = mundoDelAsistente('sin-si', (s, scope) => {
  for (const registrar of [
    registerAccountingTools,
    registerCreditPackTools,
    registerDeliveryChannelTools,
    registerDiscountTools,
    registerGiftCardTools,
    registerLoyaltyTools,
    registerOnlineOrderingTools,
    registerOrderTools,
    registerPaymentLinkTools,
    registerServiceChargeTools,
    registerTableTools,
  ])
    registrar(s, scope)
})

const DIA = 86_400_000
let n = 0
const v = () => ({ venueId: mundo.m.venueId })
const cliente = (firstName: string) => prisma.customer.create({ data: { ...v(), firstName, lastName: 'Prueba' } })
/** Una cuenta abierta de $50 por producto. */
async function cuenta(productos: string[], datos: Prisma.OrderUncheckedUpdateInput = {}) {
  const id = await orden(mundo.m, { subtotal: 0 })
  const categoryId = await categoria(mundo.m)
  for (const productName of productos) {
    const item = await agregarRenglon(mundo.m, id, { precio: 50, categoryId })
    await prisma.orderItem.update({ where: { id: item }, data: { productName } })
  }
  const total = productos.length * 50
  const data = { status: 'PENDING', paymentStatus: 'PENDING', completedAt: null, paidAmount: 0, remainingBalance: total, ...datos } as const
  return prisma.order.update({ where: { id }, data, include: { items: true } })
}
async function mesa(currentOrderId: string | null) {
  const number = `M${++n}`
  const t = await prisma.table.create({ data: { ...v(), number, capacity: 4, qrCode: `${mundo.m.key}-${number}`, currentOrderId } })
  if (currentOrderId) await prisma.order.update({ where: { id: currentOrderId }, data: { tableId: t.id } })
  return t
}
async function canal() {
  const proveedor = await prisma.paymentProvider.upsert({
    where: { code: 'MERCADO_PAGO' },
    create: { code: 'MERCADO_PAGO', name: 'Mercado Pago', type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  const clave = `${mundo.m.key}-${++n}`
  return prisma.ecommerceMerchant.create({
    data: {
      ...{ ...v(), channelName: clave, businessName: 'Canal', contactEmail: `${clave}@example.test`, providerId: proveedor.id },
      ...{ publicKey: `pk_${clave}`, secretKeyHash: `sk_${clave}`, providerCredentials: {}, active: true, chargesEnabled: true },
    },
  })
}

// ─── Cuentas ───────────────────────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'cancel_unpaid_order',
  'la cuenta es de una mesa',
  { error: 'Esta cuenta es de una mesa: cancélala desde el POS, en la mesa («Cancelar cuenta»).', code: 'ORDER_IS_TABLE' },
  async () => {
    const o = await cuenta(['Café'])
    await mesa(o.id)
    return {
      pide: { orderId: o.id, reason: 'Se abrió por error' },
      corregido: async () => ({ orderId: (await cuenta(['Café'])).id }),
    }
  },
)
sinSiEnVano(
  mundo,
  'void_table_check_item',
  'es el único producto de la mesa',
  {
    error: 'Es el único producto de la cuenta. Para quitarlo usa «Cancelar cuenta», o manda primero lo que lo reemplaza y luego cancélalo.',
  },
  async () => {
    const o = await cuenta(['Café'])
    const { number } = await mesa(o.id)
    return {
      pide: { number, item: 'Café', reason: 'Se pidió por error' },
      corregido: async () => {
        await agregarRenglon(mundo.m, o.id, { precio: 50, categoryId: await categoria(mundo.m) })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'review_pending_courtesy',
  'la cuenta ya está pagada',
  { error: 'La cuenta ya no está abierta y sin pagos. Vuelve a revisarla.' },
  async () => {
    const o = await cuenta(['Café'], { paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: 50, remainingBalance: 0 })
    const externalId = `venta-${++n}-${mundo.m.key}`
    await prisma.order.update({ where: { id: o.id }, data: { externalId } })
    const renglon = await prisma.orderItem.update({ where: { id: o.items[0].id }, data: { externalId: 'renglon-1' } })
    const linea = { externalId: 'renglon-1', productId: renglon.productId, quantity: 1, modifierIds: [] }
    return {
      pide: {
        ...{ originalPaymentKey: `pago-${externalId}`, externalId, expectedAmount: 0, expectedTip: 0 },
        lines: [{ ...linea, isCortesia: true, cortesiaReason: 'Cortesía de gerente' }],
      },
      corregido: async () => {
        const data = { paymentStatus: 'PENDING', status: 'PENDING', paidAmount: 0, remainingBalance: 50 } as const
        await prisma.order.update({ where: { id: o.id }, data })
        return {}
      },
    }
  },
)
sinSiEnVano(mundo, 'apply_service_charge', 'la cuenta ya lo tiene', { error: 'Ese cobro ya está aplicado a la cuenta' }, async () => {
  const o = await cuenta(['Café'])
  const cobro = (name: string) => prisma.serviceCharge.create({ data: { ...v(), name, type: 'FIXED_AMOUNT', value: 150 } })
  const [descorche, otro] = [await cobro('Descorche'), await cobro('Servicio de grupo')]
  await prisma.orderServiceCharge.create({
    data: { orderId: o.id, serviceChargeId: descorche.id, name: 'Descorche', type: 'FIXED_AMOUNT', value: 150, amount: 150 },
  })
  return { pide: { orderId: o.id, serviceChargeId: descorche.id }, corregido: { serviceChargeId: otro.id } }
})
sinSiEnVano(
  mundo,
  'save_service_charge',
  '$150 fijos que pasarían a 150 %',
  { error: 'El porcentaje debe ser un número entero entre 1 y 100.' },
  async () => {
    const { id } = await prisma.serviceCharge.create({ data: { ...v(), name: `Fijo ${++n}`, type: 'FIXED_AMOUNT', value: 150 } })
    return { pide: { serviceChargeId: id, type: 'PERCENTAGE' }, corregido: { value: 15 } }
  },
)

// ─── Ligas, tarjetas de regalo y devoluciones ──────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'create_payment_link',
  'pasa del máximo',
  { error: 'El máximo por liga de pago es $50,000.00. Divide el cobro en dos ligas.' },
  async () => {
    await canal()
    return { pide: { title: 'Anticipo', amount: 50001 }, corregido: { amount: 50000 } }
  },
)
sinSiEnVano(
  mundo,
  'create_customer_payment_link',
  'pasa del máximo',
  { error: 'El máximo por liga de pago es $50,000.00. Divide el cobro en dos ligas.' },
  async () => {
    await canal()
    const { id } = await cliente('Liga')
    return { pide: { customerId: id, title: 'Anticipo', amount: 50001 }, corregido: { amount: 50000 } }
  },
)
it('create_customer_payment_link · la liga ya se creó con esa llave y luego bajó el máximo: se vuelve a ver y contesta la misma', async () => {
  await canal()
  const { id: customerId } = await cliente('Repetida')
  const args = { ...v(), customerId, title: 'Equipo', amount: 51000, creationKey: `equipo-${mundo.m.key}` }
  const pedir = async () => {
    const previa = await mundo.c.call('create_customer_payment_link', args)
    expect(previa).toMatchObject({ requiresConfirmation: true })
    const { confirmationArguments, confirmationToken } = previa as { confirmationArguments: object; confirmationToken: string }
    return mundo.c.call('create_customer_payment_link', { ...confirmationArguments, confirm: true, confirmationToken })
  }
  const maximo = process.env.STRIPE_MAX_CHARGE_MXN_CENTS
  process.env.STRIPE_MAX_CHARGE_MXN_CENTS = '6000000'
  let primera
  try {
    primera = await pedir()
  } finally {
    if (maximo === undefined) delete process.env.STRIPE_MAX_CHARGE_MXN_CENTS
    else process.env.STRIPE_MAX_CHARGE_MXN_CENTS = maximo
  }
  expect(primera).toMatchObject({ ok: true })
  expect(await pedir()).toEqual(primera)
  expect(await prisma.paymentLink.count({ where: { ...v(), customerId } })).toBe(1)
})
sinSiEnVano(
  mundo,
  'add_customer_to_payment_link',
  'la liga está archivada',
  { error: 'No se puede editar una liga de pago archivada' },
  async () => {
    const { id: customerId } = await cliente('Archivada')
    const { id: linkId } = await prisma.paymentLink.create({
      data: {
        ...{ ...v(), shortCode: `L${Date.now().toString(36)}`, ecommerceMerchantId: (await canal()).id, createdById: mundo.m.owner },
        ...{ title: 'Anticipo', amountType: 'FIXED', amount: 100, status: 'ARCHIVED' },
      },
    })
    return {
      pide: { linkId, customerId },
      corregido: async () => {
        await prisma.paymentLink.update({ where: { id: linkId }, data: { status: 'ACTIVE' } })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'manage_gift_card',
  'el saldo pasaría de $10,000',
  { error: expect.stringContaining('10,000') },
  async () => {
    const { giftCardIds } = await sembrarVentaDeTarjetas({
      ...{ ...v(), organizationId: mundo.m.orgId, staffId: mundo.m.owner, montos: [9900], metodo: 'CASH' },
    })
    const t = await prisma.giftCard.update({ where: { id: giftCardIds[0] }, data: { status: 'ACTIVE', activatedAt: new Date() } })
    return {
      pide: {
        ...{ last4: t.codeLast4, cardRef: t.id, action: 'adjust', direction: 'add', amount: 101, reason: 'OTHER', note: 'Ajuste de saldo' },
        idempotencyKey: `regalo-${Date.now()}`,
      },
      corregido: { amount: 100 },
    }
  },
  'con-llave',
)
sinSiEnVano(
  mundo,
  'online_order_card_refund_resolve',
  'en efectivo sin caja abierta',
  { error: 'Abre caja para devolver en efectivo.', code: 'CASH_DRAWER_NOT_OPEN' },
  async () => {
    const o = await cuenta(['Café'], { paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: 50, remainingBalance: 0 })
    const clave = `${mundo.m.key}-${++n}`
    const pedido = await prisma.onlineOrder.create({
      data: { ...v(), orderId: o.id, paymentMode: 'CARD_ONLINE', trackingToken: `t-${clave}`, acceptDeadlineAt: new Date() },
    })
    const cargo = await prisma.onlineOrderCharge.create({
      data: {
        ...{
          ...v(),
          onlineOrderId: pedido.id,
          ecommerceMerchantId: (await canal()).id,
          idempotencyKey: clave,
          trackingToken: `t-${clave}`,
        },
        ...{ customerPhone: '5500000000', request: {}, requestHash: 'x', checkoutExpiresAt: new Date(), amount: 50, platformFeeBps: 0 },
        ...{ applicationFeeCents: 0, merchantSnapshot: {}, status: 'CAPTURED', paymentIntentId: `pi_${clave}`, capturedAmount: 50 },
      },
    })
    const devolucion = await prisma.onlineOrderCardRefund.create({
      data: {
        ...{
          ...v(),
          chargeId: cargo.id,
          key: clave,
          amountCents: 5000,
          reason: 'CANCELLED_ORDER',
          staffId: mundo.m.owner,
          requestHash: 'x',
        },
        ...{ status: 'REVERSED', stripeRefundId: `re_${clave}` },
      },
    })
    await prisma.onlineOrderCardRefundReversal.create({
      data: { ...v(), cardRefundId: devolucion.id, stripeRefundId: `re_${clave}`, amountCents: 5000, feeCents: 0, detectedAt: new Date() },
    })
    return { pide: { orderId: o.id, refundId: devolucion.id, method: 'CASH' }, corregido: { method: 'BANK_TRANSFER' } }
  },
  'solo-vista',
)

// ─── Tienda en línea y Rappi ───────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'online_ordering_pause',
  'la tienda no está configurada',
  { error: 'La tienda en línea de este negocio todavía no está configurada.', code: 'ONLINE_ORDERING_NOT_CONFIGURED' },
  async () => ({
    pide: { minutes: 15 },
    corregido: async () => {
      await prisma.onlineOrderingSettings.create({ data: { ...v(), enabled: true, acceptsPayAtPickup: true, acceptsCardOnline: true } })
      return {}
    },
  }),
)
sinSiEnVano(
  mundo,
  'online_ordering_configure',
  'apagaría las dos formas de pago',
  { error: 'Activa al menos un medio de pago para recibir pedidos.', code: 'NO_PAYMENT_MODE' },
  async () => {
    const activa = { enabled: true, acceptsPayAtPickup: true, acceptsCardOnline: true }
    await prisma.onlineOrderingSettings.upsert({ where: v(), create: { ...v(), ...activa }, update: activa })
    return {
      pide: { changes: { acceptsPayAtPickup: false, acceptsCardOnline: false } },
      corregido: { changes: { acceptsCardOnline: false } },
    }
  },
)
sinSiEnVano(
  mundo,
  'rappi_disconnect',
  'hay un pedido en curso',
  { error: 'Tienes 1 pedido de Rappi en curso; termínalo antes de desconectar.', code: 'RAPPI_PEDIDOS_EN_CURSO' },
  async () => {
    const { id: linkId } = await prisma.deliveryChannelLink.create({
      data: { ...v(), provider: 'RAPPI', externalLocationId: `r-${mundo.m.key}`, webhookSecret: 'x', status: 'ACTIVE', config: {} },
    })
    const o = await cuenta(['Café'], { deliveryChannelLinkId: linkId })
    return {
      pide: { linkId },
      corregido: async () => {
        await prisma.order.update({ where: { id: o.id }, data: { status: 'COMPLETED' } })
        return {}
      },
    }
  },
  'solo-vista',
)

// ─── Contabilidad ──────────────────────────────────────────────────────────────────────────────────────────
for (const herramienta of ['close_accounting_period', 'reopen_accounting_period'])
  sinSiEnVano(mundo, herramienta, 'sin datos fiscales', { needsFiscalSetup: true }, async () => {
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { rfc: null } })
    return {
      pide: { period: '2026-11' },
      corregido: async () => {
        await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { rfc: 'SSV010101AB1' } })
        return {}
      },
    }
  })

// ─── Lealtad, paquetes y descuentos ────────────────────────────────────────────────────────────────────────
const programa = (datos: object = {}) =>
  prisma.loyaltyConfig.upsert({ where: v(), create: { ...v(), active: true, ...datos }, update: { active: true, ...datos } })
sinSiEnVano(mundo, 'configure_loyalty', '1,000 puntos por peso', { error: 'Los puntos por peso no pueden pasar de 999.99' }, async () => {
  await programa()
  return { pide: { pointsPerDollar: 1000 }, corregido: { pointsPerDollar: 2 } }
})
sinSiEnVano(
  mundo,
  'configure_wallet_card',
  'el color no es un color',
  { error: 'El color "backgroundColor" debe venir como #RRGGBB (por ejemplo #7ADD2C). Llegó: "rojo".' },
  async () => {
    await programa({ stampsEnabled: true })
    return { pide: { backgroundColor: 'rojo' }, corregido: { backgroundColor: '#AA0000' } }
  },
)
sinSiEnVano(
  mundo,
  'adjust_stamps',
  'más sellos que la meta',
  { error: 'No puede pasar de la meta de la tarjeta', code: 'ABOVE_GOAL' },
  async () => {
    await programa({ stampsEnabled: true, stampsRequired: 10 })
    await cliente('Sellos')
    return { pide: { search: 'Sellos Prueba', stampsEarned: 11, reason: 'Migración de sellos' }, corregido: { stampsEarned: 9 } }
  },
)
const conPaquete = async (nombre: string) => {
  const { id: customerId } = await cliente(nombre)
  const { id: creditPackId } = await prisma.creditPack.create({ data: { ...v(), name: `Paquete ${++n}`, price: 800, currency: 'MXN' } })
  await prisma.creditPackPurchase.create({
    data: { ...v(), customerId, creditPackId, amountPaid: 800, status: 'ACTIVE', expiresAt: new Date(Date.now() + 90 * DIA) },
  })
  const dentroDeUnMes = new Date(Date.now() + 30 * DIA).toISOString().slice(0, 10)
  return { search: `${nombre} Prueba`, reason: 'Corregir vigencia', dentroDeUnMes }
}
sinSiEnVano(
  mundo,
  'change_credit_pack_expiration',
  'una fecha que ya pasó',
  { error: 'La fecha de vencimiento no puede ser anterior a hoy' },
  async () => {
    const { dentroDeUnMes, ...p } = await conPaquete('Vencida')
    return { pide: { ...p, expiresOn: '2026-12-01' }, corregido: { expiresOn: dentroDeUnMes } }
  },
)
sinSiEnVano(mundo, 'change_credit_pack_expiration', 'una fecha que no existe', { error: 'Esa fecha no existe' }, async () => {
  const { dentroDeUnMes, ...p } = await conPaquete('Febrero')
  return { pide: { ...p, expiresOn: `${new Date().getFullYear() + 1}-02-30` }, corregido: { expiresOn: dentroDeUnMes } }
})
sinSiEnVano(mundo, 'create_coupon', 'el código es muy corto', { error: 'El código debe tener entre 3 y 30 caracteres' }, async () => {
  await prisma.discount.create({ data: { ...v(), name: 'Verano', type: 'PERCENTAGE', value: 10 } })
  return { pide: { discountName: 'Verano', code: 'AB' }, corregido: { code: `V${Date.now().toString(36).toUpperCase()}` } }
})
