/**
 * hz:39ee10e9:D9 · Las devoluciones que salen a una tarjeta: la de una liga de pago, la de un pedido en línea y la que se confirma en la
 * terminal. Antes del «sí», de qué cuenta y de quién; después, sólo lo que ya consta (mandarla no prueba que se devolvió).
 * Stripe y la terminal son dobles de prueba; el libro y los candados, los de verdad.
 */
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/notification.dashboard.service'),
  createNotification: jest.fn(async () => undefined),
}))
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { registerOnlineOrderingTools } from '@/mcp/tools/onlineOrdering'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { registerTerminalTools } from '@/mcp/tools/terminals'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import prisma from '@/utils/prismaClient'
import { type Caso, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { type Liga, ligaPagada, type NegocioConLigas, stripeEnMemoria } from '../../online-ordering/ligaDeStripe'
import { laFila, mundoDelAsistente, porDentro } from './_mundo'

const SERIE = `AVQD-TARJETA${process.pid}`
const stripe = stripeEnMemoria(`${Date.now()}`)
const mandados: Array<Record<string, unknown>> = []
/** Una versión anterior de la terminal no lee el importe: abre con todo y no lo repite (hz:15ec4b14:D7). */
let terminalVieja = false

// Antes que la limpieza del mundo: todo esto apunta a la sucursal.
afterAll(async () => {
  stripe.quitar()
  jest.restoreAllMocks()
  if (!mundo.m) return
  const v = { where: { venueId: mundo.m.venueId } }
  await prisma.onlineOrderCardRefund.deleteMany(v)
  await prisma.onlineOrderCharge.deleteMany(v)
  await prisma.onlineOrder.deleteMany(v)
  await prisma.payment.deleteMany({ where: { ...v.where, type: 'REFUND' } })
  await prisma.payment.deleteMany(v)
  await prisma.ecommerceMerchant.deleteMany(v)
  await prisma.terminal.deleteMany(v)
})
const mundo = mundoDelAsistente('a-tarjeta', (s, scope) => {
  registerPaymentTools(s, scope)
  registerOnlineOrderingTools(s, scope)
  registerTerminalTools(s, scope)
})
let canalId = ''
beforeAll(async () => {
  const { venueId, key } = mundo.m
  const { id: providerId } = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    update: {},
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  canalId = (
    await prisma.ecommerceMerchant.create({
      data: {
        ...{ venueId, providerId, businessName: key, contactEmail: `${key}@example.test`, publicKey: cuid(), secretKeyHash: cuid() },
        ...{ providerCredentials: { connectAccountId: 'acct_itest_A' }, chargesEnabled: true, platformFeeBps: 100, sandboxMode: true },
      },
    })
  ).id
  await prisma.terminal.create({ data: { venueId, serialNumber: SERIE, name: 'Caja 1', type: 'TPV_ANDROID', status: 'ACTIVE' } })
  terminalRegistry.register(SERIE, 'el-socket', venueId)
  jest.spyOn(socketManager, 'getServer').mockReturnValue({
    to: () => ({
      emit: (_evento: string, pedido: { requestId: string; amountCents?: number }) => {
        mandados.push({ ...pedido })
        const amountCents = terminalVieja ? undefined : pedido.amountCents
        setImmediate(() => terminalPaymentService.handleRefundRequestResult({ requestId: pedido.requestId, status: 'opened', amountCents }))
      },
    }),
  } as never)
})
beforeEach(() => {
  stripe.normal()
  mandados.length = 0
  terminalVieja = false
})

const BAJA = 'Lo que esa venta haya dado de comisión, puntos, sellos o referidos se ajusta después y aparte, en la parte que le toque.'
const SE_AJUSTA = 'Lo que haya dado de comisión, puntos, sellos o referidos se ajusta aparte, y aquí todavía no se confirma.'
const SIN_COMISION_DE_STRIPE = 'es una regla de Stripe: aquí no se guarda'
const COMISION = 'El negocio no recupera la comisión de Stripe de este cobro.'
const YA_PEDIDA = 'Esa devolución ya se había pedido: no se hace otra. '

/** Lo que pagó Ana Prueba con una liga de pago o en línea. */
async function pagadoPorAna(ventaCents: number, pago: Prisma.PaymentUncheckedUpdateInput = {}) {
  const { venueId } = mundo.m
  const l = await ligaPagada({ venueId, canalId } as NegocioConLigas, stripe, { ventaCents })
  const ana = await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Prueba' } })
  await prisma.orderCustomer.create({ data: { orderId: l.orderId, customerId: ana.id, isPrimary: true } })
  await prisma.payment.update({ where: { id: l.paymentId }, data: pago })
  const { orderNumber: folio } = await prisma.order.update({ where: { id: l.orderId }, data: { customerName: 'Ana Prueba' } })
  return { ...l, folio }
}
const devuelto = ({ orderId }: Liga, amount: number): Efecto => ({
  tabla: 'Payment',
  es: { orderId, type: 'REFUND' },
  a: { amount: -amount, method: 'CREDIT_CARD', status: 'COMPLETED' },
})
const aLaTarjeta = (de: Record<string, unknown>, status: string, amountCents: number): Efecto => ({
  tabla: 'OnlineOrderCardRefund',
  es: de,
  a: { status, amountCents },
})
/** Sin la comisión: a una venta en línea nadie la atendió. La de una comisión se ve en `devolucion`. */
const encargos = ({ orderId }: Liga): Efecto[] =>
  ['REFERRAL', 'LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'].map(kind => ({
    ...{ tabla: 'PaymentEffect', es: { orderId, kind }, a: { status: 'PENDING' } },
  }))
/** `pesos`: lo devuelto. De la comisión de Avoqado (1 %) regresa su parte; la de Stripe, no. */
const interno = (pesos = 0): NonNullable<Caso['interno']> => ({
  'Payment.feeAmount': [-pesos / 100, 'la parte de la comisión de Avoqado que regresa'],
  'Payment.netAmount': [(-pesos * 99) / 100, 'lo devuelto, menos esa parte'],
  'Payment.feePercentage': 'la comisión de Avoqado',
  ...porDentro('Payment', ['processor', 'fundsFlow', 'posRawData', 'source'], 'cómo se anota en el libro'),
  'Payment.processorData': 'cuánto se le ha devuelto a ese pago',
  'Payment.idempotencyKey': 'con qué se reconoce si se repite',
  'Payment.processedById': [mundo.m.owner, 'quien la pide es quien confirma'],
  ...porDentro(
    'OnlineOrderCardRefund',
    ['key', 'requestHash', 'nextCheckAt', 'lastSentAt', 'recordedAt', 'stampReversedAt', 'merchantSnapshot', 'detalle', 'feeRefundedCents'],
    'con qué se sigue en Stripe',
  ),
  'OnlineOrderCardRefund.stripeRefundId': [expect.stringMatching(/^re_liga_/), 'el reembolso en Stripe'],
  'OnlineOrderCardRefund.staffId': [mundo.m.owner, 'quien la pide es quien confirma'],
  ...porDentro('PaymentEffect', ['payload', 'dedupeKey', 'nextAttemptAt'], 'el encargo de ajustarlo'),
  ...porDentro('OnlineOrder', ['refundRequestedAt', 'refundedAt', 'completedAt'], 'cuándo se pidió y cuándo se cerró'),
  DigitalReceipt: 'su comprobante',
})
const mandadoAStripe = (l: Liga, amount: number) => ({
  leer: () => stripe.espias.refund.mock.calls.map(([, p]) => ({ paymentIntentId: p.paymentIntentId, amount: p.amount })),
  es: [{ paymentIntentId: l.pi, amount }],
})

ensena(
  'refund_payment_link_to_card',
  'una parte, y el banco la confirma',
  ['venueId', 'paymentId', 'amount', 'reason=returned_goods', 'note'],
  async () => {
    const l = await pagadoPorAna(10_000)
    return {
      c: mundo.c,
      interno: interno(40),
      conocidos: [mundo.m.venueId, mundo.m.owner, '$60.00'],
      mandado: mandadoAStripe(l, 4_000),
      pedir: { venueId: mundo.m.venueId, paymentId: l.paymentId, amount: 40, reason: 'returned_goods', note: 'No le quedó' },
      mensaje: [
        {
          dice: `Se devuelven $40.00 de la cuenta ${l.folio} de Ana Prueba a la tarjeta con que se pagó, terminación 4242.`,
          guarda: [devuelto(l, 40), aLaTarjeta({ paymentId: l.paymentId }, 'RECORDED', 4_000)],
        },
        { dice: 'De ese pago quedarían $60.00 por devolver.', regla: 'es la resta: $100.00 menos lo que se devuelve' },
        { dice: COMISION, regla: SIN_COMISION_DE_STRIPE },
        { dice: BAJA, guarda: encargos(l) },
      ],
      datos: {
        devolucionesVistas: [],
        idempotencyKey: expect.any(String),
        preview: { pago: l.paymentId, devolver: 40, quedan: 100, tarjeta: '4242', motivo: 'RETURNED_GOODS', nota: 'No le quedó' },
      },
      contesta: guardado => ({
        ok: true,
        status: 'RECORDED',
        cardRefundStatus: 'RECORDED',
        cardRefundId: laFila(guardado, 'OnlineOrderCardRefund').id,
        refundId: laFila(guardado, 'Payment').id,
        replay: false,
        message: `Devolución registrada: $40.00 a la tarjeta del cliente. ${SE_AJUSTA}`,
      }),
      alRepetir: { replay: true, message: `${YA_PEDIDA}Devolución registrada: $40.00 a la tarjeta del cliente. ${SE_AJUSTA}` },
    }
  },
)

const FALTA_CONFIRMAR =
  'El reembolso a la tarjeta ya está pedido y falta que se confirme que salió. No se lo des por otro lado: le puede llegar dos veces. La venta se ajusta cuando se confirme; si no sale, se avisa al negocio.'

ensena(
  'refund_payment_link_to_card',
  'todo, y el banco todavía no la confirma',
  ['venueId', 'paymentId', 'amount', 'reason=cancelled_order'],
  async () => {
    stripe.siguiente = 'PENDING'
    const l = await pagadoPorAna(10_000)
    return {
      c: mundo.c,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner],
      mandado: mandadoAStripe(l, 10_000),
      pedir: { venueId: mundo.m.venueId, paymentId: l.paymentId, amount: 100, reason: 'cancelled_order' },
      mensaje: [
        {
          dice: `Se devuelven $100.00 de la cuenta ${l.folio} de Ana Prueba a la tarjeta con que se pagó, terminación 4242.`,
          guarda: aLaTarjeta({ paymentId: l.paymentId }, 'PENDING', 10_000),
        },
        { dice: 'Es todo lo que quedaba por devolver de ese pago.', regla: 'es el pago completo: $100.00' },
        { dice: COMISION, regla: SIN_COMISION_DE_STRIPE },
        { dice: BAJA, regla: 'pasa cuando el banco la confirma; aquí todavía no, y al terminar se dice' },
      ],
      datos: {
        devolucionesVistas: [],
        idempotencyKey: expect.any(String),
        preview: { pago: l.paymentId, devolver: 100, quedan: 100, tarjeta: '4242', motivo: 'CANCELLED_ORDER', nota: null },
      },
      contesta: guardado => ({
        ok: true,
        status: 'PENDING',
        cardRefundStatus: 'PENDING',
        cardRefundId: laFila(guardado, 'OnlineOrderCardRefund').id,
        refundId: null,
        replay: false,
        message: FALTA_CONFIRMAR,
      }),
      alRepetir: { replay: true, message: `${YA_PEDIDA}${FALTA_CONFIRMAR}` },
    }
  },
)

