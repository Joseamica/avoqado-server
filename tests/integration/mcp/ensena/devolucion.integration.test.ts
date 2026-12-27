/** hz:39ee10e9:D9 · `issue_refund` y `refund_order_items`: de qué cuenta, cuánto, por dónde sale y qué más baja, dicho antes del «sí». */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { type Caso, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import * as nombres from '@/services/shared/nombreDelPago'
import { cobro, netoVivo, orden, planear, procesarEfectos } from '../../commission/_mundoComisiones'
import { laFila, mundoDelAsistente, porDentro } from './_mundo'

// Antes que la limpieza del mundo: una caja apunta a la sucursal.
afterAll(() => caja(false))
const mundo = mundoDelAsistente('devolucion', registerPaymentTools)

/** Una venta ya cobrada (o con un abono, si `abono` es menos que el total), con la comisión de Ana ya calculada. */
async function venta(total: number, { abono = total, pago = {} as Prisma.PaymentUncheckedUpdateInput } = {}) {
  const { m } = mundo
  const orderId = await orden(m, { subtotal: total })
  const debe = total - abono
  const { orderNumber } = await prisma.order.update({
    where: { id: orderId },
    data: debe ? { status: 'PENDING', paymentStatus: 'PARTIAL', paidAmount: abono, remainingBalance: debe, completedAt: null } : {},
  })
  const paymentId = await cobro(m, orderId, abono)
  await prisma.payment.update({ where: { id: paymentId }, data: pago })
  await planear(paymentId)
  await procesarEfectos(m)
  return { orderId, paymentId, folio: orderNumber }
}
const pedir = (args: Record<string, unknown>) => ({
  venueId: mundo.m.venueId,
  idempotencyKey: `d9-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  ...args,
})
const devuelto = (orderId: string, amount: number, mas: Record<string, unknown> = {}): Efecto => ({
  tabla: 'Payment',
  es: { orderId, type: 'REFUND' },
  a: { amount: -amount, method: 'CASH', status: 'COMPLETED', ...mas },
})
/** Lo que se ajusta después del «sí»: queda encargado en la misma transacción. */
const encargos = (orderId: string, kinds = ['COMMISSION', 'REFERRAL', 'LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL']): Efecto[] =>
  kinds.map(kind => ({ tabla: 'PaymentEffect', es: { orderId, kind }, a: { status: 'PENDING' } }))
const BAJA = 'También baja lo que esa venta haya dado de comisión, puntos, sellos o referidos, en la parte que le toque.'

const SE_AJUSTA = 'Lo que haya dado de comisión, puntos, sellos o referidos se ajusta solo en unos minutos.'
const CLIENTE_EN_CAJA = `Si todavía no se le da el dinero al cliente, falta entregárselo. ${SE_AJUSTA}`
const FALTA_DEVOLVER = `Si todavía no se le devuelve al cliente, falta hacerlo. ${SE_AJUSTA}`
const YA_ESTABA: Pick<Caso, 'alRepetir'> = {
  alRepetir: {
    alreadyRecorded: true,
    message:
      'Esta devolución ya estaba registrada: no la registres otra vez. Si fue en efectivo, comprueba que ya se le dio al cliente; si todavía no se entrega, entrégalo una sola vez.',
  },
}
/** Una sola caja abierta, o ninguna. */
async function caja(abierta: boolean) {
  if (!mundo.m) return
  const { venueId, owner } = mundo.m
  await prisma.cashDrawerEvent.deleteMany({ where: { venueId } })
  await prisma.cashDrawerSession.deleteMany({ where: { venueId } })
  if (abierta)
    await prisma.cashDrawerSession.create({ data: { venueId, openedByStaffId: owner, openedByName: 'Cajera', startingAmount: 500 } })
}
const saleDeLaCaja = (orderId: string, amount: number): Efecto => ({
  tabla: 'CashDrawerEvent',
  es: { orderId },
  a: { type: 'PAY_OUT', amount },
})

/** La vista previa, además del mensaje. */
const vista = (v: { paymentId: string; folio: string }, pago: Record<string, unknown>, mas: Record<string, unknown>) => ({
  devolucionesVistas: [],
  preview: {
    payment: {
      id: v.paymentId,
      orderNumber: v.folio,
      method: 'CASH',
      originalTotal: 100,
      paidAt: expect.any(String),
      remainingRefundable: 100,
      ...pago,
    },
    refundMethod: null,
    note: null,
    ...mas,
  },
})
const interno = (): NonNullable<Caso['interno']> => ({
  ...porDentro('Payment', ['feeAmount', 'feePercentage'], 'una devolución a mano no cobra comisión de tarjeta'),
  'Payment.processor': 'la marca de que no la hizo una terminal',
  'Payment.fundsFlow': 'si el dinero sale de la caja: ya se dijo',
  'Payment.posRawData': 'la caja que estaba abierta',
  'Payment.processedById': [mundo.m.owner, 'quien la registra es quien confirma'],
  'Payment.processorData': 'cuánto se le ha devuelto a ese pago',
  'Payment.idempotencyKey': 'con qué se reconoce si se repite',
  DigitalReceipt: 'su comprobante',
  ...porDentro('CashDrawerEvent', ['note', 'sessionId', 'staffName'], 'la misma salida, en la caja abierta'),
  'CashDrawerEvent.localId': [expect.stringMatching(/^srv-refund:/), 'con qué se reconoce si se repite'],
  'CashDrawerEvent.staffId': [mundo.m.owner, 'quien la registra es quien confirma'],
  ...porDentro('PaymentEffect', ['payload', 'dedupeKey', 'nextAttemptAt'], 'el encargo de ajustarlo'),
})
const sesion = async () => (await prisma.cashDrawerSession.findFirst({ where: { venueId: mundo.m.venueId } }))?.id

ensena(
  'issue_refund',
  'en efectivo, una parte y con la caja abierta',
  ['venueId', 'paymentId', 'amount', 'reason=returned_goods', 'idempotencyKey'],
  async () => {
    await caja(true)
    const v = await venta(100)
    const { orderId, paymentId, folio } = v
    return {
      c: mundo.c,
      ...YA_ESTABA,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner, await sesion(), '$100.00', '$60.00'],
      pedir: pedir({ paymentId, amount: 40, reason: 'returned_goods' }),
      mensaje: [
        { dice: `Esto DEVOLVERÁ $40.00 en efectivo del pago de $100.00 de la cuenta ${folio}.`, guarda: devuelto(orderId, 40) },
        {
          dice: 'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.',
          guarda: saleDeLaCaja(orderId, 40),
        },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: vista(v, {}, { refundAmount: 40, reason: 'RETURNED_GOODS', saleDeCajonDeEfectivo: true }),
      contesta: guardado => ({
        ok: true,
        refund: { refundId: laFila(guardado, 'Payment').id, amount: 40, remainingRefundable: 60, status: 'COMPLETED' },
        message: `Devolución registrada: $40.00 en efectivo. De ese pago quedan $60.00 por devolver. La salida quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      }),
    }
  },
)

