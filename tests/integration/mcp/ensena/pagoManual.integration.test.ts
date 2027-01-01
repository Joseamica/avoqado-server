/** hz:39ee10e9:D9 · `record_manual_payment`: a quién le queda el pago y qué más mueve, dicho antes del «sí». */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { type McpScope, resolveScope } from '@/mcp/scope'
import type { Cambio } from '../../../__helpers__/loQueCambio'
import { buildCreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { categoria, orden } from '../../commission/_mundoComisiones'
import {
  crearNegocioDePrueba,
  esperarAQueAlguienEspereA,
  limpiarNegocioDePrueba,
  pidDe,
  sembrarVentaDeTarjetasSinPagar,
} from '../../giftCards/sembrarTarjetasDeRegalo'
import * as pagosManuales from '@/services/dashboard/manualPayment.service'
import { addCustomerToOrder, removeCustomerFromOrder } from '@/services/tpv/order.tpv.service'
import { syncPaidClosedFolios } from '@/services/online-ordering/folios.service'
import { conDireccion, confirmarMientras, mundoDelAsistente } from './_mundo'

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
async function conProducto(orderId: string, total: number, name = 'Vela') {
  const { venueId } = mundo.m
  const producto = await prisma.product.create({
    data: {
      venueId,
      sku: `ex-${name}-${Date.now()}`,
      name,
      price: total / 2,
      categoryId: await categoria(mundo.m),
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: 5, minimumStock: 0 } },
    },
    include: { inventory: true },
  })
  const renglon = await prisma.orderItem.create({
    data: { orderId, productId: producto.id, productName: name, quantity: 2, unitPrice: total / 2, taxAmount: 0, total },
  })
  const baja: Efecto[] = [
    { tabla: 'Inventory', es: { productId: producto.id }, de: { currentStock: 5 }, a: { currentStock: 3 } },
    {
      tabla: 'InventoryMovement',
      es: { inventoryId: producto.inventory!.id },
      a: { quantity: -2, type: 'SALE', reason: `Sold 2x ${name}` },
    },
  ]
  const interno = {
    InventoryPostingLine: 'esas dos piezas, en el vale de existencias',
    'InventoryPostingLine.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
    'InventoryPosting.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
  } satisfies Caso['interno']
  return { baja, interno, conocidos: [producto.id, renglon.id, 2] }
}
const seDescuenta = (que: string) =>
  `Al quedar pagada se descuenta de existencias lo que lleven sus productos y extras: hoy se revisaría lo de ${que}, y al terminar te digo qué salió.`