it('🔴 el banco ya devolvió el dinero y aquí no se pudo anotar: dice que ya salió, no que falta confirmarlo', async () => {
  const l = await pagadoPorAna(10_000)
  const pedir = { venueId: mundo.m.venueId, paymentId: l.paymentId, amount: 100, reason: 'cancelled_order' }
  const v = await mundo.c.call('refund_payment_link_to_card', pedir)
  stripe.espias.comision.mockRejectedValueOnce(new Error('socket hang up'))
  const hecho = await mundo.c.call('refund_payment_link_to_card', {
    ...{ ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken },
  })
  expect(hecho).toMatchObject({ ok: true, cardRefundStatus: 'SUCCEEDED', refundId: null })
  expect(hecho.message).toBe(
    'Stripe ya le mandó el dinero a la tarjeta del cliente: no se lo des por otro lado. Falta anotarlo en la venta, y se vuelve a intentar solo.',
  )
  expect(await prisma.payment.count({ where: { orderId: l.orderId, type: 'REFUND' } })).toBe(0)
})

/** Un pedido en línea de Ana Prueba ya cobrado a su tarjeta. `nadie`: entró solo, sin que alguien lo aceptara. */
async function pedidoPagado(totalCents: number, { nadie }: { nadie: boolean }) {
  const { venueId } = mundo.m
  const l = await pagadoPorAna(totalCents, { type: 'REGULAR' })
  await prisma.order.update({ where: { id: l.orderId }, data: { source: 'WEB', type: 'PICKUP', status: 'CONFIRMED', completedAt: null } })
  const { id: onlineOrderId } = await prisma.onlineOrder.create({
    data: {
      ...{ venueId, orderId: l.orderId, trackingToken: cuid(), paymentMode: 'CARD_ONLINE', requiresAcceptance: !nadie, status: 'ACCEPTED' },
      ...{ acceptedAt: new Date(), acceptDeadlineAt: new Date() },
    },
  })
  const { id: chargeId } = await prisma.onlineOrderCharge.create({
    data: {
      ...{ venueId, onlineOrderId, ecommerceMerchantId: canalId, idempotencyKey: cuid(), trackingToken: cuid(), requestHash: cuid() },
      ...{ customerPhone: '+525555000000', request: {}, checkoutExpiresAt: new Date(), platformFeeBps: 100 },
      ...{ applicationFeeCents: l.feeCents, amount: totalCents / 100, paymentIntentId: l.pi, status: 'CAPTURED' },
      ...{ capturedAt: new Date(), capturedAmount: totalCents / 100 },
      merchantSnapshot: { connectAccountId: 'acct_itest_A', sandboxMode: true, providerCode: 'STRIPE_CONNECT' },
    },
  })
  return { ...l, onlineOrderId, chargeId }
}
const CON_TARJETA = 'Con tarjeta, el negocio no recupera la comisión de Stripe de este cobro.'