ensena(
  'issue_refund',
  'el abono de una cuenta que todavía debe, con nota',
  ['venueId', 'paymentId', 'amount', 'reason=cancelled_order', 'note', 'idempotencyKey'],
  async () => {
    await caja(false)
    const v = await venta(150, { abono: 100 })
    const { orderId, paymentId, folio } = v
    const ana = await prisma.customer.create({ data: { venueId: mundo.m.venueId, firstName: 'Ana', lastName: 'Prueba' } })
    await prisma.orderCustomer.create({ data: { orderId, customerId: ana.id, isPrimary: true } })
    return {
      c: mundo.c,
      ...YA_ESTABA,
      interno: {
        ...interno(),
        'Payment.reopenedAmount': 'la parte que vuelve a deberse',
        'Payment.reopenedTipAmount': 'la propina no se debe',
      },
      conocidos: [mundo.m.venueId, mundo.m.owner, '$50.00'],
      pedir: pedir({ paymentId, amount: 40, reason: 'cancelled_order', note: 'Ya no vienen todos' }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ $40.00 en efectivo del pago de $100.00 de la cuenta ${folio} de Ana Prueba.`,
          guarda: devuelto(orderId, 40),
        },
        {
          dice: 'Hoy la cuenta debe $50.00: lo que se devuelva de la venta vuelve a deberse.',
          guarda: {
            tabla: 'Order',
            es: { id: orderId },
            de: { remainingBalance: 50, paidAmount: 100 },
            a: { remainingBalance: 90, paidAmount: 60 },
          },
        },
        {
          dice: 'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.',
          regla: 'depende de si hay una caja abierta al confirmar: aquí no la hay, y en «una parte y con la caja abierta» sí',
        },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: vista(v, {}, { refundAmount: 40, reason: 'CANCELLED_ORDER', note: 'Ya no vienen todos', saleDeCajonDeEfectivo: true }),
      contesta: guardado => ({
        ok: true,
        refund: { refundId: laFila(guardado, 'Payment').id, amount: 40, remainingRefundable: 60, status: 'COMPLETED' },
        message: `Devolución registrada: $40.00 en efectivo. De ese pago quedan $60.00 por devolver. La cuenta ${folio} quedó debiendo $90.00. La salida no quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      }),
    }
  },
)