const pedir = (args: Record<string, unknown>) => ({
  venueId: mundo.m.venueId,
  method: 'cash',
  idempotencyKey: `d9-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  ...args,
})
const si = (v: { confirmationArguments: object; confirmationToken: string }) =>
  mundo.c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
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
          dice: 'Cuenta para la visita de Ana Prueba, el corte y las comisiones.',
          guarda: [comision(id), ...visita(ana.id, 100)],
        },
      ],
      datos: vista({ orderId: id, orderNumber: folio, customer: 'Ana Prueba', requestedCustomer: 'Beto Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 100, tip: 0, method: 'CASH', status: 'COMPLETED', orderId: id },
        account: { orderNumber: folio, paid: true, remaining: 0 },
        message: `Pago registrado. La cuenta ${folio} de Ana Prueba quedó pagada.`,
      },
    }
  },
)

/** El negocio puede poner un precio en el nombre: no es dinero de este pago, y el caso declara el nombre completo en `conocidos`. */
const CON_PRECIO = 'Vela (2 por $999.00)'
ensena(
  'record_manual_payment',
  'la cuenta no tenía cliente',
  ['venueId', 'orderId', 'customerId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const beto = await clienta('Beto')
    const { id, folio } = await cuenta(100)
    const existencias = await conProducto(id, 100, CON_PRECIO)
    return {
      c: mundo.c,
      interno: { ...interno(), ...existencias.interno },
      conocidos: [mundo.m.venueId, mundo.m.owner, CON_PRECIO, ...existencias.conocidos],
      pedir: pedir({ orderId: id, customerId: beto.id, amount: 100 }),
      mensaje: [
        {
          dice: `Se registra un pago de $100.00 en efectivo en la cuenta ${folio}, que queda a nombre de Beto Prueba.`,
          guarda: [pago(id, 100), { tabla: 'OrderCustomer', es: { orderId: id }, a: { customerId: beto.id, isPrimary: true } }],
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(id, 100) },
        {
          dice: 'Cuenta para la visita de Beto Prueba, el corte y las comisiones.',
          guarda: [comision(id), ...visita(beto.id, 100)],
        },
        { dice: seDescuenta(`2 ${CON_PRECIO}`), guarda: existencias.baja },
      ],
      datos: vista({ orderId: id, orderNumber: folio, customer: 'Beto Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 100, tip: 0, method: 'CASH', status: 'COMPLETED', orderId: id },
        account: { orderNumber: folio, paid: true, remaining: 0 },
        stock: [`2 ${CON_PRECIO}`],
        message: `Pago registrado. La cuenta ${folio} de Beto Prueba quedó pagada. Salieron de existencias 2 ${CON_PRECIO}.`,
      },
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
        payment: { amount: 100, tip: 10, method: 'BANK_TRANSFER', status: 'COMPLETED', orderId: id },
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
          dice: 'Cuenta para la visita de Beto Prueba, el corte y las comisiones.',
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
      contesta: contestaAparte(100, 'OTHER', ' de Beto Prueba'),
    }
  },
)

/** Una venta aparte nace con su folio: se contesta el que se guardó. */
function contestaAparte(amount: number, method: string, deQuien = '') {
  return (guardado: Cambio[]) => {
    const { orderNumber } = guardado.find(x => x.tabla === 'Order')!.fila
    return {
      ok: true,
      payment: { amount, tip: 0, method, status: 'COMPLETED' },
      account: { orderNumber, paid: true, remaining: 0 },
      message: `Pago registrado. La venta ${orderNumber}${deQuien} quedó pagada.`,
    }
  }
}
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
  contesta: contestaAparte(80, METHOD),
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
  await prisma.loyaltyConfig.deleteMany({ where })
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
        { dice: 'En unos segundos, su pedido en línea pasa a «entregado».', regla: 'lo pasa el barrido: el caso «vuelve a la bandeja»' },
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
          dice: 'Cuenta para la visita de Ana Prueba y Beto Prueba, el corte y las comisiones.',
          guarda: [comision(f.id), ...visita(ana.id, 1000), ...visita(beto.id, 1000)],
        },
      ],
      datos: vista({ amount: 1000, orderId: f.id, orderNumber: f.folio, customer: 'Ana Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 1000, tip: 0, method: 'CASH', status: 'COMPLETED' },
        account: { orderNumber: f.folio, paid: true, remaining: 0 },
        message: `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. Se entregó el paquete «10 clases». En unos segundos, su pedido en línea pasa a «entregado». Se cumplió la recomendación de Carla Prueba.`,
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
    `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. El paquete «10 clases» no se entregó: quedó por revisar. En unos segundos, su pedido en línea pasa a «entregado».`,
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
    const repetir = async () =>
      (await c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })).message
    expect(await repetir()).toContain('quedó pagada. Las tarjetas de regalo ya se pueden usar.')
    expect(await prisma.paymentEffect.count({ where: { orderId: venta.orderId, kind: 'COMMISSION' } })).toBe(0)

    const primera = { where: { id: (await prisma.giftCard.findFirstOrThrow({ where: { venueId: n.venueId } })).id } }
    await prisma.giftCard.update({ ...primera, data: { status: 'BLOCKED' } })
    expect(await repetir()).toContain('quedó pagada. Una tarjeta de regalo hoy no se puede usar.')
    // Activa pero gastada o vencida tampoco sirve: es la regla de la caja.
    for (const yaNo of [{ balance: 0 }, { balance: 200, expiresAt: new Date(Date.now() - 1000) }]) {
      await prisma.giftCard.update({ ...primera, data: { status: 'ACTIVE', ...yaNo } })
      expect(await repetir()).toContain('quedó pagada. Una tarjeta de regalo hoy no se puede usar.')
    }
    await prisma.giftCard.update({ ...primera, data: { status: 'PENDING' } })
    expect(await repetir()).toContain('quedó pagada. Una tarjeta de regalo no se activó: quedó por revisar.')
    await prisma.order.update({ where: { id: venta.orderId }, data: { paymentStatus: 'REFUNDED' } })
    expect(await repetir()).toContain('hoy está reembolsada.')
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
    expect(JSON.stringify(v)).not.toMatch(/(Ana|Beto) Prueba/)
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
    'Cuenta para la visita de Ana Prueba y Beto Prueba (2 fichas), el corte',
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

it('🔴 deja de saldarla justo al guardar, ya pasada la comprobación: no registra nada', async () => {
  const { id } = await cuenta(100, await clienta('Ana'))
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  const confirmada = await confirmarMientras(mundo.c, 'record_manual_payment', v, async tx => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
    await tx.order.update({ where: { id }, data: { subtotal: 150, total: 150, remainingBalance: 150 } })
  })
  expect(confirmada).toMatchObject({ ok: false, stale: true, needsInput: true })
  expect(await prisma.payment.count({ where: { orderId: id } })).toBe(0)
})

it('🔴 la TERMINAL le quita la persona justo al guardar, ya pasada la comprobación: no registra nada', async () => {
  const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
  const { id } = await cuenta(100)
  await prisma.orderCustomer.createMany({ data: [ana, beto].map((c, i) => ({ orderId: id, customerId: c.id, isPrimary: !i })) })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  let terminal: Promise<unknown> | undefined
  let confirmada: Promise<any> | undefined
  // Alguien tiene tomada la cuenta: la terminal llega primero a la fila y el «sí» después, con su lectura de antes.
  await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
      terminal = removeCustomerFromOrder(mundo.m.venueId, id, ana.id)
      const suProceso = await esperarAQueAlguienEspereA(await pidDe(tx))
      confirmada = si(v)
      await esperarAQueAlguienEspereA(suProceso)
    },
    { timeout: 15_000 },
  )
  await terminal
  expect(await confirmada).toMatchObject({ ok: false, stale: true, needsInput: true })
  expect(await prisma.payment.count({ where: { orderId: id } })).toBe(0)
  expect(await prisma.customer.findUnique({ where: { id: beto.id } })).toMatchObject({ totalVisits: 0 })
})

it('🔴 capturan una recomendación mientras se leía: no la cumple sin decirlo', async () => {
  const [ana, carla] = [await clienta('Ana'), await clienta('Carla')]
  const { id } = await cuenta(100, ana)
  await comprobarQueSeDetiene(mundo.c, 'record_manual_payment', {
    pedir: pedir({ orderId: id, amount: 100 }),
    entretanto: () =>
      prisma.referral.create({
        data: { venueId: mundo.m.venueId, referrerCustomerId: carla.id, referredCustomerId: ana.id, qualifyingOrderId: id },
      }),
  })
})

it('al terminar dice lo que de verdad pasó con la recomendación, las existencias, los puntos y el sello', async () => {
  const { venueId } = mundo.m
  const [ana, carla] = [await clienta('Ana'), await clienta('Carla')]
  const { id } = await cuenta(100, ana)
  await conProducto(id, 100)
  const { id: referido } = await prisma.referral.create({
    data: { venueId, referrerCustomerId: carla.id, referredCustomerId: ana.id, qualifyingOrderId: id },
  })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect((await si(v)).message).toContain('Salieron de existencias 2 Vela. Se cumplió la recomendación de Carla Prueba.')

  await prisma.referral.update({ where: { id: referido }, data: { status: 'PENDING' } })
  await prisma.order.update({ where: { id }, data: { loyaltyProcessedAt: null } })
  const pendiente = (await si(v)).message
  expect(pendiente).toContain('Su visita y lo que gane se acreditan solos en unos minutos.')
  expect(pendiente).toContain('La recomendación de Carla Prueba no se cumplió: quedó pendiente.')
  await prisma.referral.update({ where: { id: referido }, data: { status: 'QUALIFIED' } })
  // Subió de nivel y ese nivel no trae premio: no se le inventa uno.
  const nivel = await prisma.referralTierUnlock.create({ data: { customerId: carla.id, tierLevel: 1, unlockedByReferralId: referido } })
  const sinPremio = (await si(v)).message
  expect(sinPremio).toContain('Se cumplió la recomendación de Carla Prueba.')
  const { id: tierRewardId } = await prisma.referralTierReward.create({
    data: { tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 10, config: { create: { venueId } } },
  })
  const premio = await prisma.referralRewardGrant.create({
    data: {
      venueId,
      customerId: carla.id,
      tierLevel: 1,
      referralId: referido,
      tierRewardId,
      rewardType: 'PERCENT_COUPON',
      rewardPercent: 10,
    },
  })
  expect((await si(v)).message).toContain('Se cumplió la recomendación de Carla Prueba, que ganó un premio.')
  await prisma.referralRewardGrant.delete({ where: { id: premio.id } })
  await prisma.referralProgramConfig.delete({ where: { venueId } })
  await prisma.referralTierUnlock.delete({ where: { id: nivel.id } })
})

it('si le dieron el sello y faltan los puntos, dice las dos cosas', async () => {
  const { venueId } = mundo.m
  const ana = await clienta('Ana')
  const { id } = await cuenta(100, ana)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  await si(v)
  const tarjeta = await prisma.stampCard.create({ data: { venueId, customerId: ana.id, stampsEarned: 1, stampsRequired: 10 } })
  const sello = await prisma.stampEvent.create({ data: { venueId, stampCardId: tarjeta.id, orderId: id, type: 'EARN', quantity: 1 } })
  await prisma.order.update({ where: { id }, data: { loyaltyProcessedAt: null } })
  expect((await si(v)).message).toContain('Ganó 1 sello. Lo demás que gane se acredita solo en unos minutos.')
  await prisma.stampEvent.delete({ where: { id: sello.id } })
  await prisma.stampCard.delete({ where: { id: tarjeta.id } })
})

const apagarExistencias = (orderId: string) =>
  prisma.product.updateMany({ where: { orderItems: { some: { orderId } } }, data: { trackInventory: false, inventoryMethod: null } })

it('🔴 cambian qué lleva existencias después de enseñarlo: se registra igual, y al terminar dice lo que de verdad salió', async () => {
  const { id } = await cuenta(200, await clienta('Ana'))
  const [vela, taza] = [await conProducto(id, 100), await conProducto(id, 100, 'Taza')]
  const cambiar = ({ conocidos }: typeof vela, lleva: boolean) =>
    prisma.product.update({
      where: { id: conocidos[0] as string },
      data: { trackInventory: lleva, inventoryMethod: lleva ? 'QUANTITY' : null },
    })
  await cambiar(taza, false)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 200 }))
  expect(v.message).toContain(seDescuenta('2 Vela'))
  await cambiar(vela, false)
  await cambiar(taza, true)
  const confirmada = await si(v)
  expect(confirmada).toMatchObject({ ok: true, account: { paid: true }, stock: ['2 Taza'] })
  expect(confirmada.message).toContain('Salieron de existencias 2 Taza.')
  expect(confirmada.message).not.toContain('Vela')
  expect((await si(v)).message).toBe(confirmada.message)
})

it('🔴 hoy no lleva existencias nada de la cuenta: lo dice antes y al terminar', async () => {
  const { id } = await cuenta(100)
  await conProducto(id, 100)
  await apagarExistencias(id)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect(v.message).toContain('Al quedar pagada se descuenta de existencias lo que lleven sus productos y extras; hoy, nada.')
  expect((await si(v)).message).toContain('quedó pagada. No salió nada de existencias.')
})

it('🔴 al terminar separa lo que salió de lo que no se confirma, en cada estado del vale y también al repetir', async () => {
  const { venueId } = mundo.m
  const { id } = await cuenta(100)
  const vela = (await conProducto(id, 100)).conocidos[0] as string
  // Le cambian el nombre a su extra después de pedirlo: lo pendiente se dice por su producto.
  const galleta = (await conProducto((await cuenta(50)).id, 50, 'Galleta')).conocidos[0] as string
  await prisma.product.update({ where: { id: galleta }, data: { trackInventory: false, inventoryMethod: null } })
  const { extraId } = await conExtra(vela, 'Galleta', { linkedProductId: galleta })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  await prisma.modifier.update({ where: { id: extraId }, data: { name: 'Pan' } })
  await si(v)
  const { id: postingId } = await prisma.inventoryPosting.findFirstOrThrow({ where: { venueId, sourceId: id } })
  const deEl = { postingLine: { postingId } }
  const movimientos = await prisma.inventoryMovement.findMany({ where: deEl, take: 5 })
  const [salio, nada] = ['Salieron de existencias 2 Vela.', 'No salió nada de existencias.']
  const sinConfirmar = 'Todavía no se confirma el descuento completo de 2 Vela.'
  const conError = 'Hubo un error al descontar 2 Vela: hay que revisar en el inventario si salió completo.'
  for (const [vale, renglon, conMovimiento, esperado] of [
    ['APPLIED', 'APPLIED', true, [salio]],
    ['APPLIED', 'APPLIED', false, [nada]],
    ['PENDING', 'PENDING', false, [sinConfirmar]],
    ['APPLYING', 'PENDING', true, [salio, sinConfirmar]],
    ['PARTIAL_FAILED', 'FAILED', false, [conError]],
    ['PARTIAL_FAILED', 'FAILED', true, [salio, conError]],
    // La venta se canceló: lo que faltaba ya no se descuenta.
    ['SKIPPED', 'SKIPPED', true, [salio]],
    ['SKIPPED', 'PENDING', false, [nada]],
  ] as const) {
    await prisma.inventoryPosting.update({ where: { id: postingId }, data: { status: vale } })
    await prisma.inventoryPostingLine.updateMany({ where: { postingId }, data: { status: renglon } })
    await prisma.inventoryMovement.deleteMany({ where: { id: { in: movimientos.map(m => m.id) } } })
    if (conMovimiento) await prisma.inventoryMovement.createMany({ data: movimientos })
    expect((await si(v)).message.split('quedó pagada. ')[1]).toBe(esperado.join(' '))
  }
})

it('🔴 lo que ya salió se dice con la unidad con que se vendió, aunque el catálogo cambie después', async () => {
  const { id } = await cuenta(100)
  const { conocidos } = await conProducto(id, 100)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect((await si(v)).message).toContain('Salieron de existencias 2 Vela.')
  await prisma.product.update({ where: { id: conocidos[0] as string }, data: { soldByWeight: true, unit: 'KILOGRAM', name: 'Cera' } })
  expect((await si(v)).message).toContain('Salieron de existencias 2 Cera.')
})

it('🔴 dos productos que se cruzan de nombre después no se suman como uno', async () => {
  const { id } = await cuenta(200)
  const [pan, galleta] = [await conProducto(id, 100, 'Pan'), await conProducto(id, 100, 'Galleta')].map(p => p.conocidos[0] as string)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 200 }))
  expect((await si(v)).stock).toEqual(['2 Pan', '2 Galleta'])
  await prisma.product.update({ where: { id: pan }, data: { name: 'Bolillo' } })
  await prisma.product.update({ where: { id: galleta }, data: { name: 'Pan' } })
  expect((await si(v)).stock).toEqual(['2 Bolillo', '2 Pan'])
})

it('🔴 un kilo de queso con un extra del mismo queso, que ya se vende por pieza: ni se suman ni se vuelven kilos', async () => {
  const { id } = await cuenta(100)
  const queso = (await conProducto(id, 100, 'Queso')).conocidos[0] as string
  await prisma.orderItem.updateMany({ where: { orderId: id }, data: { quantity: 1, weightQuantity: 1, weightUnit: 'KILOGRAM' } })
  await conExtra(queso, 'Más queso', { linkedProductId: queso })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect((await si(v)).stock).toEqual(['1 kg de Queso', '1 Queso'])
})

it('🔴 volver a pagar una cuenta que ya descontó no promete ni presume otra salida', async () => {
  const { id } = await cuenta(100)
  await conProducto(id, 100)
  await si(await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 })))
  expect(await prisma.inventoryMovement.count({ where: { postingLine: { posting: { sourceId: id } } } })).toBe(1)
  await prisma.payment.updateMany({ where: { orderId: id }, data: { status: 'FAILED' } })
  const debe = { status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: 100, completedAt: null } as const
  await prisma.order.update({ where: { id }, data: debe })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect(v.message).toContain('Volver a pagarla no descuenta existencias otra vez.')
  const { message, stock } = await si(v)
  expect(message).toMatch(/quedó pagada\.$/)
  expect(stock).toBeUndefined()
})

it('🔴 se perdió la respuesta de un abono y piden otra vista previa: dice que ya está, no que con otro queda pagada', async () => {
  const { id, folio } = await cuenta(100)
  await conProducto(id, 100)
  const abono = pedir({ orderId: id, amount: 50 })
  const { payment } = await si(await mundo.c.call('record_manual_payment', abono))
  const otra = await mundo.c.call('record_manual_payment', abono)
  expect(otra).toEqual({
    ok: true,
    alreadyRecorded: true,
    payment,
    account: { orderNumber: folio, paid: false, remaining: 50 },
    message: `Ese pago ya estaba registrado: no se registra otra vez. La cuenta ${folio} todavía debe $50.00.`,
  })
  expect(await prisma.payment.count({ where: { orderId: id } })).toBe(1)
  // Con la misma llave y otro importe no es ese pago.
  expect(await mundo.c.call('record_manual_payment', { ...abono, amount: 40 })).toMatchObject({
    ok: false,
    error: 'La llave de idempotencia ya pertenece a otra operación',
  })
})

it('🔴 otra caja liquida mientras se arma la respuesta de un abono: no mezcla lo que debía con lo que salió después', async () => {
  const { id } = await cuenta(100)
  await conProducto(id, 100)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 40 }))
  let abono: Promise<any> | undefined
  await prisma.$transaction(
    async tx => {
      // La respuesta ya leyó la cuenta y espera aquí, antes de leer las existencias.
      await tx.$executeRaw`LOCK TABLE "StampEvent" IN ACCESS EXCLUSIVE MODE`
      abono = si(v)
      await esperarAQueAlguienEspereA(await pidDe(tx))
      const resto = { orderId: id, amount: '60.00', tipAmount: '0', method: 'CASH', source: 'POS' } as const
      await pagosManuales.createManualPayment(mundo.m.venueId, mundo.m.owner, resto)
    },
    { timeout: 15_000 },
  )
  const { message, stock } = await abono!
  expect(message).toMatch(/todavía debe \$60\.00\.$/)
  expect(stock).toBeUndefined()
})

it('con muchos productos nombra cinco y deja la lista completa aparte', async () => {
  const { id } = await cuenta(600)
  for (const n of [1, 2, 3, 4, 5, 6]) await conProducto(id, 100, `Vela ${n}`)
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 600 }))
  const todas = [1, 2, 3, 4, 5, 6].map(n => `2 Vela ${n}`)
  expect(v.message).toContain('lo de 2 Vela 1, 2 Vela 2, 2 Vela 3, 2 Vela 4, 2 Vela 5 y 1 más, y al terminar')
  expect(v.preview.stockToReview).toEqual(todas)
  // Los seis renglones del vale nacen en el mismo instante: entre ellos no hay un orden que prometer.
  expect([...(await si(v)).stock].sort()).toEqual(todas)
})

/** Un extra elegido en el renglón de ese producto. */
async function conExtra(productId: string, name: string, modifier: Partial<Prisma.ModifierUncheckedCreateInput>) {
  const grupo = await prisma.modifierGroup.create({ data: { venueId: mundo.m.venueId, name: `Extras ${name}` } })
  const extra = await prisma.modifier.create({ data: { groupId: grupo.id, name, price: 0, ...modifier } })
  const renglon = await prisma.orderItem.findFirstOrThrow({ where: { productId } })
  await prisma.orderItemModifier.create({ data: { orderItemId: renglon.id, modifierId: extra.id, name, price: 0 } })
  return { grupoId: grupo.id, extraId: extra.id, renglonId: renglon.id }
}
const insumo = (name: string) =>
  prisma.rawMaterial.create({
    data: {
      ...{ venueId: mundo.m.venueId, name, sku: `${name}-${Date.now()}`, category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ currentStock: 10, minimumStock: 0, reorderPoint: 0, costPerUnit: 20, avgCostPerUnit: 20 },
    },
  })

it('🔴 un extra ligado a otro producto: antes se nombra con su renglón, y al terminar sólo lo que salió', async () => {
  const apagar = (productId: string) =>
    prisma.product.update({ where: { id: productId }, data: { trackInventory: false, inventoryMethod: null } })
  for (const [apagados, esperado] of [
    [0, 'Salieron de existencias 2 Vela y 4 Galleta.'],
    [1, 'Salieron de existencias 2 Vela.'],
    // Ninguno de los dos las lleva: aunque el renglón se revise, no sale nada.
    [2, 'No salió nada de existencias.'],
  ] as const) {
    const { id } = await cuenta(200)
    const vela = (await conProducto(id, 200)).conocidos[0] as string
    const galleta = (await conProducto((await cuenta(50)).id, 50, 'Galleta')).conocidos[0] as string
    const { extraId, renglonId } = await conExtra(vela, 'Galleta', { linkedProductId: galleta })
    // Pedido dos veces: se nombra una.
    await prisma.orderItemModifier.create({ data: { orderItemId: renglonId, modifierId: extraId, name: 'Galleta', price: 0 } })
    for (const p of [galleta, vela].slice(0, apagados)) await apagar(p)
    const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 200 }))
    expect(v.message).toContain(seDescuenta('2 Vela con Galleta'))
    expect((await si(v)).message.split('quedó pagada. ')[1]).toBe(esperado)
  }
})

it('🔴 un extra que cambia un ingrediente: al terminar dice cuál salió de verdad', async () => {
  const { venueId } = mundo.m
  const { id } = await cuenta(50)
  const [entera, almendra] = [await insumo('Leche entera'), await insumo('Leche de almendra')]
  const latte = await prisma.product.create({
    data: {
      ...{ venueId, sku: `ls-${Date.now()}`, name: 'Latte', price: 50, categoryId: await categoria(mundo.m) },
      ...{ trackInventory: true, inventoryMethod: 'RECIPE' as const },
      recipe: {
        create: { portionYield: 1, totalCost: 4, lines: { create: [{ rawMaterialId: entera.id, quantity: 0.2, unit: 'LITER' }] } },
      },
    },
  })
  await prisma.orderItem.create({
    data: { orderId: id, productId: latte.id, productName: 'Latte', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
  })
  const { grupoId } = await conExtra(latte.id, 'Almendra', {
    ...{ rawMaterialId: almendra.id, quantityPerUnit: 0.25, unit: 'LITER', inventoryMode: 'SUBSTITUTION' },
  })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 50 }))
  expect(v.message).toContain(seDescuenta('1 Latte con Almendra'))
  // La receta deja cambiar ese ingrediente hasta después de haberlo enseñado.
  await prisma.recipeLine.updateMany({
    where: { recipe: { productId: latte.id } },
    data: { isVariable: true, linkedModifierGroupId: grupoId },
  })
  expect((await si(v)).message).toContain('Salieron de existencias 0.25 L de Leche de almendra.')
})

it('🔴 en un vale de área, el extra es el de cuando se emitió: lo que cambió después no se anuncia', async () => {
  const { venueId } = mundo.m
  const { id } = await cuenta(100)
  const vela = (await conProducto(id, 100)).conocidos[0] as string
  const liston = await insumo('Listón')
  const { extraId, renglonId } = await conExtra(vela, 'Listón', {
    ...{ rawMaterialId: liston.id, quantityPerUnit: 1, unit: 'LITER', inventoryMode: 'ADDITION' },
  })
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: 'Velas', fulfillmentMode: 'HOLD_UNTIL_PAID' } })
  const caja = await prisma.terminal.create({
    data: { venueId, name: 'PC', type: 'POS_ANDROID', status: 'ACTIVE', deviceUid: `va-${venueId}`, fulfillmentAreaId: area.id },
  })
  const vale = await prisma.areaTicket.create({
    data: {
      ...{ venueId, orderId: id, fulfillmentAreaId: area.id, fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID' as const, status: 'PAID' as const },
      ...{ code: `9${String(Date.now()).slice(-9)}`, idempotencyKey: `va-${id}`, sourceTerminalId: caja.id },
      ...{ subtotal: 100, taxAmount: 0, total: 100, pricingSnapshotHash: 'x'.repeat(64) },
      lines: {
        create: {
          ...{ clientLineId: 'r1', productNameSnapshot: 'Vela', quantity: 2, unitPrice: 50, taxAmount: 0, total: 100 },
          modifiersSnapshot: [
            {
              modifierId: extraId,
              inventario: { rawMaterialId: null, quantityPerUnit: null, unit: null, inventoryMode: 'ADDITION', linkedProductId: null },
            },
          ],
        },
      },
    },
    include: { lines: true },
  })
  await prisma.orderItem.update({ where: { id: renglonId }, data: { areaTicketLineId: vale.lines[0].id } })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 100 }))
  expect(v.message).toContain(seDescuenta('2 Vela'))
  expect((await si(v)).message).toContain('Salieron de existencias 2 Vela.')
  await prisma.areaTicket.delete({ where: { id: vale.id } })
  await prisma.terminal.delete({ where: { id: caja.id } })
  await prisma.fulfillmentArea.delete({ where: { id: area.id } })
})

it('🔴 la ficha pedida se juntó con otra: enseña y guarda la que quedó', async () => {
  const [ana, mariana] = [await clienta('Ana'), await clienta('Mariana')]
  await prisma.customer.update({ where: { id: ana.id }, data: { active: false, juntadaConId: mariana.id } })
  const v = await mundo.c.call('record_manual_payment', pedir({ amount: 100, customerId: ana.id }))
  expect(v.preview.customer).toBe('Mariana Prueba')
  const hecho = await si(v)
  expect(hecho.message).toContain('de Mariana Prueba quedó pagada')
  expect(await prisma.orderCustomer.findMany({ where: { orderId: hecho.payment.orderId }, select: { customerId: true } })).toEqual([
    { customerId: mariana.id },
  ])
  // Las visitas también caen en la que quedó.
  const visitas = (id: string) => prisma.customer.findUniqueOrThrow({ where: { id }, select: { totalVisits: true } })
  expect([await visitas(ana.id), await visitas(mariana.id)]).toEqual([{ totalVisits: 0 }, { totalVisits: 1 }])
})

it('🔴 las fichas se juntan después de guardar y se perdió la respuesta: repetir contesta el mismo pago', async () => {
  const [ana, mariana] = [await clienta('Ana'), await clienta('Mariana')]
  const v = await mundo.c.call('record_manual_payment', pedir({ amount: 100, customerId: ana.id }))
  const primera = await si(v)
  await prisma.orderCustomer.updateMany({ where: { orderId: primera.payment.orderId }, data: { customerId: mariana.id } })
  await prisma.customer.update({ where: { id: ana.id }, data: { active: false, juntadaConId: mariana.id } })
  const segunda = await si(v)
  expect(segunda).toMatchObject({ ok: true, payment: primera.payment })
  expect(segunda.message).toContain('de Mariana Prueba quedó pagada')
})

describe('🔴 desde el panel, mientras la TERMINAL liga a alguien', () => {
  const cobrarMientras = async (id: string, liga: () => Promise<unknown>, idempotencyKey?: string) => {
    let terminal: Promise<unknown> | undefined
    let pago: Promise<unknown> | undefined
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`
        terminal = liga()
        const suProceso = await esperarAQueAlguienEspereA(await pidDe(tx))
        const datos = { orderId: id, amount: '100.00', tipAmount: '0', method: 'CASH', source: 'POS', idempotencyKey } as const
        pago = pagosManuales.createManualPayment(mundo.m.venueId, mundo.m.owner, datos).catch(e => e)
        await esperarAQueAlguienEspereA(suProceso)
      },
      { timeout: 15_000 },
    )
    await terminal
    return { pago: await pago, guardados: await prisma.payment.count({ where: { orderId: id } }) }
  }
  it('la misma persona que ya tenía: el pago entra, aunque no traiga llave', async () => {
    const ana = await clienta('Ana')
    const { id } = await cuenta(100, ana)
    const { pago, guardados } = await cobrarMientras(id, () => addCustomerToOrder(mundo.m.venueId, id, ana.id))
    expect(pago).toMatchObject({ orderId: id, status: 'COMPLETED' })
    expect(guardados).toBe(1)
  })
  it('otra persona: con su llave el pago entra, y la visita es de quien quedó', async () => {
    const ana = await clienta('Ana')
    const { id } = await cuenta(100)
    const { pago, guardados } = await cobrarMientras(id, () => addCustomerToOrder(mundo.m.venueId, id, ana.id), `d9-${id}`)
    expect(pago).toMatchObject({ orderId: id, status: 'COMPLETED' })
    expect(guardados).toBe(1)
    expect(await prisma.customer.findUnique({ where: { id: ana.id } })).toMatchObject({ totalVisits: 1 })
  })
  it('otra persona y sin llave (una pestaña vieja): no guarda nada, y se vuelve a intentar', async () => {
    const ana = await clienta('Ana')
    const { id } = await cuenta(100)
    const { pago, guardados } = await cobrarMientras(id, () => addCustomerToOrder(mundo.m.venueId, id, ana.id))
    expect(pago).toBeInstanceOf(Error)
    expect(guardados).toBe(0)
  })
})
ensena(
  'record_manual_payment',
  'con puntos y sellos prendidos, una receta y algo por peso',
  ['venueId', 'orderId', 'amount', 'method=cash', 'idempotencyKey'],
  async () => {
    const { venueId } = mundo.m
    await prisma.loyaltyConfig.create({ data: { venueId, active: true, pointsPerDollar: 2, pointsPerVisit: 5, stampsEnabled: true } })
    const ana = await clienta('Ana')
    const { id, folio } = await cuenta(300, ana)
    const categoryId = await categoria(mundo.m)
    const queso = await prisma.product.create({
      data: {
        venueId,
        sku: `qu-${Date.now()}`,
        name: 'Queso',
        price: 200,
        categoryId,
        soldByWeight: true,
        unit: 'KILOGRAM',
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        inventory: { create: { venueId, currentStock: 5, minimumStock: 0 } },
      },
      include: { inventory: true },
    })
    const leche = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Leche',
        sku: `le-${Date.now()}`,
        category: 'DAIRY',
        unit: 'LITER',
        unitType: 'VOLUME',
        currentStock: 10,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 20,
        avgCostPerUnit: 20,
      },
    })
    const latte = await prisma.product.create({
      data: {
        venueId,
        sku: `la-${Date.now()}`,
        name: 'Latte',
        price: 50,
        categoryId,
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        recipe: {
          create: { portionYield: 1, totalCost: 4, lines: { create: [{ rawMaterialId: leche.id, quantity: 0.2, unit: 'LITER' }] } },
        },
      },
    })
    const renglones: Array<{ id: string }> = []
    for (const data of [
      {
        productId: queso.id,
        productName: 'Queso',
        quantity: 1,
        weightQuantity: 0.75,
        weightUnit: 'KILOGRAM' as const,
        unitPrice: 200,
        total: 150,
      },
      // Dos renglones de lo mismo: se dicen juntos.
      { productId: latte.id, productName: 'Latte', quantity: 1, unitPrice: 50, total: 50 },
      { productId: latte.id, productName: 'Latte', quantity: 2, unitPrice: 50, total: 100 },
    ])
      renglones.push(await prisma.orderItem.create({ data: { orderId: id, taxAmount: 0, ...data } }))
    const quienAtendio = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: mundo.m.owner } })
    return {
      c: mundo.c,
      interno: {
        ...interno(),
        InventoryPostingLine: 'esos tres renglones, en el vale de existencias',
        'InventoryPostingLine.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
        'InventoryPosting.status': ['APPLIED', 'el descuento de existencias, ya hecho'],
        'LoyaltyTransaction.reason': 'la cuenta de esos puntos',
        'LoyaltyTransaction.createdById': [quienAtendio.id, 'quien lo registra es quien confirma'],
        'StampEvent.createdById': [quienAtendio.id, 'quien lo registra es quien confirma'],
      },
      conocidos: [mundo.m.venueId, mundo.m.owner, queso.id, latte.id, leche.id, ...renglones.map(x => x.id), 0.75, 2, 9.8],
      pedir: pedir({ orderId: id, amount: 300 }),
      mensaje: [
        { dice: `Se registra un pago de $300.00 en efectivo en la cuenta ${folio} de Ana Prueba.`, guarda: pago(id, 300) },
        { dice: 'Hoy debe $300.00: con este pago queda pagada.', guarda: quedaPagada(id, 300) },
        { dice: 'Cuenta para la visita de Ana Prueba, el corte y las comisiones.', guarda: [comision(id), ...visita(ana.id, 300)] },
        {
          dice: 'Ana Prueba gana puntos: hoy serían al menos 605, y puede ganar un sello.',
          guarda: [
            { tabla: 'LoyaltyTransaction', es: { orderId: id }, a: { customerId: ana.id, type: 'EARN', points: 605 } },
            { tabla: 'Customer', es: { id: ana.id }, de: { loyaltyPoints: 0 }, a: { loyaltyPoints: 605 } },
            { tabla: 'StampEvent', es: { orderId: id }, a: { type: 'EARN', quantity: 1 } },
            { tabla: 'StampCard', es: { customerId: ana.id }, a: { stampsEarned: 1, stampsRequired: 10 } },
          ],
        },
        {
          dice: seDescuenta('Queso (0.750 kg) y 3 Latte'),
          guarda: [
            { tabla: 'Inventory', es: { productId: queso.id }, de: { currentStock: 5 }, a: { currentStock: 4.25 } },
            {
              tabla: 'InventoryMovement',
              es: { inventoryId: queso.inventory!.id },
              a: { quantity: -0.75, type: 'SALE', reason: 'Sold 0.75x Queso' },
            },
            { tabla: 'RawMaterial', es: { id: leche.id }, de: { currentStock: 10 }, a: { currentStock: 9.4 } },
            ...[1, 2].map(n => ({
              tabla: 'RawMaterialMovement',
              es: { rawMaterialId: leche.id, reason: `Sold ${n}x Latte` },
              a: { quantity: -0.2 * n, costImpact: -4 * n, type: 'USAGE', unit: 'LITER' },
            })),
          ],
        },
      ],
      datos: vista({ amount: 300, orderId: id, orderNumber: folio, customer: 'Ana Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 300, tip: 0, method: 'CASH', status: 'COMPLETED' },
        account: { orderNumber: folio, paid: true, remaining: 0 },
        stock: ['0.75 kg de Queso', '0.6 L de Leche'],
        message: `Pago registrado. La cuenta ${folio} de Ana Prueba quedó pagada. Ganó 605 puntos y 1 sello. Salieron de existencias 0.75 kg de Queso y 0.6 L de Leche.`,
      },
    }
  },
)