ensena(
  'online_order_card_refund',
  'una parte de un pedido que aceptó el negocio, con nota',
  ['venueId', 'orderId', 'amount', 'reason=RETURNED_GOODS', 'note'],
  async () => {
    const l = await pedidoPagado(10_000, { nadie: false })
    return {
      c: mundo.c,
      interno: interno(40),
      conocidos: [mundo.m.venueId, mundo.m.owner, l.paymentId],
      mandado: mandadoAStripe(l, 4_000),
      copia: ['expectedLatestRefundId'],
      pedir: { venueId: mundo.m.venueId, orderId: l.orderId, amount: 40, reason: 'RETURNED_GOODS', note: 'Llegó frío' },
      mensaje: [
        {
          dice: `Se devuelven $40.00 del pedido ${l.folio} de Ana Prueba a la tarjeta con que se pagó.`,
          guarda: [devuelto(l, 40), aLaTarjeta({ chargeId: l.chargeId }, 'RECORDED', 4_000)],
        },
        { dice: CON_TARJETA, regla: SIN_COMISION_DE_STRIPE },
        { dice: BAJA, guarda: encargos(l) },
      ],
      datos: {
        expectedLatestRefundId: null,
        preview: {
          ...{ pedido: l.folio, cliente: 'Ana Prueba', cobrado: 100, devolver: 40, motivo: 'RETURNED_GOODS', nota: 'Llegó frío' },
          efecto: `Se devuelven $40.00 a la tarjeta del cliente. ${CON_TARJETA}`,
        },
      },
      contesta: guardado => ({
        ok: true,
        status: 'RECORDED',
        cardRefundStatus: 'RECORDED',
        cardRefundId: laFila(guardado, 'OnlineOrderCardRefund').id,
        refundId: laFila(guardado, 'Payment').id,
        replay: false,
        message: `Devolución registrada: $40.00 a la tarjeta del cliente. ${SE_AJUSTA}`,
      }),
      alRepetir: { replay: true, message: `${YA_PEDIDA}Devolución registrada: $40.00 a la tarjeta del cliente. ${SE_AJUSTA}` },
    }
  },
)

