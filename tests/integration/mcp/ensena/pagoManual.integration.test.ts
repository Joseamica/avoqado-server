/** hz:39ee10e9:D9 · `record_manual_payment`: a quién le queda el pago y qué más mueve, dicho antes del «sí». */
import prisma from '@/utils/prismaClient'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { buildCreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { categoria, orden } from '../../commission/_mundoComisiones'
import { crearNegocioDePrueba, limpiarNegocioDePrueba, sembrarVentaDeTarjetasSinPagar } from '../../giftCards/sembrarTarjetasDeRegalo'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('pago-manual', registerPaymentTools)

const clienta = (firstName: string) =>
  prisma.customer.create({
    data: { venueId: mundo.m.venueId, firstName, lastName: 'Prueba', phone: String(Date.now() + Math.random() * 1e6).slice(-10) },
  })

/** Una cuenta abierta de $`total`, con su dueña si la tiene. */
async function cuenta(total: number, duena?: { id: string }) {
  const id = await orden(mundo.m, { subtotal: total })
  const { orderNumber } = await prisma.order.update({
    where: { id },
    data: { customerId: duena?.id, status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: total, completedAt: null },
  })
  if (duena) await prisma.orderCustomer.create({ data: { orderId: id, customerId: duena.id, isPrimary: true } })
  return { id, folio: orderNumber }
}
/** Dos piezas de un producto que lleva existencias (quedan 5), en la cuenta. */
async function conProducto(orderId: string, total: number) {
  const { venueId } = mundo.m
  const producto = await prisma.product.create({
    data: {
      venueId,
      sku: `ex-${Date.now()}`,
      name: 'Vela',
      price: total / 2,
      categoryId: await categoria(mundo.m),
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: 5, minimumStock: 0 } },
    },
    include: { inventory: true },
  })
  const renglon = await prisma.orderItem.create({
    data: { orderId, productId: producto.id, productName: 'Vela', quantity: 2, unitPrice: total / 2, taxAmount: 0, total },
  })
  const baja: Efecto[] = [
    { tabla: 'Inventory', es: { productId: producto.id }, de: { currentStock: 5 }, a: { currentStock: 3 } },
    { tabla: 'InventoryMovement', es: { inventoryId: producto.inventory!.id }, a: { quantity: -2, type: 'SALE', reason: 'Sold 2x Vela' } },
  ]
  const interno = {
    InventoryPostingLine: 'esas dos piezas, en el vale de existencias',
    'InventoryPostingLine.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
    'InventoryPosting.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
  } satisfies Caso['interno']
  return { baja, interno, conocidos: [producto.id, renglon.id, 2] }
}
const pedir = (args: Record<string, unknown>) => ({
  venueId: mundo.m.venueId,
  method: 'cash',
  idempotencyKey: `d9-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  ...args,
})
const pago = (orderId: string, amount: number, mas: Record<string, unknown> = {}): Efecto => ({
  tabla: 'Payment',
  es: { orderId, venueId: mundo.m.venueId },
  a: { amount, method: 'CASH', status: 'COMPLETED', ...mas },
})

/** Lo que el servicio llena por su cuenta con lo mismo que ya se dijo. */
const interno = (): NonNullable<Caso['interno']> => ({
  'Payment.source': 'de dónde vino va en `preview.source`',
  'Payment.fundsFlow': 'si el dinero entra a la caja o ya estaba fuera: lo dice la forma de pago',
  'Payment.feePercentage': 'un pago a mano no cobra comisión de tarjeta',
  'Payment.feeAmount': 'un pago a mano no cobra comisión de tarjeta',
  'Payment.processorData': 'la marca de que se registró a mano',
  'Payment.idempotencyKey': 'con qué se reconoce si se repite',
  'Payment.processedById': [mundo.m.owner, 'quien lo registra es quien confirma'],
  PaymentAllocation: 'el mismo pago, repartido a su cuenta',
  VenueTransaction: 'el mismo pago, para el depósito',
  InventoryPosting: 'el vale de existencias de la cuenta',
  'PaymentEffect.nextAttemptAt': 'cuándo se calcula',
  'PaymentEffect.payload': 'la cuenta de esa comisión',
  'PaymentEffect.dedupeKey': 'con qué se reconoce si se repite',
  'OrderCustomer.addedAt': 'la hora en que quedó a su nombre',
  'Order.status': ['COMPLETED', 'pagada = terminada'],
  'Order.loyaltyStaffId': [mundo.m.owner, 'quien lo registra es quien confirma'],
  'InventoryPosting.status': ['SKIPPED', 'la cuenta no trae productos que descontar'],
  'Order.completedAt': 'la hora en que se pagó',
  'Order.loyaltyEligibleAt': 'la hora en que se calcularon los puntos',
  'Order.loyaltyProcessedAt': 'la hora en que se calcularon los puntos',
  'Customer.lastVisitAt': 'la hora de la visita',
  'Customer.firstVisitAt': 'la hora de la visita',
})
const quedaPagada = (id: string, total: number): Efecto => ({
  tabla: 'Order',
  es: { id },
  de: { paymentStatus: 'PENDING', remainingBalance: total, paidAmount: 0 },
  a: { paymentStatus: 'PAID', remainingBalance: 0, paidAmount: total },
})
const comision = (orderId: string): Efecto => ({ tabla: 'PaymentEffect', es: { orderId }, a: { kind: 'COMMISSION' } })
const visita = (id: string, total: number): Efecto[] => [
  { tabla: 'Customer', es: { id }, de: { totalVisits: 0, totalSpent: 0 }, a: { totalVisits: 1, totalSpent: total } },
  { tabla: 'CustomerOrderMetric', es: { customerId: id }, a: {} },
]
/** Una venta aparte: la orden nace con el pago y se dice quién atendió y a nombre de quién. */
const internoAparte = (): NonNullable<Caso['interno']> => ({
  ...interno(),
  'Order.orderNumber': 'su folio, que nace al guardarse',
  'Order.type': 'la marca de venta registrada a mano',
  'Order.source': 'la marca de venta registrada a mano',
  'Order.posRawData': 'la marca de venta registrada a mano',
  'Order.contratoDePrecio': 'no se sabe si el importe traía IVA',
  'Order.taxAmount': 'no se sabe si el importe traía IVA',
  'Order.paymentStatus': ['PAID', 'es el pago'],
  'Order.createdById': [mundo.m.owner, 'quien la registra es quien confirma'],
})
const vista = (cambios: Record<string, unknown>) => ({
  preview: {
    amount: 100,
    tip: 0,
    method: 'CASH',
    source: 'POS',
    mode: 'attach-to-order',
    externalSource: null,
    customer: null,
    servedBy: null,
    ...cambios,
  },
})

ensena(
  'record_manual_payment',
  'la cuenta ya es de otra persona',
  ['venueId', 'orderId', 'customerId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
    const { id, folio } = await cuenta(100, ana)
    return {
      c: mundo.c,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner],
      pedir: pedir({ orderId: id, customerId: beto.id, amount: 100 }),
      mensaje: [
        { dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${folio} de Ana Prueba.`, guarda: pago(id, 100) },
        {
          dice: 'Pediste ponerlo a nombre de Beto Prueba, pero la cuenta ya es de Ana Prueba y así se queda.',
          sigueIgual: { tabla: 'OrderCustomer', es: { orderId: id, customerId: ana.id, isPrimary: true } },
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(id, 100) },
        {
          dice: 'Cuenta para la visita y los puntos de Ana Prueba, el corte y las comisiones.',
          guarda: [comision(id), ...visita(ana.id, 100)],
        },
      ],
      datos: vista({ orderId: id, orderNumber: folio, customer: 'Ana Prueba', requestedCustomer: 'Beto Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 100, orderId: id },
        account: { orderNumber: folio, paid: true, remaining: 0 },
        message: `Pago registrado. La cuenta ${folio} de Ana Prueba quedó pagada.`,
      },
    }
  },
)

