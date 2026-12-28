/** hz:39ee10e9:D9 · `issue_refund` y `refund_order_items`: de qué cuenta, cuánto, por dónde sale y qué más baja, dicho antes del «sí». */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { type Caso, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import type { Cambio } from '../../../__helpers__/loQueCambio'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import * as nombres from '@/services/shared/nombreDelPago'
import { categoria, cobro, netoVivo, orden, planear, procesarEfectos } from '../../commission/_mundoComisiones'
import { iniciarCancelacionDeVenta } from '@/services/giftCards/giftCardCancel.service'
import { sembrarVentaDeTarjetas } from '../../giftCards/sembrarTarjetasDeRegalo'
import { mundoDelAsistente, porDentro } from './_mundo'

// Antes que la limpieza del mundo: una caja apunta a la sucursal, y la libreta de las tarjetas sólo se escribe.
afterAll(async () => {
  await caja(false)
  if (!mundo.m) return
  const suyas = { where: { venueId: mundo.m.venueId } }
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.giftCardActivity.deleteMany(suyas)
    await tx.orderItem.deleteMany({ where: { order: suyas.where, giftCardId: { not: null } } })
    await tx.giftCard.deleteMany(suyas)
  })
})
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
/** El cobro original también cambia: la devolución es la fila nueva. */
const laDevolucion = (guardado: Cambio[]) => guardado.find(x => x.tabla === 'Payment' && x.fila.type === 'REFUND')?.fila.id
/** Lo que se ajusta después del «sí»: queda encargado en la misma transacción. */
const encargos = (
  orderId: string,
  cuantas = 1,
  cuales = ['COMMISSION', 'REFERRAL', 'LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'],
): Efecto[] =>
  cuales.map(kind => ({
    ...{ tabla: 'PaymentEffect', es: { orderId, kind }, a: { status: 'PENDING' }, cuantas },
  }))
const BAJA = 'Lo que esa venta haya dado de comisión, puntos, sellos o referidos se ajusta después y aparte, en la parte que le toque.'