ensena(
  'online_order_card_refund',
  'uno que entró solo: completo, y se cierra',
  ['venueId', 'orderId', 'amount', 'reason=CANCELLED_ORDER'],
  async () => {
    const l = await pedidoPagado(10_000, { nadie: true })
    const cierra = 'También lo cierra como «Devuelto»: ya no se entrega ni se prepara.'
    const quedo = `Devolución registrada: $100.00 a la tarjeta del cliente. ${SE_AJUSTA} El pedido quedó como «Devuelto»: ya no se entrega.`
    return {
      c: mundo.c,
      interno: interno(100),
      conocidos: [mundo.m.venueId, mundo.m.owner, l.paymentId],
      mandado: mandadoAStripe(l, 10_000),
      copia: ['expectedLatestRefundId', 'expectedClosesAsRefunded'],
      pedir: { venueId: mundo.m.venueId, orderId: l.orderId, amount: 100, reason: 'CANCELLED_ORDER' },
      mensaje: [
        {
          dice: `Se devuelven $100.00 del pedido ${l.folio} de Ana Prueba a la tarjeta con que se pagó.`,
          guarda: [devuelto(l, 100), aLaTarjeta({ chargeId: l.chargeId }, 'RECORDED', 10_000)],
        },
        {
          dice: cierra,
          guarda: { tabla: 'OnlineOrder', es: { id: l.onlineOrderId }, de: { status: 'ACCEPTED' }, a: { status: 'COMPLETED' } },
        },
        { dice: CON_TARJETA, regla: SIN_COMISION_DE_STRIPE },
        { dice: BAJA, guarda: encargos(l) },
      ],
      datos: {
        expectedLatestRefundId: null,
        expectedClosesAsRefunded: true,
        preview: {
          ...{ pedido: l.folio, cliente: 'Ana Prueba', cobrado: 100, devolver: 100, total: 100, motivo: 'CANCELLED_ORDER', nota: null },
          efecto: `Se devuelven $100.00 a la tarjeta del cliente. ${cierra} ${CON_TARJETA}`,
        },
      },
      contesta: guardado => ({
        ok: true,
        status: 'RECORDED',
        cardRefundStatus: 'RECORDED',
        cardRefundId: laFila(guardado, 'OnlineOrderCardRefund').id,
        refundId: laFila(guardado, 'Payment').id,
        replay: false,
        message: quedo,
      }),
      alRepetir: { replay: true, message: `${YA_PEDIDA}${quedo}` },
    }
  },
)