it('🔴 si sería su primer sello, avisa del correo antes del «sí» (sólo la vista previa: no se manda nada)', async () => {
  const { venueId } = mundo.m
  await prisma.loyaltyConfig.create({ data: { venueId, active: false, stampsEnabled: true } })
  const ana = await clienta('Ana')
  const { id } = await cuenta(300, ana)
  const dice = 'Si gana su primer sello, se le manda un correo con su tarjeta: aquí no se confirma que le llegue.'
  const vista = async () => (await mundo.c.call('record_manual_payment', pedir({ orderId: id, amount: 300 }))).message
  const comoEstaba = conDireccion()
  expect(await vista()).not.toContain(dice) // sin correo no hay a dónde
  await prisma.customer.update({ where: { id: ana.id }, data: { email: 'd9-ana@ejemplo.test' } })
  expect(await vista()).toContain(`puede ganar un sello. ${dice}`)
  // Con lista de «qué da sello», una cuenta que no trae nada de ella no lo promete (Codex dinero r4 B5).
  await prisma.loyaltyConfig.update({ where: { venueId }, data: { stampEarnProductIds: ['otro-producto'] } })
  expect(await vista()).not.toMatch(/sello/)
  expect((await mundo.c.call('record_manual_payment', pedir({ customerId: ana.id, amount: 300 }))).message).not.toMatch(/sello/)
  comoEstaba()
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
  const primera = await si(v)
  await prisma.orderCustomer.updateMany({ where: { orderId: id }, data: { customerId: beto.id } })
  // El pago es el mismo; cómo está la cuenta se contesta con lo de ahora.
  const segunda = await si(v)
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
          dice: 'La cuenta está cancelada: con este pago se reabre.',
          guarda: { tabla: 'Order', es: { id: f.id }, de: { status: 'CANCELLED' }, a: { status: 'COMPLETED' } },
        },
        {
          dice: 'Su pedido en línea queda como entregado.',
          guarda: { tabla: 'OnlineOrder', es: { id: f.pedidoId }, de: { status: 'CANCELLED_BY_STAFF' }, a: { status: 'COMPLETED' } },
        },
        { dice: 'Hoy debe $100.00: con este pago queda pagada.', guarda: quedaPagada(f.id, 100) },
        {
          dice: 'Cuenta para la visita de Ana Prueba, el corte y las comisiones.',
          guarda: [comision(f.id), ...visita(ana.id, 100)],
        },
      ],
      datos: vista({ orderId: f.id, orderNumber: f.folio, customer: 'Ana Prueba' }),
      contesta: {
        ok: true,
        payment: { amount: 100, tip: 0, method: 'CASH', status: 'COMPLETED' },
        account: { orderNumber: f.folio, paid: true, remaining: 0 },
        message: `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. Su pedido en línea está «entregado».`,
      },
    }
  },
)