const SE_AJUSTA = 'Lo que haya dado de comisión, puntos, sellos o referidos se ajusta aparte, y aquí todavía no se confirma.'
const CLIENTE_EN_CAJA = `Si todavía no se le da el dinero al cliente, falta entregárselo. ${SE_AJUSTA}`
const FALTA_DEVOLVER = `Si todavía no se le devuelve al cliente, falta hacerlo. ${SE_AJUSTA}`
/** Quien repite perdió la respuesta: oye que ya estaba y todo lo que decía la primera; lo que quedaba de ese pago, en pasado. */
const yRepite = (
  contesta: (guardado: Cambio[]) => { ok: boolean; refund: object; stock?: string[]; message: string },
): Pick<Caso, 'contesta' | 'alRepetir'> => ({
  contesta,
  alRepetir: guardado => ({
    alreadyRecorded: true,
    message: `Esta devolución ya estaba registrada: no la registres otra vez. ${contesta(guardado).message.replace(
      /De ese pago quedan (\S+) por devolver\./,
      'Cuando se hizo, quedaban $1 de ese pago por devolver.',
    )}`,
  }),
})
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
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 40, remainingRefundable: 60, status: 'COMPLETED' },
        message: `Devolución registrada: $40.00 en efectivo. De ese pago quedan $60.00 por devolver. La salida quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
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
      interno: {
        ...interno(),
        'Payment.reopenedAmount': 'la parte que vuelve a deberse',
        'Payment.reopenedTipAmount': 'la propina no se debe',
      },
      conocidos: [mundo.m.venueId, mundo.m.owner, '$50.00', '$100.00'],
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
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 40, remainingRefundable: 60, status: 'COMPLETED' },
        message: `Devolución registrada: $40.00 en efectivo. De ese pago quedan $60.00 por devolver. Ahora la cuenta ${folio} debe $90.00. La salida no quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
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
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 100, remainingRefundable: 0, status: 'COMPLETED' },
        message: `Devolución registrada: $100.00 por transferencia. ${FALTA_DEVOLVER}`,
      })),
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
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 30, remainingRefundable: 70, status: 'COMPLETED' },
        message: `Devolución registrada: $30.00 en efectivo. De ese pago quedan $70.00 por devolver. La salida quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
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
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 30, remainingRefundable: 70, status: 'COMPLETED' },
        message: `Devolución registrada: $30.00 por transferencia. De ese pago quedan $70.00 por devolver. ${FALTA_DEVOLVER}`,
      })),
    }
  },
)

/** Una venta de tarjetas de regalo en efectivo, con su cancelación ya iniciada: así se puede devolver. */
async function ventaDeTarjetas(montos: number[]) {
  const { venueId, orgId: organizationId, owner: staffId } = mundo.m
  const v = await sembrarVentaDeTarjetas({ venueId, organizationId, staffId, montos, metodo: 'CASH' })
  await iniciarCancelacionDeVenta(venueId, v.orderId, { staffId, operationKey: `cancelar-${v.orderId}` })
  const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: v.orderId } })
  return { ...v, paymentId: v.pagos[0].id, folio: orderNumber }
}

ensena(
  'issue_refund',
  'la venta de dos tarjetas de regalo: se apagan',
  ['venueId', 'paymentId', 'amount', 'reason=cancelled_order', 'idempotencyKey'],
  async () => {
    await caja(false)
    const v = await ventaDeTarjetas([400, 500])
    const { orderId, paymentId, folio, giftCardIds } = v
    return {
      c: mundo.c,
      interno: {
        ...interno(),
        'Payment.source': 'dónde se cobró esa venta',
        'GiftCard.deactivatedAt': 'cuándo se apagó',
        ...porDentro('GiftCardActivity', ['orderId', 'refundPaymentId'], 'de qué devolución es'),
        'GiftCardActivity.reason': 'por qué se apagó: se canceló su venta',
        'GiftCardActivity.balanceAfter': 'en cuánto quedó: ya se dijo que pierde todo',
        'GiftCardActivity.staffId': [mundo.m.owner, 'quien devuelve es quien confirma'],
      },
      conocidos: [mundo.m.venueId, mundo.m.owner, '$900.00'],
      pedir: pedir({ paymentId, amount: 900, reason: 'cancelled_order' }),
      mensaje: [
        { dice: `Esto DEVOLVERÁ $900.00 en efectivo del pago de $900.00 de la cuenta ${folio}.`, guarda: devuelto(orderId, 900) },
        {
          dice: 'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.',
          regla: 'depende de si hay una caja abierta al confirmar: aquí no la hay, y en «una parte y con la caja abierta» sí',
        },
        {
          dice: 'Las 2 tarjetas de regalo de esa venta quedan desactivadas y pierden su saldo de $900.00.',
          guarda: [400, 500].flatMap((balance, i) => [
            { tabla: 'GiftCard', es: { id: giftCardIds[i] }, de: { balance, status: 'BLOCKED' }, a: { balance: 0, status: 'DEACTIVATED' } },
            { tabla: 'GiftCardActivity', es: { giftCardId: giftCardIds[i] }, a: { type: 'DEACTIVATE', amount: balance } },
          ]),
        },
        // Esa venta no dejó comisión ni recomendación que ajustar.
        { dice: BAJA, guarda: encargos(orderId, 1, ['LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL']) },
      ],
      datos: vista(
        v,
        { originalTotal: 900, remainingRefundable: 900 },
        { refundAmount: 900, reason: 'CANCELLED_ORDER', saleDeCajonDeEfectivo: true },
      ),
      ...yRepite(guardado => ({
        ok: true,
        refund: { refundId: laDevolucion(guardado), amount: 900, remainingRefundable: 0, status: 'COMPLETED' },
        message: `Devolución registrada: $900.00 en efectivo. Las 2 tarjetas de regalo de esa venta quedaron desactivadas y perdieron su saldo de $900.00. La salida no quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
    }
  },
)

// ---- refund_order_items ----