const enLaTerminal = async (excepcion?: string, porque?: string, parte?: number): Promise<Caso & { c: typeof mundo.c }> => {
  const cuanto = parte ? `$${parte}.00` : 'hasta $110.00'
  const l = await pagadoPorAna(10_000, {
    ...{ source: 'TPV', tipAmount: 10, processor: 'blumon', ecommerceMerchantId: null },
    maskedPan: '411111******4242',
  })
  return {
    c: mundo.c,
    conocidos: [parte ? cuanto : '$110.00'],
    mandado: {
      leer: () =>
        mandados.map(({ paymentId, terminalId, maxRefundableCents, amountCents, reason }) => ({
          ...{ paymentId, terminalId, maxRefundableCents, reason },
          ...(amountCents !== undefined && { amountCents }),
        })),
      es: [
        {
          ...{ paymentId: l.paymentId, terminalId: SERIE, maxRefundableCents: 11_000, reason: 'Salió roto' },
          ...(parte && { amountCents: parte * 100 }),
        },
      ],
    },
    pedir: {
      ...{ venueId: mundo.m.venueId, paymentId: l.paymentId, terminalId: SERIE },
      ...{ reason: 'Salió roto', ...(excepcion && { storeCreditOnlyException: excepcion }), ...(parte && { amount: parte }) },
    },
    mensaje: [
      {
        dice: `Esto ABRIRÁ en la terminal Caja 1 la devolución de la cuenta ${l.folio} de Ana Prueba, pagada con la tarjeta que termina en 4242, de ${cuanto}.`,
        regla: 'se le manda a la terminal: aquí no se guarda nada',
      },
      {
        dice: 'Todavía no se devuelve nada: el dinero sale cuando alguien lo confirma ahí, con la tarjeta del cliente.',
        sigueIgual: { tabla: 'Order', es: { id: l.orderId, paymentStatus: 'PAID' } },
      },
      ...(porque
        ? [
            {
              dice: `Sale a la tarjeta y no como saldo a favor porque ${porque}.`,
              regla: 'es la excepción que se eligió: el servicio la vuelve a exigir al mandarla',
            },
          ]
        : []),
      { dice: BAJA, regla: 'pasa cuando alguien la confirma en la terminal' },
    ],
    datos: {
      preview: {
        ...{
          paymentId: l.paymentId,
          terminalId: SERIE,
          amount: parte ?? null,
          maxRefundable: 110,
          reason: 'Salió roto',
          excepcionSoloSaldo: excepcion ?? null,
        },
        tarjetaUltimos4: '4242',
      },
    },
    contesta: () => ({
      ok: true,
      status: 'opened',
      requestId: mandados[0].requestId,
      message: `La terminal Caja 1 ya tiene abierta la devolución, de ${cuanto}. Falta que alguien la confirme ahí: hasta entonces no se ha devuelto nada.`,
    }),
  }
}
ensena(
  'refund_card_on_terminal',
  'un producto defectuoso',
  ['venueId', 'paymentId', 'terminalId', 'reason', 'storeCreditOnlyException=DEFECTIVE'],
  () => enLaTerminal('DEFECTIVE', 'el producto salió defectuoso'),
)
ensena(
  'refund_card_on_terminal',
  'un cobro por error',
  ['venueId', 'paymentId', 'terminalId', 'reason', 'storeCreditOnlyException=ACCIDENTAL_CHARGE'],
  () => enLaTerminal('ACCIDENTAL_CHARGE', 'fue un cobro por error'),
)
ensena(
  'refund_card_on_terminal',
  'un cobro fraudulento',
  ['venueId', 'paymentId', 'terminalId', 'reason', 'storeCreditOnlyException=FRAUDULENT_CHARGE'],
  () => enLaTerminal('FRAUDULENT_CHARGE', 'fue un cobro fraudulento'),
)
ensena(
  'refund_card_on_terminal',
  'una cuenta cancelada',
  ['venueId', 'paymentId', 'terminalId', 'reason', 'storeCreditOnlyException=CANCELLED_ORDER'],
  () => enLaTerminal('CANCELLED_ORDER', 'la cuenta se canceló'),
)