it('un pedido en línea cancelado que sólo recibe un abono: la cuenta se reabre y el pedido sigue cancelado', async () => {
  const f = await pedidoCancelado(300, await clienta('Ana'))
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: f.id, amount: 100 }))
  expect(v.message).toContain('con este pago se reabre. Su pedido en línea sigue cancelado.')
  expect(v.message).toContain('Hoy debe $300.00: con este pago quedarían por pagar $200.00.')
  await mundo.c.call('record_manual_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  expect(await prisma.order.findUnique({ where: { id: f.id }, include: { onlineOrder: true } })).toMatchObject({
    status: 'PENDING',
    paymentStatus: 'PARTIAL',
    onlineOrder: { status: 'CANCELLED_BY_STAFF' },
  })
  // El segundo la salda, y a un pedido que acepta el equipo ya nadie lo revive: también se dice, antes y después.
  const resto = await mundo.c.call('record_manual_payment', pedir({ orderId: f.id, amount: 200 }))
  expect(resto.message).toContain('Su pedido en línea sigue cancelado. Hoy debe $200.00: con este pago queda pagada.')
  expect((await si(resto)).message).toBe(
    `Pago registrado. La cuenta ${f.folio} de Ana Prueba quedó pagada. Su pedido en línea sigue cancelado.`,
  )
  expect(await prisma.onlineOrder.findUnique({ where: { id: f.pedidoId } })).toMatchObject({ status: 'CANCELLED_BY_STAFF' })
})