ensena(
  'record_manual_payment',
  'la cuenta no tenía cliente',
  ['venueId', 'orderId', 'customerId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const beto = await clienta('Beto')
    const { id, folio } = await cuenta(100)
    const existencias = await conProducto(id, 100)
    return {
      c: mundo.c,
      interno: { ...interno(), ...existencias.interno },
      conocidos: [mundo.m.venueId, mundo.m.owner, ...existencias.conocidos],
      pedir: pedir({ orderId: id, customerId: beto.id, amount: 100 }),
      mensaje: [
        {
          dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${folio}, que queda a nombre de Beto Prueba.`,
          guarda: [pago(id, 100), { tabla: 'OrderCustomer', es: { orderId: id }, a: { customerId: beto.id, isPrimary: true } }],
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(id, 100) },
        {
          dice: 'Cuenta para la visita y los puntos de Beto Prueba, el corte, las comisiones y las existencias.',
          guarda: [comision(id), ...visita(beto.id, 100), ...existencias.baja],
        },
      ],
      datos: vista({ orderId: id, orderNumber: folio, customer: 'Beto Prueba' }),
      contesta: { ok: true },
    }
  },
)

ensena(
  'record_manual_payment',
  'abono con propina y otro mesero en una cuenta que ya existe',
  ['venueId', 'orderId', 'waiterId', 'amount', 'tipAmount', 'method=bank_transfer', 'source=phone', 'reason', 'idempotencyKey'],
  async () => {
    const { id, folio } = await cuenta(300)
    await prisma.order.update({ where: { id }, data: { servedById: mundo.m.ana } })
    return {
      c: mundo.c,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner],
      pedir: pedir({
        orderId: id,
        waiterId: mundo.m.bea,
        amount: 100,
        tipAmount: 10,
        method: 'bank_transfer',
        source: 'phone',
        reason: 'Lo mandó ayer',
      }),
      mensaje: [
        {
          dice: `Se registra un pago de $100.00 más $10.00 de propina por transferencia en la cuenta ${folio}.`,
          guarda: pago(id, 100, { method: 'BANK_TRANSFER', tipAmount: 10, netAmount: 110 }),
        },
        {
          dice: 'Motivo: «Lo mandó ayer».',
          guarda: {
            tabla: 'Payment',
            es: { orderId: id },
            a: { processorData: expect.objectContaining({ reason: 'Lo mandó ayer' }) },
          },
        },
        {
          dice: 'Pediste anotar que atendió bea QA, pero en una cuenta que ya existe eso no cambia.',
          sigueIgual: { tabla: 'Order', es: { id, servedById: mundo.m.ana } },
        },
        {
          dice: 'Hoy debe $300.00: con este pago quedarían por pagar $200.00.',
          guarda: {
            tabla: 'Order',
            es: { id },
            // Con la propina adentro: la cuenta pasa a $310 y lleva pagados $110.
            de: { paymentStatus: 'PENDING', remainingBalance: 300, total: 300, paidAmount: 0 },
            a: { paymentStatus: 'PARTIAL', remainingBalance: 200, total: 310, paidAmount: 110 },
          },
        },
        // Todavía debe: ni puntos ni existencias.
        { dice: 'Cuenta para el corte y las comisiones.', guarda: comision(id) },
      ],
      datos: vista({
        tip: 10,
        method: 'BANK_TRANSFER',
        source: 'PHONE',
        orderId: id,
        orderNumber: folio,
        requestedServedBy: 'bea QA',
        reason: 'Lo mandó ayer',
      }),
      contesta: {
        ok: true,
        payment: { amount: 100, tip: 10 },
        account: { orderNumber: folio, paid: false, remaining: 200 },
        message: `Pago registrado. La cuenta ${folio} todavía debe $200.00.`,
      },
    }
  },
)

ensena(
  'record_manual_payment',
  'venta aparte que entró por otra app',
  ['venueId', 'customerId', 'waiterId', 'amount', 'method=other', 'source=other', 'externalSource', 'idempotencyKey'],
  async () => {
    const beto = await clienta('Beto')
    return {
      c: mundo.c,
      interno: internoAparte(),
      conocidos: [mundo.m.venueId, mundo.m.owner],
      pedir: pedir({
        customerId: beto.id,
        waiterId: mundo.m.bea,
        amount: 100,
        method: 'other',
        source: 'other',
        externalSource: 'Otra app',
      }),
      mensaje: [
        {
          dice: 'Se registra un pago de $100.00 por otro medio, que entró por Otra app, como venta aparte, a nombre de Beto Prueba y atendida por bea QA.',
          guarda: [
            {
              tabla: 'Payment',
              es: { venueId: mundo.m.venueId },
              a: { amount: 100, method: 'OTHER', externalSource: 'Otra app', status: 'COMPLETED' },
            },
            { tabla: 'Order', es: { venueId: mundo.m.venueId }, a: { total: 100, customerId: beto.id, servedById: mundo.m.bea } },
            { tabla: 'OrderCustomer', es: { customerId: beto.id }, a: { isPrimary: true } },
          ],
        },
        {
          dice: 'Cuenta para la visita y los puntos de Beto Prueba, el corte y las comisiones.',
          guarda: [{ tabla: 'PaymentEffect', es: { venueId: mundo.m.venueId }, a: { kind: 'COMMISSION' } }, ...visita(beto.id, 100)],
        },
      ],
      datos: vista({
        method: 'OTHER',
        source: 'OTHER',
        mode: 'standalone-bookkeeping-entry',
        orderId: null,
        orderNumber: null,
        externalSource: 'Otra app',
        customer: 'Beto Prueba',
        servedBy: 'bea QA',
      }),
      contesta: { ok: true },
    }
  },
)

/** Una venta aparte sin cliente: cambia cómo se pagó y de dónde vino. */
const aparte = (method: string, frase: string, METHOD: string, source: string) => ({
  c: mundo.c,
  interno: internoAparte(),
  conocidos: [mundo.m.venueId, mundo.m.owner],
  pedir: pedir({ amount: 80, method, source }),
  mensaje: [
    {
      dice: `Se registra un pago de $80.00 ${frase} como venta aparte, atendida por owner QA.`,
      guarda: [
        {
          tabla: 'Payment',
          es: { venueId: mundo.m.venueId },
          a: { amount: 80, method: METHOD, source: source.toUpperCase(), status: 'COMPLETED' },
        },
        { tabla: 'Order', es: { venueId: mundo.m.venueId }, a: { total: 80, customerId: null, servedById: mundo.m.owner } },
      ],
    },
    {
      dice: 'Cuenta para el corte y las comisiones.',
      guarda: { tabla: 'PaymentEffect', es: { venueId: mundo.m.venueId }, a: { kind: 'COMMISSION' } },
    },
  ],
  datos: vista({
    amount: 80,
    method: METHOD,
    source: source.toUpperCase(),
    mode: 'standalone-bookkeeping-entry',
    orderId: null,
    orderNumber: null,
    servedBy: 'owner QA',
  }),
  contesta: { ok: true },
})
ensena(
  'record_manual_payment',
  'tarjeta de crédito',
  ['venueId', 'amount', 'idempotencyKey', 'method=credit_card', 'source=web'],
  async () => aparte('credit_card', 'con tarjeta de crédito', 'CREDIT_CARD', 'web'),
)
ensena('record_manual_payment', 'tarjeta de débito', ['venueId', 'amount', 'idempotencyKey', 'method=debit_card', 'source=pos'], async () =>
  aparte('debit_card', 'con tarjeta de débito', 'DEBIT_CARD', 'pos'),
)
ensena(
  'record_manual_payment',
  'cartera digital',
  ['venueId', 'amount', 'idempotencyKey', 'method=digital_wallet', 'source=app'],
  async () => aparte('digital_wallet', 'con cartera digital', 'DIGITAL_WALLET', 'app'),
)

/** Un folio de la tienda en línea que se paga en caja, con un paquete de 10 clases de $`precio` para su dueña. */
async function folioConPaquete(duena: { id: string }, precio: number, foto = precio) {
  const { venueId } = mundo.m
  const clase = await prisma.product.create({
    data: { venueId, sku: `yo-${Date.now()}`, name: 'Yoga', type: 'CLASS', categoryId: await categoria(mundo.m), price: 200 },
  })
  const pack = await prisma.creditPack.create({
    data: { venueId, name: '10 clases', price: foto, validityDays: 30, items: { create: [{ productId: clase.id, quantity: 10 }] } },
    include: { items: true },
  })
  const { id, folio } = await cuenta(precio, duena)
  await prisma.order.update({ where: { id }, data: { source: 'WEB', type: 'PICKUP', contratoDePrecio: 'IVA_INCLUIDO' } })
  const renglon = await prisma.orderItem.create({
    data: {
      orderId: id,
      productName: '10 clases',
      quantity: 1,
      unitPrice: precio,
      taxAmount: 0,
      total: precio,
      creditPackId: pack.id,
      creditPackSnapshot: buildCreditPackSnapshot(pack) as never,
      creditPackLineTitular: { create: { venueId, customerId: duena.id } },
    },
  })
  await prisma.onlineOrder.create({
    data: {
      venueId,
      orderId: id,
      trackingToken: `t-${id}`,
      paymentMode: 'PAY_AT_PICKUP',
      requiresAcceptance: false,
      channel: 'QR',
      status: 'PENDING_ACCEPTANCE',
      acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
    },
  })
  return { id, folio, packId: pack.id, renglonId: renglon.id, claseId: clase.id }
}
afterEach(async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.creditTransaction.deleteMany({ where })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } })
  await prisma.creditPackPurchase.deleteMany({ where })
  await prisma.moneyAnomaly.deleteMany({ where })
  await prisma.referral.deleteMany({ where })
  await prisma.orderItem.deleteMany({ where: { order: where, OR: [{ creditPackId: { not: null } }, { giftCardId: { not: null } }] } })
  await prisma.giftCard.deleteMany({ where })
  await prisma.creditPackItem.deleteMany({ where: { creditPack: where } })
  await prisma.creditPack.deleteMany({ where })
})

ensena(
  'record_manual_payment',
  'al quedar pagada entrega un paquete, con acompañante y recomendación',
  ['venueId', 'orderId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const [ana, beto, carla] = [await clienta('Ana'), await clienta('Beto'), await clienta('Carla')]
    const f = await folioConPaquete(ana, 1000)
    await prisma.orderCustomer.create({ data: { orderId: f.id, customerId: beto.id, isPrimary: false } })
    const referido = await prisma.referral.create({
      data: { venueId: mundo.m.venueId, referrerCustomerId: carla.id, referredCustomerId: ana.id, qualifyingOrderId: f.id },
    })
    return {
      c: mundo.c,
      interno: {
        ...interno(),
        OnlineOrder: 'el pedido de esa cuenta',
        'CreditPack.soldInStoreAt': 'la primera vez que ese paquete se vende en la tienda',
        'CreditPackPurchase.purchasedAt': 'la hora en que se pagó',
        'CreditPackPurchase.expiresAt': 'la vigencia con la que ya se había vendido',
        CreditItemBalance: 'las clases del paquete entregado',
        CreditTransaction: 'las clases del paquete entregado',
        'CreditTransaction.customerId': [ana.id, 'de quien es el paquete'],
        'Referral.qualifiedAt': 'la hora en que se cumplió',
      },
      conocidos: [mundo.m.venueId, mundo.m.owner, f.packId, f.renglonId, f.claseId, 10],
      pedir: pedir({ orderId: f.id, amount: 1000 }),
      mensaje: [
        { dice: `Se registra un pago de $1,000.00 en efectivo en la cuenta ${f.folio} de Ana Prueba.`, guarda: pago(f.id, 1000) },
        { dice: 'Hoy debe $1,000.00: con este pago queda pagada.', guarda: quedaPagada(f.id, 1000) },
        {
          dice: 'Al quedar pagada, se entrega el paquete «10 clases» a Ana Prueba; si algo no cuadra, queda por revisar y te lo digo al terminar.',
          guarda: {
            tabla: 'CreditPackPurchase',
            es: { orderItemId: f.renglonId },
            a: { customerId: ana.id, creditPackId: f.packId, amountPaid: 1000, status: 'ACTIVE' },
          },
        },
        {
          dice: 'También se cumple la recomendación de Carla Prueba, que puede ganar un premio.',
          guarda: [
            { tabla: 'Referral', es: { id: referido.id }, de: { status: 'PENDING' }, a: { status: 'QUALIFIED' } },
            { tabla: 'Customer', es: { id: carla.id }, de: { referralCount: 0 }, a: { referralCount: 1 } },
          ],
        },
        {
          dice: 'Cuenta para la visita de Ana Prueba y Beto Prueba, los puntos de Ana Prueba, el corte y las comisiones.',
          guarda: [comision(f.id), ...visita(ana.id, 1000), ...visita(beto.id, 1000)],
        },
      ],
      datos: vista({ amount: 1000, orderId: f.id, orderNumber: f.folio, customer: 'Ana Prueba' }),
      contesta: {
        ok: true,
        account: { orderNumber: f.folio, paid: true, remaining: 0 },
        message: `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. Se entregó el paquete «10 clases».`,
      },
    }
  },
)

it('el paquete no cuadra con lo que se cobró: al terminar dice que no se entregó', async () => {
  const f = await folioConPaquete(await clienta('Ana'), 900, 1000)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: f.id, amount: 900 }))
  const r = await mundo.c.call('record_manual_payment', {
    ...v.confirmationArguments,
    confirm: true,
    confirmationToken: v.confirmationToken,
  })
  expect(r.message).toBe(
    `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. El paquete «10 clases» no se entregó: quedó por revisar.`,
  )
})

it('una cuenta de tarjetas de regalo: se activan, no da puntos ni comisión, y al repetir dice cómo están hoy', async () => {
  // En su propio negocio: la libreta de las tarjetas no se borra.
  const n = await crearNegocioDePrueba('ensena-tarjetas')
  await prisma.staffVenue.updateMany({ where: { venueId: n.venueId }, data: { role: 'OWNER' } })
  await prisma.venue.update({ where: { id: n.venueId }, data: { seatCapExempt: true } })
  await prisma.staffOrganization.create({ data: { staffId: n.staffId, organizationId: n.organizationId, role: 'OWNER', isPrimary: true } })
  const scope = { ...(await resolveScope(n.staffId, n.organizationId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  const c = await conectarPorElCatalogo(s => registerPaymentTools(s, scope), scope)
  try {
    const venta = await sembrarVentaDeTarjetasSinPagar({ ...n, montos: [200, 300] })
    const v = await c.call('record_manual_payment', { ...pedir({ orderId: venta.orderId, amount: 500 }), venueId: n.venueId })
    expect(v.message).toContain('Al quedar pagada, se activan 2 tarjetas de regalo por $500.00;')
    expect(v.message).toMatch(/ Cuenta para el corte\.$/)
    const si = async () =>
      (await c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })).message
    expect(await si()).toContain('quedó pagada. Las tarjetas de regalo ya se pueden usar.')
    expect(await prisma.paymentEffect.count({ where: { orderId: venta.orderId, kind: 'COMMISSION' } })).toBe(0)

    const primera = { where: { id: (await prisma.giftCard.findFirstOrThrow({ where: { venueId: n.venueId } })).id } }
    await prisma.giftCard.update({ ...primera, data: { status: 'BLOCKED' } })
    expect(await si()).toContain('quedó pagada. Una tarjeta de regalo hoy no se puede usar.')
    await prisma.giftCard.update({ ...primera, data: { status: 'PENDING' } })
    expect(await si()).toContain('quedó pagada. Una tarjeta de regalo no se activó: quedó por revisar.')
    await prisma.order.update({ where: { id: venta.orderId }, data: { paymentStatus: 'REFUNDED' } })
    expect(await si()).toContain('hoy está reembolsada.')
  } finally {
    await c.close()
    await limpiarNegocioDePrueba(n.venueId)
  }
})

it('🔴 alguien agrega un producto y ya no la salda: no registra nada', async () => {
  const { id } = await cuenta(100)
  await comprobarQueSeDetiene(mundo.c, 'record_manual_payment', {
    pedir: pedir({ orderId: id, amount: 100 }),
    entretanto: () => prisma.order.update({ where: { id }, data: { subtotal: 150, total: 150, remainingBalance: 150 } }),
  })
})

it('sin permiso de ver clientes, dice qué pasa sin decir quién es', async () => {
  const { m } = mundo
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  const acceso = scope.perVenueAccess.get(m.venueId)!
  scope.perVenueAccess.set(m.venueId, { ...acceso, role: 'MANAGER', corePermissions: ['payment:create-manual'] } as never)
  const c = await conectarPorElCatalogo(s => registerPaymentTools(s, scope), scope)
  try {
    const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
    const { id } = await cuenta(100, ana)
    const v = await c.call('record_manual_payment', pedir({ orderId: id, customerId: beto.id, amount: 100 }))
    expect(v.requiresConfirmation).toBe(true)
    expect(JSON.stringify(v)).not.toMatch(/Ana|Beto/)
    expect(v.message).toContain('pero la cuenta ya es de un cliente (tu puesto no puede ver quién) y así se queda.')
  } finally {
    await c.close()
  }
})

it('dos fichas con el mismo nombre: dice que es otra', async () => {
  const [ana, otraAna] = [await clienta('Ana'), await clienta('Ana')]
  const { id } = await cuenta(100, ana)
  expect((await mundo.c.call('record_manual_payment', pedir({ orderId: id, customerId: otraAna.id, amount: 100 }))).message).toContain(
    'Pediste ponerlo a nombre de Ana Prueba (otra ficha con el mismo nombre), pero la cuenta ya es de Ana Prueba y así se queda.',
  )
})

it('dos acompañantes con el mismo nombre: cuenta fichas, no nombres', async () => {
  const [ana, beto, otroBeto] = [await clienta('Ana'), await clienta('Beto'), await clienta('Beto')]
  const { id } = await cuenta(100, ana)
  await prisma.orderCustomer.createMany({ data: [beto, otroBeto].map(c => ({ orderId: id, customerId: c.id })) })
  expect((await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))).message).toContain(
    'Cuenta para la visita de Ana Prueba y Beto Prueba (2 fichas), los puntos de Ana Prueba,',
  )
})

it('🔴 el mismo abono pedido otra vez con otra llave: avisa que ya se hizo uno igual', async () => {
  const { id } = await cuenta(200, await clienta('Ana'))
  const abono = () => mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  const v = await abono()
  expect(v.avisoDeRepeticion).toBeUndefined()
  await mundo.c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  // Éste la deja pagada y el primero no: aun así es el mismo pedido.
  expect((await abono()).avisoDeRepeticion).toBeTruthy()
})

it.each([
  ['cambia de persona', (id: string, otra: string) => ({ where: { orderId: id }, data: { customerId: otra } })],
  ['deja de saldarla', null],
])('🔴 %s justo al guardar, ya pasada la comprobación: no registra nada', async (_, cambio) => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(100, ana)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  const confirmada = await confirmarMientras(mundo.c, 'record_manual_payment', v, async tx => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
    if (cambio) await tx.orderCustomer.updateMany(cambio(id, beto.id))
    else await tx.order.update({ where: { id }, data: { subtotal: 150, total: 150, remainingBalance: 150 } })
  })
  expect(confirmada).toMatchObject({ ok: false, stale: true, needsInput: true })
  expect(await prisma.payment.count({ where: { orderId: id } })).toBe(0)
  expect(await prisma.customer.findUnique({ where: { id: beto.id } })).toMatchObject({ totalVisits: 0 })
})

it('la cuenta cambió de persona mientras se leía: no registra nada', async () => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(100, ana)
  await comprobarQueSeDetiene(mundo.c, 'record_manual_payment', {
    pedir: pedir({ orderId: id, amount: 100 }),
    entretanto: () => prisma.orderCustomer.updateMany({ where: { orderId: id }, data: { customerId: beto.id } }),
  })
})

it('ya registrado, repetir contesta el mismo pago aunque después la cuenta cambie de persona', async () => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(300, ana)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  const si = () =>
    mundo.c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  const primera = await si()
  await prisma.orderCustomer.updateMany({ where: { orderId: id }, data: { customerId: beto.id } })
  // El pago es el mismo; cómo está la cuenta se contesta con lo de ahora.
  const segunda = await si()
  expect(segunda.payment).toEqual(primera.payment)
  expect([primera.message, segunda.message]).toEqual([expect.stringContaining('de Ana Prueba'), expect.stringContaining('de Beto Prueba')])
})

it.each([
  ['se pasa de lo que debe', async () => ({ orderId: (await cuenta(50)).id }), 'El pago excede el saldo pendiente. Pendiente: 50.00'],
  ['no existe la cuenta', async () => ({ orderId: 'no-existe' }), 'No encuentro esa cuenta en esta sucursal.'],
  ['no existe el cliente', async () => ({ customerId: 'no-existe' }), 'El cliente seleccionado no pertenece a esta sucursal'],
  ['no existe quien atendió', async () => ({ waiterId: 'no-existe' }), 'La persona que atendió no pertenece a esta sucursal'],
])('%s: lo dice en vez de pedir el sí', async (_, args, error) => {
  expect(await mundo.c.call('record_manual_payment', pedir({ amount: 100, ...(await args()) }))).toEqual({ ok: false, error })
})

it('una cuenta cancelada no recibe dinero: lo dice en vez de pedir el sí', async () => {
  const { id } = await cuenta(100)
  await prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } })
  expect(await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))).toEqual({
    ok: false,
    error: 'No se puede registrar un pago en una orden cancelada o eliminada',
  })
})

/** Un pedido en línea que acepta el equipo y se canceló. */
async function pedidoCancelado(total: number, duena: { id: string }) {
  const f = await cuenta(total, duena)
  await prisma.order.update({ where: { id: f.id }, data: { source: 'WEB', type: 'PICKUP', status: 'CANCELLED' } })
  const { id: pedidoId } = await prisma.onlineOrder.create({
    data: {
      venueId: mundo.m.venueId,
      orderId: f.id,
      trackingToken: `t-${f.id}`,
      paymentMode: 'PAY_AT_PICKUP',
      requiresAcceptance: true,
      channel: 'QR',
      status: 'CANCELLED_BY_STAFF',
      acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
    },
  })
  return { ...f, pedidoId }
}

ensena(
  'record_manual_payment',
  'un pedido en línea cancelado que al final sí se pagó',
  ['venueId', 'orderId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const ana = await clienta('Ana')
    const f = await pedidoCancelado(100, ana)
    return {
      c: mundo.c,
      interno: {
        ...interno(),
        'OnlineOrder.completedAt': 'la hora en que se pagó',
        Notification: 'el aviso a los gerentes de que entró dinero en un pedido cancelado',
      },
      conocidos: [mundo.m.venueId, mundo.m.owner],
      pedir: pedir({ orderId: f.id, amount: 100 }),
      mensaje: [
        { dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${f.folio} de Ana Prueba.`, guarda: pago(f.id, 100) },
        {
          dice: 'La cuenta está cancelada: con este pago se reabre y su pedido queda como entregado.',
          guarda: [
            { tabla: 'Order', es: { id: f.id }, de: { status: 'CANCELLED' }, a: { status: 'COMPLETED' } },
            { tabla: 'OnlineOrder', es: { id: f.pedidoId }, de: { status: 'CANCELLED_BY_STAFF' }, a: { status: 'COMPLETED' } },
          ],
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(f.id, 100) },
        {
          dice: 'Cuenta para la visita y los puntos de Ana Prueba, el corte y las comisiones.',
          guarda: [comision(f.id), ...visita(ana.id, 100)],
        },
      ],
      datos: vista({ orderId: f.id, orderNumber: f.folio, customer: 'Ana Prueba' }),
      contesta: { ok: true, message: `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada.` },
    }
  },
)

it('un pedido en línea cancelado que sólo recibe un abono: la cuenta se reabre y el pedido sigue cancelado', async () => {
  const f = await pedidoCancelado(300, await clienta('Ana'))
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: f.id, amount: 100 }))
  expect(v.message).toContain('con este pago se reabre; su pedido sigue cancelado mientras deba.')
  expect(v.message).toContain('Hoy debe $300.00: con este pago quedarían por pagar $200.00.')
  await mundo.c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  expect(await prisma.order.findUnique({ where: { id: f.id }, include: { onlineOrder: true } })).toMatchObject({
    status: 'PENDING',
    paymentStatus: 'PARTIAL',
    onlineOrder: { status: 'CANCELLED_BY_STAFF' },
  })
})

it('🔴 la cancelan mientras se leía: no la reabre sin decirlo', async () => {
  const f = await pedidoCancelado(100, await clienta('Ana'))
  await prisma.order.update({ where: { id: f.id }, data: { status: 'PENDING' } })
  await comprobarQueSeDetiene(mundo.c, 'record_manual_payment', {
    pedir: pedir({ orderId: f.id, amount: 100 }),
    entretanto: () => prisma.order.update({ where: { id: f.id }, data: { status: 'CANCELLED' } }),
  })
})