const TRANSFERENCIA = { method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' } as const
const A_MANO = 'Aquí sólo queda registrado: alguien tiene que hacerle la devolución al cliente.'
const NO_MUEVE_NADA = 'es de lo que pasa afuera: nadie en Avoqado manda ese dinero'

ensena(
  'issue_refund',
  'una transferencia, por donde se pagó',
  ['venueId', 'paymentId', 'amount', 'reason=accidental_charge', 'idempotencyKey'],
  async () => {
    const v = await venta(100, { pago: TRANSFERENCIA })
    const { orderId, paymentId, folio } = v
    return {
      c: mundo.c,
      ...YA_ESTABA,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner, '$100.00'],
      pedir: pedir({ paymentId, amount: 100, reason: 'accidental_charge' }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ $100.00 por transferencia del pago de $100.00 de la cuenta ${folio}.`,
          guarda: devuelto(orderId, 100, TRANSFERENCIA),
        },
        { dice: A_MANO, regla: NO_MUEVE_NADA },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: vista(v, { method: 'BANK_TRANSFER' }, { refundAmount: 100, reason: 'ACCIDENTAL_CHARGE', saleDeCajonDeEfectivo: false }),
      contesta: guardado => ({
        ok: true,
        refund: { refundId: laFila(guardado, 'Payment').id, amount: 100, remainingRefundable: 0, status: 'COMPLETED' },
        message: `Devolución registrada: $100.00 por transferencia. ${FALTA_DEVOLVER}`,
      }),
    }
  },
)

ensena(
  'issue_refund',
  'lo pagado por transferencia, en efectivo',
  ['venueId', 'paymentId', 'amount', 'reason=other', 'refundMethod=CASH', 'idempotencyKey'],
  async () => {
    await caja(true)
    const v = await venta(100, { pago: TRANSFERENCIA })
    const { orderId, paymentId, folio } = v
    return {
      c: mundo.c,
      ...YA_ESTABA,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner, await sesion(), '$100.00', '$70.00'],
      pedir: pedir({ paymentId, amount: 30, reason: 'other', refundMethod: 'CASH' }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ $30.00 en efectivo del pago de $100.00 de la cuenta ${folio}.`,
          guarda: devuelto(orderId, 30, { fundsFlow: 'CASH_DRAWER' }),
        },
        {
          dice: 'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.',
          guarda: saleDeLaCaja(orderId, 30),
        },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: vista(
        v,
        { method: 'BANK_TRANSFER' },
        { refundAmount: 30, reason: 'OTHER', refundMethod: 'CASH', saleDeCajonDeEfectivo: true },
      ),
      contesta: guardado => ({
        ok: true,
        refund: { refundId: laFila(guardado, 'Payment').id, amount: 30, remainingRefundable: 70, status: 'COMPLETED' },
        message: `Devolución registrada: $30.00 en efectivo. De ese pago quedan $70.00 por devolver. La salida quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      }),
    }
  },
)

ensena(
  'issue_refund',
  'lo pagado en efectivo, por transferencia',
  ['venueId', 'paymentId', 'amount', 'reason=fraudulent_charge', 'refundMethod=BANK_TRANSFER', 'idempotencyKey'],
  async () => {
    const v = await venta(100)
    const { orderId, paymentId, folio } = v
    return {
      c: mundo.c,
      ...YA_ESTABA,
      interno: interno(),
      conocidos: [mundo.m.venueId, mundo.m.owner, '$100.00', '$70.00'],
      pedir: pedir({ paymentId, amount: 30, reason: 'fraudulent_charge', refundMethod: 'BANK_TRANSFER' }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ $30.00 por transferencia del pago de $100.00 de la cuenta ${folio}.`,
          guarda: devuelto(orderId, 30, TRANSFERENCIA),
        },
        { dice: A_MANO, regla: NO_MUEVE_NADA },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: vista(v, {}, { refundAmount: 30, reason: 'FRAUDULENT_CHARGE', refundMethod: 'BANK_TRANSFER', saleDeCajonDeEfectivo: false }),
      contesta: guardado => ({
        ok: true,
        refund: { refundId: laFila(guardado, 'Payment').id, amount: 30, remainingRefundable: 70, status: 'COMPLETED' },
        message: `Devolución registrada: $30.00 por transferencia. De ese pago quedan $70.00 por devolver. ${FALTA_DEVOLVER}`,
      }),
    }
  },
)

const si = (v: { confirmationArguments: object; confirmationToken: string }, herramienta = 'issue_refund') =>
  mundo.c.call(herramienta, { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })

it('🔴 la devolución quedó y falla leer cómo quedó: lo dice, y no contesta un error para que la repitan', async () => {
  const { orderId, paymentId } = await venta(100)
  const v = await mundo.c.call('issue_refund', pedir({ paymentId, amount: 40, reason: 'other' }))
  jest.spyOn(nombres, 'conNombreDelCobro').mockRejectedValueOnce(new Error('se cayó la base'))
  const hecha = await si(v)
  expect(hecha).toMatchObject({ ok: true, refund: { amount: 40 } })
  expect(hecha.message).toContain('La devolución quedó registrada, pero no pude leer cómo quedó la cuenta. No la repitas')
  expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(1)
})

it('🔴 lo que dijo que se ajusta solo, se ajusta: la comisión baja en la parte devuelta', async () => {
  const { orderId, paymentId } = await venta(100)
  expect(await netoVivo({ orderId })).toBe('10.00')
  await si(await mundo.c.call('issue_refund', pedir({ paymentId, amount: 40, reason: 'other' })))
  await procesarEfectos(mundo.m)
  expect(await netoVivo({ orderId })).toBe('6.00')
})