it('un pedido que nadie tiene que aceptar, cancelado y pagado tarde: vuelve a la bandeja «por entregar», como se dijo', async () => {
  const f = await pedidoCancelado(100, await clienta('Ana'))
  await prisma.onlineOrder.update({ where: { id: f.pedidoId }, data: { requiresAcceptance: false } })
  const v = await mundo.c.call('record_manual_payment', pedir({ orderId: f.id, amount: 100 }))
  const vuelve = 'En unos segundos, su pedido en línea vuelve a la bandeja como «por entregar».'
  expect(v.message).toContain(`con este pago se reabre. ${vuelve}`)
  expect((await si(v)).message).toContain(vuelve)
  await syncPaidClosedFolios({ venueId: mundo.m.venueId }, () => new Date())
  expect(await prisma.onlineOrder.findUnique({ where: { id: f.pedidoId } })).toMatchObject({ status: 'ACCEPTED' })
  expect((await si(v)).message).toContain('Su pedido en línea está «por entregar».')
})

it('🔴 la cancelan mientras se leía: no la reabre sin decirlo', async () => {
  const f = await pedidoCancelado(100, await clienta('Ana'))
  await prisma.order.update({ where: { id: f.id }, data: { status: 'PENDING' } })
  await comprobarQueSeDetiene(mundo.c, 'record_manual_payment', {
    pedir: pedir({ orderId: f.id, amount: 100 }),
    entretanto: () => prisma.order.update({ where: { id: f.id }, data: { status: 'CANCELLED' } }),
  })
})
