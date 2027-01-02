import type { Order, PaymentType, Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'

/**
 * La cuenta de un encargo guarda sus abonos semanas antes de ser venta. Dos preguntas, y ninguna le quita nada a una cuenta sin encargo:
 *
 * - `YA_ES_VENTA`: pagada completa. Para ventas, metas y reportes: antes de eso, los abonos son dinero adelantado.
 * - `NO_ESTA_EN_CURSO`: además vale la entregada debiendo (`payLater`), que es una cuenta por cobrar como cualquier otra. Para las
 *   listas de cuentas abiertas.
 *
 * 🔴 Las dos son un `OR`: van dentro de `AND: [...]`, nunca con `...`, que se pisa sin error con el `OR` de una búsqueda.
 * En positivo y nunca con `NOT`: `payLater` vacío (cuentas viejas) desaparecería, como en `porCobrar.ts`.
 * Qué hace cada lector está en `tests/unit/architecture/encargosLectores.test.ts`.
 */
export const YA_ES_VENTA: Prisma.OrderWhereInput = { OR: [{ workOrderId: null }, { paymentStatus: 'PAID' }] }

export const NO_ESTA_EN_CURSO: Prisma.OrderWhereInput = { OR: [{ workOrderId: null }, { paymentStatus: 'PAID' }, { payLater: true }] }

/** `YA_ES_VENTA` en SQL. `o` es el alias de la cuenta, o `"Order"`. */
export function sqlYaEsVenta(o: string): string {
  return `(${o}."workOrderId" IS NULL OR ${o}."paymentStatus" = 'PAID')`
}

/** `NO_ESTA_EN_CURSO` en SQL. `o` es el alias de la cuenta, o `"Order"`. */
export function sqlNoEstaEnCurso(o: string): string {
  return `(${o}."workOrderId" IS NULL OR ${o}."paymentStatus" = 'PAID' OR ${o}."payLater" IS TRUE)`
}

/** La etiqueta (en `Order.tags`) de la que se cerró sin un cobro en ese momento: se perdonó lo que faltaba, se canceló o bajó su precio. */
export const CERRADA_SIN_COBRO = 'cerrada-sin-cobro'

/**
 * Cuál de sus cobros la dejó pagada: de los del turno de la venta, el de hora más cercana a ella (la base se la pone en la transacción de
 * ese cobro). Cerrada sin cobro, ninguno: donde no hay turnos parecería el último abono. `payments`: sólo los `COMPLETED`.
 */
export function cobroQueLaLiquido<P extends { type: PaymentType | null; shiftId: string | null; createdAt: Date }>(cuenta: {
  shiftId: string | null
  createdAt: Date
  tags: string[]
  payments: P[]
}): P | undefined {
  if (cuenta.tags.includes(CERRADA_SIN_COBRO)) return undefined
  const lejos = (p: P) => Math.abs(+p.createdAt - +cuenta.createdAt)
  return cuenta.payments.filter(p => p.type !== 'REFUND' && p.shiftId === cuenta.shiftId).sort((a, b) => lejos(a) - lejos(b))[0]
}

export const folioDeEncargo = (n: number): string => `E-${String(n).padStart(4, '0')}`

/** Lo que se lee de la cuenta de un cobro para decir de qué encargo es. */
export const DE_QUE_ENCARGO = { workOrder: { select: { id: true, number: true } } } satisfies Prisma.OrderSelect

type ConSuEncargo = { workOrder?: { id: string; number: number } | null }
export type EncargoDelCobro = { workOrder?: { id: string; folio: string } }

/** De qué encargo es un cobro, para esparcirlo en su fila. Si no es de ninguno el campo no viene: esa respuesta queda como siempre. */
export function encargoDelCobro(cuenta: ConSuEncargo | null | undefined): EncargoDelCobro {
  const w = cuenta?.workOrder
  return w ? { workOrder: { id: w.id, folio: folioDeEncargo(w.number) } } : {}
}

/** Lo mismo para un cobro que viaja entero: sube el dato a su fila y deja `order` con la forma que ya leen las apps. */
export function filaConEncargo<T extends { order?: ConSuEncargo | null }>(cobro: T): T & EncargoDelCobro {
  if (!cobro.order) return cobro
  const { workOrder, ...order } = cobro.order
  return { ...cobro, order: order as T['order'], ...encargoDelCobro({ workOrder }) }
}

/**
 * Desde cuándo se debe una cuenta por cobrar: la de un encargo, desde que se entregó, o desde que nació si es un Adicional de algo ya
 * entregado. Su `createdAt` es el día de su primer abono, que puede ser meses antes.
 */
export const debeDesde = ({ createdAt, workOrder }: { createdAt: Date; workOrder?: { deliveredAt: Date | null } | null }): Date =>
  workOrder?.deliveredAt && workOrder.deliveredAt > createdAt ? workOrder.deliveredAt : createdAt

const EN_ENCARGOS = {
  cambiar: 'Esta cuenta es de un encargo: se cambia en Encargos.',
  liquidar: 'Se cobra en Encargos, con su forma de pago.',
}

/** 400 y no 409: la TPV cambia el texto de todo 409. */
export const errorDeEncargo = (para: keyof typeof EN_ENCARGOS = 'cambiar') => new BadRequestError(EN_ENCARGOS[para], 'WORK_ORDER_ACCOUNT')

/** Por qué la cuenta de un encargo no se factura. Lo que le falta a cualquier venta va aparte (`TEXTOS_NO_FACTURABLE`). */
export const NO_SE_FACTURA = {
  ENCARGO_SIN_PAGAR: 'Este encargo todavía no se paga completo.',
  ENCARGO_EN_CEROS: 'Esta cuenta del encargo quedó en $0: no hay nada que facturar.',
  FACTURADA_POR_FUERA: 'Ya la facturó tu contador.',
}
export type PorQueNoSeFactura = keyof typeof NO_SE_FACTURA

/** Un abono todavía no es venta: se factura la que ya se pagó completa, y nunca la que facturó el contador. */
export function porQueNoSeFactura(o: Pick<Order, 'workOrderId' | 'paymentStatus' | 'invoicedOutsideAt'>): PorQueNoSeFactura | null {
  if (o.workOrderId && o.paymentStatus !== 'PAID') return o.paymentStatus === 'REFUNDED' ? 'ENCARGO_EN_CEROS' : 'ENCARGO_SIN_PAGAR'
  return o.invoicedOutsideAt ? 'FACTURADA_POR_FUERA' : null
}

type SuMarca = Pick<Order, 'invoicedOutsideAt' | 'createdAt'>

/** ¿Se marcó cuando la cuenta todavía debía? La base le pone la fecha al quedar pagada. */
export const marcadaAntesDePagarse = ({ invoicedOutsideAt, createdAt }: SuMarca): boolean =>
  !!invoicedOutsideAt && invoicedOutsideAt < createdAt

/**
 * Lo que dicen de ella el archivo del contador y el Excel de ventas. Con abonos pudo facturar sólo el anticipo: se pide revisarla por lo que
 * se cobró menos lo devuelto (`quedoCents`). La marca no se quita sola, porque se facturaría dos veces.
 */
export function queDiceLaMarca(marcadaAntes: boolean, quedoCents: number): string {
  if (!marcadaAntes) return NO_SE_FACTURA.FACTURADA_POR_FUERA
  const dice = 'Ya la facturó tu contador, pero se marcó antes de pagarse completa'
  return quedoCents > 0
    ? `${dice}: revisa que su factura sea por $${(quedoCents / 100).toFixed(2)}.`
    : `${dice} y después se devolvió todo: revisa si hay que cancelar su factura.`
}

/** Con su propia clase: quien contesta lo distingue de los demás 400 de facturación, que siguen como estaban. */
export class NoSeFacturaError extends BadRequestError {
  constructor(motivo: PorQueNoSeFactura) {
    super(NO_SE_FACTURA[motivo], motivo)
  }
}

/**
 * Lo cotizado y lo que falta salen de esta cuenta: por fuera no se le cambia, cancela ni liquida nada. Registrar un cobro no llama
 * aquí: ese dinero ya entró. Lo que se salte esto lo frena la base (`utils/cuentaDeEncargoEnLaBase.ts`).
 */
export function exigirQueNoSeaDeEncargo(workOrderId: string | null | undefined, para?: keyof typeof EN_ENCARGOS): void {
  if (workOrderId) throw errorDeEncargo(para)
}