ensena('refund_card_on_terminal', 'sólo una parte', ['venueId', 'paymentId', 'terminalId', 'amount', 'reason'], () =>
  enLaTerminal(undefined, undefined, 40),
)

it('🔴 hz:15ec4b14:D7 · una terminal de una versión anterior abre con el total: lo dice, no «de $40.00»', async () => {
  terminalVieja = true
  const { pedir } = await enLaTerminal(undefined, undefined, 40)
  const vista = await mundo.c.call('refund_card_on_terminal', pedir)
  const hecho = await mundo.c.call('refund_card_on_terminal', {
    ...{ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken },
  })
  expect(hecho.message).toContain('no confirmó los $40.00: su app es de una versión anterior.')
  expect(hecho.message).toContain('encender «Reembolso parcial» y escribir ese importe')
})

it('🔴 entre leer y confirmar ya se devolvió una parte en la terminal: dice lo que de verdad queda', async () => {
  const l = await pagadoPorAna(10_000, {
    ...{ source: 'TPV', tipAmount: 10, processor: 'blumon', ecommerceMerchantId: null },
    processorData: { last4: '1881' },
  })
  const vista = await mundo.c.call('refund_card_on_terminal', { venueId: mundo.m.venueId, paymentId: l.paymentId, terminalId: SERIE })
  expect(vista.message).toContain('pagada con la tarjeta que termina en 1881, de hasta $110.00.')
  await prisma.payment.update({ where: { id: l.paymentId }, data: { processorData: { last4: '1881', refundedAmount: 40 } } })
  const hecho = await mundo.c.call('refund_card_on_terminal', {
    ...{ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken },
  })
  expect(hecho.message).toContain('ya tiene abierta la devolución, de hasta $70.00.')
  expect(mandados).toMatchObject([{ maxRefundableCents: 7_000 }])
})