type Cosa = { nombre: string; precio: number; cantidad?: number; kilos?: number; lleva?: 'QUANTITY' | 'RECIPE'; insumo?: string }
/** Una venta de productos ya cobrada. `lleva`: por pieza (hay 3) o por receta (0.2 L de su insumo por cada uno; hay 10). */
async function ventaDe(cosas: Cosa[], cobros: Array<{ monto: number; propina?: number; pago?: Prisma.PaymentUncheckedUpdateInput }>) {
  const { m } = mundo
  const { venueId } = m
  const orderId = await orden(m, { subtotal: cosas.reduce((s, c) => s + c.precio * (c.kilos ?? c.cantidad ?? 1), 0) })
  const { orderNumber: folio } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const categoryId = await categoria(m)
  const renglones: Array<{ id: string; productId: string; inventoryId?: string; insumoId?: string }> = []
  for (const { nombre, precio, cantidad = 1, kilos, lleva, insumo = 'Leche' } of cosas) {
    const sku = `${nombre}-${Date.now()}`
    const { id: insumoId } =
      lleva === 'RECIPE'
        ? await prisma.rawMaterial.create({
            data: {
              ...{ venueId, name: insumo, sku, category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME', currentStock: 10, minimumStock: 0 },
              ...{ reorderPoint: 0, costPerUnit: 20, avgCostPerUnit: 20 },
            },
          })
        : { id: undefined }
    const producto = await prisma.product.create({
      data: {
        ...{ venueId, categoryId, sku, name: nombre, price: precio, soldByWeight: kilos != null, trackInventory: !!lleva },
        ...(lleva ? { inventoryMethod: lleva } : {}),
        ...(lleva === 'QUANTITY' ? { inventory: { create: { venueId, currentStock: 3, minimumStock: 0 } } } : {}),
        ...(insumoId
          ? {
              recipe: {
                create: { portionYield: 1, totalCost: 4, lines: { create: [{ rawMaterialId: insumoId, quantity: 0.2, unit: 'LITER' }] } },
              },
            }
          : {}),
      },
      include: { inventory: true },
    })
    const { id } = await prisma.orderItem.create({
      data: {
        ...{ orderId, productId: producto.id, productName: nombre, quantity: cantidad, unitPrice: precio, taxAmount: 0 },
        ...(kilos ? { weightQuantity: kilos, weightUnit: 'KILOGRAM' } : {}),
        total: precio * (kilos ?? cantidad),
      },
    })
    renglones.push({ id, productId: producto.id, inventoryId: producto.inventory?.id, insumoId })
  }
  const pagos: string[] = []
  for (const { monto, propina, pago = {} } of cobros) {
    const id = await cobro(m, orderId, monto, { propina })
    await prisma.payment.update({ where: { id }, data: pago })
    await planear(id)
    pagos.push(id)
  }
  await procesarEfectos(m)
  return { orderId, folio, renglones, pagos }
}
const internoDeArticulos = (): NonNullable<Caso['interno']> => ({
  ...interno(),
  InventoryPosting: 'el vale de lo que regresa a existencias',
  'InventoryPosting.status': ['APPLIED', 'el regreso ya se hizo'],
  InventoryPostingLine: 'cada producto devuelto, en ese vale',
  'InventoryPostingLine.status': [expect.stringMatching(/^(APPLIED|SKIPPED)$/), 'si regresó o no: lo dice el movimiento de existencias'],
  ...Object.fromEntries(
    ['InventoryMovement.unitCost', 'RawMaterialMovement.costImpact', 'StockBatch.costPerUnit'].map(c => [
      c,
      [0, 'regresa al costo con que salió, y aquí la venta no lo tenía'] as [number, string],
    ]),
  ),
  ...porDentro('StockBatch', ['batchNumber', 'receivedDate', 'venueId'], 'el lote en que entra lo que regresa'),
})
/** Lo que contesta la devolución por artículos: el total y de qué pago salió cada parte. */
const hecha = (guardado: Cambio[], amount: number, partes: Array<[paymentId: string, amount: number]>, remainingRefundable = 0) => {
  const filas = guardado.filter(x => x.tabla === 'Payment' && x.fila.type === 'REFUND')
  const refunds = partes.map(([originalPaymentId, amount]) => ({
    refundId: filas.find(f => (f.fila.processorData as { originalPaymentId?: string })?.originalPaymentId === originalPaymentId)?.fila.id,
    originalPaymentId,
    amount,
  }))
  return { refundId: refunds[0].refundId, originalPaymentId: partes[0][0], amount, remainingRefundable, status: 'COMPLETED', refunds }
}
const SALE_DEL_CAJON =
  'Alguien tiene que entregarle los billetes al cliente; si el local tiene la caja abierta, la salida del cajón queda anotada.'

ensena(
  'refund_order_items',
  'dos productos que se pagaron de dos formas y uno regresa al estante',
  [
    'venueId',
    'paymentId',
    'items[].orderItemId',
    'items[].quantity',
    'restockOrderItemIds',
    'includeTip=false',
    'reason=returned_goods',
    'idempotencyKey',
  ],
  async () => {
    await caja(true)
    const v = await ventaDe(
      [
        { nombre: 'Vela', precio: 30, cantidad: 2, lleva: 'QUANTITY' },
        { nombre: 'Playera', precio: 40 },
      ],
      [{ monto: 50 }, { monto: 50, pago: TRANSFERENCIA }],
    )
    const { orderId, folio, pagos } = v
    const [vela, playera] = v.renglones
    const parts = [
      { paymentId: pagos[0], saleCents: 5000, tipCents: 0 },
      { paymentId: pagos[1], saleCents: 2000, tipCents: 0 },
    ]
    return {
      c: mundo.c,
      interno: internoDeArticulos(),
      conocidos: [mundo.m.venueId, mundo.m.owner, await sesion(), vela.id, playera.id, vela.productId, playera.productId, '$70.00'],
      pedir: pedir({
        paymentId: pagos[0],
        items: [
          { orderItemId: vela.id, quantity: 1 },
          { orderItemId: playera.id, quantity: 1 },
        ],
        restockOrderItemIds: [vela.id],
        includeTip: false,
        reason: 'returned_goods',
      }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ 1 Vela y 1 Playera de la cuenta ${folio}, por $70.00: $50.00 en efectivo y $20.00 por transferencia.`,
          guarda: [
            { tabla: 'Payment', es: { orderId, type: 'REFUND', method: 'CASH' }, a: { amount: -50, status: 'COMPLETED' } },
            { tabla: 'Payment', es: { orderId, type: 'REFUND', method: 'BANK_TRANSFER' }, a: { amount: -20, status: 'COMPLETED' } },
          ],
        },
        { dice: SALE_DEL_CAJON, guarda: saleDeLaCaja(orderId, 50) },
        { dice: 'Lo que no es efectivo sólo queda registrado: alguien tiene que hacerle la devolución al cliente.', regla: NO_MUEVE_NADA },
        {
          dice: 'Regresa a existencias 1 Vela, si las lleva y no había regresado antes. No regresa 1 Playera. Al terminar te digo qué regresó.',
          guarda: [
            { tabla: 'Inventory', es: { productId: vela.productId }, de: { currentStock: 3 }, a: { currentStock: 4 } },
            {
              tabla: 'InventoryMovement',
              es: { inventoryId: vela.inventoryId },
              a: { quantity: 1, type: 'ADJUSTMENT', reason: 'Devolución: regresa al inventario' },
            },
          ],
        },
        { dice: BAJA, guarda: encargos(orderId, 2) },
      ],
      datos: {
        parts,
        devolucionesVistas: [],
        preview: {
          total: 70,
          products: ['1 Vela', '1 Playera'],
          returnsToStock: ['1 Vela'],
          parts,
          detail: [
            { paymentId: pagos[0], method: 'CASH', amount: 50, saleDeCajonDeEfectivo: true },
            { paymentId: pagos[1], method: 'BANK_TRANSFER', amount: 20, saleDeCajonDeEfectivo: false },
          ],
          tipAvailable: 0,
        },
      },
      ...yRepite(guardado => ({
        ok: true,
        refund: hecha(guardado, 70, [
          [pagos[0], 50],
          [pagos[1], 20],
        ]),
        stock: ['1 Vela'],
        message: `Devolución registrada: $70.00: $50.00 en efectivo y $20.00 por transferencia. La salida quedó anotada en la caja. Si todavía no se le da el dinero al cliente, falta entregárselo. Si todavía no se le devuelve al cliente, falta hacerlo. Regresó a existencias 1 Vela. ${SE_AJUSTA}`,
      })),
    }
  },
)

const NADA_REGRESA = 'Nada regresa a existencias.'
/** Un solo producto de $100 cobrado en un solo pago. */
const unaPlayera = async (pago?: { propina?: number; pago?: Prisma.PaymentUncheckedUpdateInput }) =>
  ventaDe([{ nombre: 'Playera', precio: 100, lleva: 'QUANTITY' }], [{ monto: 100, ...pago }])

ensena(
  'refund_order_items',
  'con su propina y una nota, sin regresar nada al estante',
  [
    'venueId',
    'paymentId',
    'items[].orderItemId',
    'items[].quantity',
    'includeTip=true',
    'note',
    'reason=cancelled_order',
    'idempotencyKey',
  ],
  async () => {
    await caja(false)
    const { orderId, folio, pagos, renglones } = await unaPlayera({ propina: 10 })
    const ana = await prisma.customer.create({ data: { venueId: mundo.m.venueId, firstName: 'Ana', lastName: 'Prueba' } })
    await prisma.orderCustomer.create({ data: { orderId, customerId: ana.id, isPrimary: true } })
    const parts = [{ paymentId: pagos[0], saleCents: 10000, tipCents: 1000 }]
    return {
      c: mundo.c,
      interno: internoDeArticulos(),
      conocidos: [mundo.m.venueId, mundo.m.owner, renglones[0].id, renglones[0].productId, 1],
      pedir: pedir({
        paymentId: pagos[0],
        items: [{ orderItemId: renglones[0].id, quantity: 1 }],
        includeTip: true,
        reason: 'cancelled_order',
        note: 'No era su talla',
      }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ 1 Playera de la cuenta ${folio} de Ana Prueba, por $110.00 en efectivo. Incluye $10.00 de propina.`,
          guarda: devuelto(orderId, 100, { tipAmount: -10, netAmount: -110 }),
        },
        { dice: SALE_DEL_CAJON, regla: 'depende de si hay una caja abierta al confirmar: aquí no la hay, y en «dos productos…» sí' },
        { dice: NADA_REGRESA, sigueIgual: { tabla: 'Inventory', es: { productId: renglones[0].productId, currentStock: 3 } } },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: {
        parts,
        devolucionesVistas: [],
        preview: {
          total: 110,
          products: ['1 Playera'],
          returnsToStock: [],
          parts,
          detail: [{ paymentId: pagos[0], method: 'CASH', amount: 110, saleDeCajonDeEfectivo: true }],
          tipAvailable: 10,
        },
      },
      ...yRepite(guardado => ({
        ok: true,
        refund: hecha(guardado, 110, [[pagos[0], 110]]),
        message: `Devolución registrada: $110.00 en efectivo. La salida no quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
    }
  },
)

ensena(
  'refund_order_items',
  'algo por kilo y algo con receta, los dos regresan',
  ['venueId', 'paymentId', 'items[].orderItemId', 'items[].quantity', 'restockOrderItemIds', 'reason=other', 'idempotencyKey'],
  async () => {
    await caja(false)
    const v = await ventaDe(
      [
        { nombre: 'Queso', precio: 200, kilos: 0.75, lleva: 'QUANTITY' },
        { nombre: 'Latte', precio: 50, cantidad: 3, lleva: 'RECIPE' },
      ],
      [{ monto: 300, pago: TRANSFERENCIA }],
    )
    const { orderId, folio, pagos } = v
    const [queso, latte] = v.renglones
    const parts = [{ paymentId: pagos[0], saleCents: 25000, tipCents: 0 }]
    return {
      c: mundo.c,
      interno: internoDeArticulos(),
      conocidos: [mundo.m.venueId, mundo.m.owner, queso.id, latte.id, queso.productId, latte.productId, latte.insumoId, 2],
      pedir: pedir({
        paymentId: pagos[0],
        items: [
          { orderItemId: queso.id, quantity: 1 },
          { orderItemId: latte.id, quantity: 2 },
        ],
        restockOrderItemIds: [queso.id, latte.id],
        reason: 'other',
      }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ Queso (0.750 kg) y 2 Latte de la cuenta ${folio}, por $250.00 por transferencia.`,
          guarda: devuelto(orderId, 250, TRANSFERENCIA),
        },
        { dice: 'Lo que no es efectivo sólo queda registrado: alguien tiene que hacerle la devolución al cliente.', regla: NO_MUEVE_NADA },
        {
          dice: 'Regresa a existencias Queso (0.750 kg) y 2 Latte, si las lleva y no había regresado antes. Al terminar te digo qué regresó.',
          guarda: [
            { tabla: 'Inventory', es: { productId: queso.productId }, de: { currentStock: 3 }, a: { currentStock: 3.75 } },
            {
              tabla: 'InventoryMovement',
              es: { inventoryId: queso.inventoryId },
              a: { quantity: 0.75, type: 'ADJUSTMENT', reason: 'Devolución: regresa al inventario' },
            },
            { tabla: 'RawMaterial', es: { id: latte.insumoId }, de: { currentStock: 10 }, a: { currentStock: 10.4 } },
            {
              tabla: 'RawMaterialMovement',
              es: { rawMaterialId: latte.insumoId },
              a: { quantity: 0.4, type: 'ADJUSTMENT', reason: 'Devolución: Latte regresa al inventario', unit: 'LITER' },
            },
            {
              tabla: 'StockBatch',
              es: { rawMaterialId: latte.insumoId },
              a: { initialQuantity: 0.4, remainingQuantity: 0.4, unit: 'LITER' },
            },
          ],
        },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: {
        parts,
        devolucionesVistas: [],
        preview: {
          total: 250,
          products: ['Queso (0.750 kg)', '2 Latte'],
          returnsToStock: ['Queso (0.750 kg)', '2 Latte'],
          parts,
          detail: [{ paymentId: pagos[0], method: 'BANK_TRANSFER', amount: 250, saleDeCajonDeEfectivo: false }],
          tipAvailable: 0,
        },
      },
      ...yRepite(guardado => ({
        ok: true,
        refund: hecha(guardado, 250, [[pagos[0], 250]], 50),
        stock: ['0.75 kg de Queso', '0.4 L de Leche'],
        message: `Devolución registrada: $250.00 por transferencia. Si todavía no se le devuelve al cliente, falta hacerlo. Regresó a existencias 0.75 kg de Queso y 0.4 L de Leche. ${SE_AJUSTA}`,
      })),
    }
  },
)

ensena(
  'refund_order_items',
  'una parte ya la devolvió la terminal a la tarjeta',
  ['venueId', 'paymentId', 'items[].orderItemId', 'items[].quantity', 'covers', 'reason=accidental_charge', 'idempotencyKey'],
  async () => {
    await caja(false)
    const v = await ventaDe(
      [{ nombre: 'Playera', precio: 100, lleva: 'QUANTITY' }],
      [{ monto: 40 }, { monto: 60, pago: { method: 'CREDIT_CARD', source: 'TPV', maskedPan: '411111******4242' } }],
    )
    const { orderId, folio, pagos } = v
    const [playera] = v.renglones
    const { id: enLaTerminal } = await recordRefund(
      mundo.m.venueId,
      {
        ...{ venueId: mundo.m.venueId, originalPaymentId: pagos[1], amount: 6000, reason: 'CUSTOMER_REQUEST', isPartialRefund: false },
        ...{ currency: 'MXN', idempotencyKey: `terminal-${Date.now()}` },
      } as never,
      mundo.m.owner,
    )
    await procesarEfectos(mundo.m)
    const parts = [{ paymentId: pagos[0], saleCents: 4000, tipCents: 0 }]
    return {
      c: mundo.c,
      interno: internoDeArticulos(),
      conocidos: [mundo.m.venueId, mundo.m.owner, playera.id, playera.productId, enLaTerminal, 1],
      pedir: pedir({
        paymentId: pagos[0],
        items: [{ orderItemId: playera.id, quantity: 1 }],
        covers: [enLaTerminal],
        reason: 'accidental_charge',
      }),
      mensaje: [
        { dice: `Esto DEVOLVERÁ 1 Playera de la cuenta ${folio}, por $40.00 en efectivo.`, guarda: devuelto(orderId, 40) },
        {
          dice: 'Otros $60.00 ya los devolvió la terminal y no salen otra vez.',
          sigueIgual: { tabla: 'Payment', es: { id: enLaTerminal, amount: -60, status: 'COMPLETED' } },
        },
        { dice: SALE_DEL_CAJON, regla: 'depende de si hay una caja abierta al confirmar: aquí no la hay, y en «dos productos…» sí' },
        { dice: NADA_REGRESA, sigueIgual: { tabla: 'Inventory', es: { productId: playera.productId, currentStock: 3 } } },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: {
        parts,
        devolucionesVistas: [enLaTerminal],
        preview: {
          total: 40,
          products: ['1 Playera'],
          returnsToStock: [],
          parts,
          detail: [{ paymentId: pagos[0], method: 'CASH', amount: 40, saleDeCajonDeEfectivo: true }],
          tipAvailable: 0,
          alreadyReturnedOnTerminal: 60,
          terminalCards: [
            {
              ...{ paymentId: pagos[1], state: 'RETURNED', fits: true, covered: true, refundPaymentId: enLaTerminal },
              ...{ returnedAt: expect.any(String), last4: '4242', amount: 60 },
            },
          ],
        },
      },
      ...yRepite(guardado => ({
        ok: true,
        refund: hecha(guardado, 40, [[pagos[0], 40]]),
        message: `Devolución registrada: $40.00 en efectivo. La salida no quedó anotada en la caja. ${CLIENTE_EN_CAJA}`,
      })),
    }
  },
)

ensena(
  'refund_order_items',
  'un cobro que no reconoce, por transferencia',
  ['venueId', 'paymentId', 'items[].orderItemId', 'items[].quantity', 'reason=fraudulent_charge', 'idempotencyKey'],
  async () => {
    const { orderId, folio, pagos, renglones } = await unaPlayera({ pago: TRANSFERENCIA })
    const parts = [{ paymentId: pagos[0], saleCents: 10000, tipCents: 0 }]
    return {
      c: mundo.c,
      interno: internoDeArticulos(),
      conocidos: [mundo.m.venueId, mundo.m.owner, renglones[0].id, renglones[0].productId, 1],
      pedir: pedir({ paymentId: pagos[0], items: [{ orderItemId: renglones[0].id, quantity: 1 }], reason: 'fraudulent_charge' }),
      mensaje: [
        {
          dice: `Esto DEVOLVERÁ 1 Playera de la cuenta ${folio}, por $100.00 por transferencia.`,
          guarda: devuelto(orderId, 100, TRANSFERENCIA),
        },
        { dice: 'Lo que no es efectivo sólo queda registrado: alguien tiene que hacerle la devolución al cliente.', regla: NO_MUEVE_NADA },
        { dice: NADA_REGRESA, sigueIgual: { tabla: 'Inventory', es: { productId: renglones[0].productId, currentStock: 3 } } },
        { dice: BAJA, guarda: encargos(orderId) },
      ],
      datos: {
        parts,
        devolucionesVistas: [],
        preview: {
          total: 100,
          products: ['1 Playera'],
          returnsToStock: [],
          parts,
          detail: [{ paymentId: pagos[0], method: 'BANK_TRANSFER', amount: 100, saleDeCajonDeEfectivo: false }],
          tipAvailable: 0,
        },
      },
      ...yRepite(guardado => ({
        ok: true,
        refund: hecha(guardado, 100, [[pagos[0], 100]]),
        message: `Devolución registrada: $100.00 por transferencia. ${FALTA_DEVOLVER}`,
      })),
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

it('🔴 pidieron regresar algo que no lleva existencias: al terminar dice que no regresó nada', async () => {
  const { pagos, renglones } = await ventaDe([{ nombre: 'Peinado', precio: 100 }], [{ monto: 100 }])
  const v = await mundo.c.call(
    'refund_order_items',
    pedir({
      paymentId: pagos[0],
      items: [{ orderItemId: renglones[0].id, quantity: 1 }],
      restockOrderItemIds: [renglones[0].id],
      reason: 'other',
    }),
  )
  expect(v.message).toContain('Regresa a existencias 1 Peinado, si las lleva y no había regresado antes.')
  expect((await si(v, 'refund_order_items')).message).toContain('No regresó nada a existencias.')
})

/** Todos los renglones de una venta, enteros. */
const deTodo = (v: { pagos: string[]; renglones: Array<{ id: string }> }, regresan = v.renglones) =>
  pedir({
    paymentId: v.pagos[0],
    items: v.renglones.map(r => ({ orderItemId: r.id, quantity: 1 })),
    restockOrderItemIds: regresan.map(r => r.id),
    reason: 'other',
  })

it('🔴 con partes distintas de las que se vieron no devuelve nada', async () => {
  const v = await ventaDe([{ nombre: 'Peinado', precio: 100 }], [{ monto: 60 }, { monto: 40, pago: TRANSFERENCIA }])
  const vista = await mundo.c.call('refund_order_items', deTodo(v))
  const parts = vista.parts.map((p: { saleCents: number }) => ({ ...p, saleCents: p.saleCents + 1000 }))
  const r = await si({ ...vista, confirmationArguments: { ...vista.confirmationArguments, parts } }, 'refund_order_items')
  expect(r).toMatchObject({ ok: false, needsInput: true })
  expect(await prisma.payment.count({ where: { orderId: v.orderId, type: 'REFUND' } })).toBe(0)
})

it('🔴 dos cobros y los dos productos regresan: al terminar nombra los dos', async () => {
  const v = await ventaDe(
    [
      { nombre: 'Vela', precio: 50, lleva: 'QUANTITY' },
      { nombre: 'Playera', precio: 50, lleva: 'QUANTITY' },
    ],
    [{ monto: 50 }, { monto: 50, pago: TRANSFERENCIA }],
  )
  const hecho = await si(await mundo.c.call('refund_order_items', deTodo(v)), 'refund_order_items')
  expect(hecho.message).toContain('Regresó a existencias 1 Vela y 1 Playera.')
})

it('🔴 más productos de los que caben en el mensaje: dice cuántos son y la lista los trae todos, con sus extras', async () => {
  const nombres = ['Latte', 'Latte', 'Vela', 'Playera', 'Taza', 'Gorra', 'Termo']
  const v = await ventaDe(
    nombres.map(nombre => ({ nombre, precio: 10 })),
    [{ monto: 70 }],
  )
  for (const [i, name] of ['Almendra', 'Avena'].entries())
    await prisma.orderItemModifier.create({ data: { orderItemId: v.renglones[i].id, name, quantity: 1, price: 0 } })
  const vista = await mundo.c.call('refund_order_items', deTodo(v, [v.renglones[1]]))
  expect(vista.message).toContain('Esto DEVOLVERÁ 1 Latte con Almendra, 1 Latte con Avena, 1 Vela, 1 Playera, 1 Taza y 2 más de la cuenta')
  expect(vista.message).toContain('Son 7 en total: antes de confirmar te puedo decir la lista completa.')
  expect(vista.message).toContain('Regresa a existencias 1 Latte con Avena,')
  expect(vista.preview).toMatchObject({
    products: ['1 Latte con Almendra', '1 Latte con Avena', '1 Vela', '1 Playera', '1 Taza', '1 Gorra', '1 Termo'],
    returnsToStock: ['1 Latte con Avena'],
  })
})

it('🔴 regresan más de los que caben en el mensaje: al terminar la respuesta los trae todos', async () => {
  const nombres = ['Vela', 'Playera', 'Taza', 'Gorra', 'Termo', 'Libreta']
  const v = await ventaDe(
    nombres.map(nombre => ({ nombre, precio: 10, lleva: 'QUANTITY' as const })),
    [{ monto: 60 }],
  )
  const hecho = await si(await mundo.c.call('refund_order_items', deTodo(v)), 'refund_order_items')
  expect(hecho.message).toMatch(/Regresó a existencias (1 \w+, ){4}1 \w+ y 1 más\./)
  expect([...hecho.stock].sort()).toEqual(nombres.map(n => `1 ${n}`).sort())
})

it('🔴 repetir una devolución después de otra: lo que quedaba se dice en pasado', async () => {
  const v = await ventaDe([{ nombre: 'Peinado', precio: 100 }], [{ monto: 100 }])
  const pedir = (amount: number, idempotencyKey: string) => ({
    ...{ venueId: mundo.m.venueId, paymentId: v.pagos[0], amount, reason: 'returned_goods', idempotencyKey },
  })
  const primera = await mundo.c.call('issue_refund', pedir(30, `d9-b5-${Date.now()}`))
  expect((await si(primera)).message).toContain('De ese pago quedan $70.00 por devolver.')
  await si(await mundo.c.call('issue_refund', pedir(20, `d9-b5-otra-${Date.now()}`)))
  const dicho = (await si(primera)).message
  expect(dicho).toContain('Cuando se hizo, quedaban $70.00 de ese pago por devolver.')
  expect(dicho).not.toContain('quedan $70.00')
})

it('🔴 una parte la cobró la máquina de efectivo y otra fue transferencia: sólo la primera sale de la caja', async () => {
  await caja(true)
  const v = await ventaDe(
    [{ nombre: 'Vela', precio: 100 }],
    [
      { monto: 60, pago: { cashMachineRef: `QP-${Date.now()}` } },
      { monto: 40, pago: TRANSFERENCIA },
    ],
  )
  const vista = await mundo.c.call('refund_order_items', deTodo(v, []))
  expect(vista.message).toContain('por $100.00: $60.00 en efectivo y $40.00 por transferencia.')
  expect(vista.message).toContain(
    `${SALE_DEL_CAJON} Lo que no es efectivo sólo queda registrado: alguien tiene que hacerle la devolución al cliente.`,
  )
})
