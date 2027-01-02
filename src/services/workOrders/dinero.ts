/** El dinero de un encargo: lo que dice su ficha, cuánto entró de cada abono y el renglón que deja cada movimiento. */
import { Prisma, type Payment, type WorkOrder } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { CFDI_VIVO } from '@/services/fiscal/exclusionGlobal'
import { NOMBRE_DE_LA_PRINCIPAL } from '@/services/shared/cajaDelAparato'
import { capturaDeLasMarcas, cashSaleDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { centavosYaDevueltos } from '@/services/shared/devueltoDeUnCobro'
import { isRefundPayment } from '@/services/shared/orderBalance'
import type { OrigenDelCobro } from '@/services/shared/paymentShiftClaim'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import prisma from '@/utils/prismaClient'
import { anotarPaso, type LoQuePuede } from './candado'
import { esAdicional, saldoDelEncargo, type Saldo } from './cuenta'
import { formasDeRegresar } from './formasDeRegresar'
import { deLaCorreccion, diaDe } from './reglas'
import type { AccionDeDinero, DineroVista, MovimientoVista } from './tipos'

/**
 * Un encargo no junta tantos movimientos. Y el tope no cambiaría ninguna cifra: las del encargo no salen de esta lista, y lo que corrige o
 * regresa un abono es más nuevo que él.
 */
const MOVIMIENTOS = 500

const CAJA_DEL_PAGO = {
  ...TENDER_SEMANTICS_SELECT,
  posRawData: true,
  cashRegister: { select: { name: true } },
} satisfies Prisma.PaymentSelect

/** No lo cobró una terminal ni el punto de venta. */
export const seAnotoAMano = (p: Pick<Payment, 'processorData'>) => (p.processorData as Prisma.JsonObject | null)?.manualEntry === true

/** La que escribió quien lo anotó. La `note` de una devolución no se lee: ahí sólo escribe el sistema («Corrección de un abono»). */
const notaDe = (p: Pick<Payment, 'processorData'>) => (seAnotoAMano(p) ? (p.processorData as { reason?: string }).reason : undefined)

/**
 * La principal no deja su id en el pago: se sabe por la caja abierta que quedó guardada en él, al cobrar o al devolver. Sin ninguna, el
 * efectivo no pasó por una.
 */
const cajaDe = (pago: Prisma.PaymentGetPayload<{ select: typeof CAJA_DEL_PAGO }>): string | null =>
  paymentCountsAsDrawerCash(pago)
    ? (pago.cashRegister?.name ?? (capturaDeLasMarcas(pago.posRawData).sesionId ? NOMBRE_DE_LA_PRINCIPAL : null))
    : null

/** Lo que necesita quien escribe una corrección, de más o de menos. En pesos. */
export interface Correccion extends OrigenDelCobro {
  before: number
  after: number
}

/** Una devolución que nadie debe todavía: ni volvió a deberse en su cuenta, ni ya se debe en otra. Una corrección siempre se debe. */
export const nadieLaDebe = (p: Pick<Payment, 'type' | 'amount' | 'reopenedAmount' | 'processorData'>) =>
  p.type === 'REFUND' && p.amount.isNegative() && !p.reopenedAmount?.greaterThan(0) && !deLaCorreccion(p).debidaEn

/**
 * De un abono, contando sus correcciones, en cualquiera de las cuentas del encargo: cuánto entró de verdad, cuánto de eso ya se le regresó, y
 * sus movimientos, del más viejo al más nuevo (el primero es el abono original). Con el id de una corrección contesta lo de su original.
 */
export async function cuantoEntro(
  tx: Prisma.TransactionClient,
  paymentId: string,
): Promise<{ entro: Prisma.Decimal; regresado: Prisma.Decimal; pagos: Payment[] }> {
  const { order } = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { order: { select: { workOrderId: true } } } })
  const todos = await tx.payment.findMany({
    where: { order: { workOrderId: order!.workOrderId }, status: 'COMPLETED' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MOVIMIENTOS + 1,
  })
  // Con una parte no se puede saber cuánto entró: mejor no corregir.
  if (todos.length > MOVIMIENTOS) throw new BadRequestError('Este encargo tiene demasiados movimientos para corregir uno.')
  const originalDe = (id: string): string => {
    const de = deLaCorreccion(todos.find(p => p.id === id)!)
    const otro = de.corrige ?? (de.correccion && de.originalPaymentId)
    return otro ? originalDe(otro) : id
  }
  const original = originalDe(paymentId)
  const esCobro = (p: Payment) => p.id === original || deLaCorreccion(p).corrige === original
  const cobros = new Set(todos.filter(esCobro).map(p => p.id))
  const pagos = todos.filter(p => cobros.has(p.id) || cobros.has(deLaCorreccion(p).originalPaymentId ?? ''))
  const suma = (cuales: (p: Payment) => boolean) => Prisma.Decimal.sum(0, ...pagos.filter(cuales).map(p => p.amount))
  return {
    entro: suma(p => cobros.has(p.id) || !!deLaCorreccion(p).correccion),
    regresado: suma(p => !cobros.has(p.id) && !deLaCorreccion(p).correccion).abs(),
    pagos,
  }
}

/** La apertura de caja a la que entró un cobro y el turno que lo cobró. Sólo el efectivo entra a una caja. */
export async function origenDelCobro(tx: Prisma.TransactionClient, pago: Payment): Promise<OrigenDelCobro> {
  const { shiftId } = pago
  if (!paymentCountsAsDrawerCash(pago)) return { sesionId: null, shiftId }
  // ve-posteriores: búsqueda por llave
  const evento = await tx.cashDrawerEvent.findFirst({
    where: { venueId: pago.venueId, localId: cashSaleDrawerLocalId(pago.id) },
    select: { sessionId: true },
  })
  // Sin su movimiento todavía (lo repone el barrido), la que quedó guardada en el cobro.
  return { sesionId: evento?.sessionId ?? capturaDeLasMarcas(pago.posRawData).sesionId ?? null, shiftId }
}

/**
 * El abono original de cada movimiento: el de una devolución, o el de una corrección aunque corrija a otra. Él mismo, si no viene de ninguno.
 */
export function abonosOriginales<P extends Pick<Payment, 'id' | 'processorData'>>(pagos: P[]): Map<string, P> {
  const porId = new Map(pagos.map(p => [p.id, p]))
  const originalDe = (p: P): P => {
    const { corrige, originalPaymentId } = deLaCorreccion(p)
    const otro = porId.get(corrige ?? originalPaymentId ?? '')
    return otro ? originalDe(otro) : p
  }
  return new Map(pagos.map(p => [p.id, originalDe(p)]))
}

const MOVIMIENTO = {
  ...CAJA_DEL_PAGO,
  id: true,
  type: true,
  createdAt: true,
  amount: true,
  tipAmount: true,
  reopenedAmount: true,
  reopenedTipAmount: true,
  processorData: true,
  orderId: true,
  processedBy: { select: { firstName: true, lastName: true } },
  // Lo demás que pide la regla de por dónde se regresa.
  source: true,
  externalSource: true,
  tenderSatFormaPago: true,
  cashMachineRef: true,
  tenderType: { select: { systemKind: true } },
} satisfies Prisma.PaymentSelect
type Movimiento = Prisma.PaymentGetPayload<{ select: typeof MOVIMIENTO }>

/** Lo que dice la base del dinero de un encargo aprobado, todo del mismo momento si `db` es una lectura repetible. */
export const leerDinero = async (db: Prisma.TransactionClient, encargo: WorkOrder) => ({
  ...(await saldoDelEncargo(db, encargo)),
  pagos: await db.payment.findMany({
    where: { venueId: encargo.venueId, order: { workOrderId: encargo.id }, status: 'COMPLETED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MOVIMIENTOS,
    select: MOVIMIENTO,
  }),
})
export type DineroLeido = Awaited<ReturnType<typeof leerDinero>>

/** `mueve`: si quien lo lee puede regresar dinero y la terminal no lo está esperando. */
function movimientosDe(
  pagos: Movimiento[],
  { vivo, mueve, quien }: { vivo: boolean; mueve: boolean; quien: LoQuePuede },
): MovimientoVista[] {
  const originales = abonosOriginales(pagos)
  // Un abono con sus correcciones, de más y de menos: lo mismo que contesta `cuantoEntro`.
  const entro = new Map<string, Prisma.Decimal>()
  for (const p of pagos) {
    const { id } = originales.get(p.id)!
    if (!isRefundPayment(p) || deLaCorreccion(p).correccion) entro.set(id, p.amount.plus(entro.get(id) ?? 0))
  }
  return pagos.map(p => {
    const { corrige, correccion, debidaEn } = deLaCorreccion(p)
    const esRegreso = isRefundPayment(p)
    const original = originales.get(p.id)!
    const esOriginal = original === p
    const note = notaDe(p)
    // Lo que de ese cobro, y no de sus correcciones, deja regresar «Regresar»: venta y propina.
    const yaSalio = centavosYaDevueltos({ processorData: p.processorData })
    const queda = esRegreso ? 0 : Math.max(0, p.amount.plus(p.tipAmount).times(100).toNumber() - yaSalio)
    return {
      id: p.id,
      kind: esRegreso ? 'REFUND' : 'PAYMENT',
      at: p.createdAt.toISOString(),
      amount: p.amount.abs().toNumber(),
      tip: p.tipAmount.abs().toNumber(),
      method: p.method,
      by: nombreDeLaClienta(p.processedBy),
      register: cajaDe(p),
      manual: seAnotoAMano(p),
      ...(note && { note }),
      correction: !!(corrige || correccion),
      of: esOriginal ? null : original.id,
      enteredAmount: (entro.get(p.id) ?? p.amount).abs().toNumber(),
      reopened: !!(p.reopenedAmount?.greaterThan(0) || debidaEn),
      refundable: queda / 100,
      refundWays: mueve && queda > 0 ? formasDeRegresar({ ...p, tenderSystemKind: p.tenderType?.systemKind }, !!quien.sacarEfectivo) : [],
      correctable: mueve && vivo && esOriginal && !esRegreso && seAnotoAMano(p),
      stillOwedAvailable: mueve && vivo && nadieLaDebe(p),
      orderId: p.orderId!,
    }
  })
}

/** La factura viva de Avoqado de una cuenta, también a medio timbrar: la suya, o la global que la trae. */
export const SU_FACTURA = { isGlobal: false, type: 'INGRESO', ...CFDI_VIVO } satisfies Prisma.CfdiWhereInput
export const SU_GLOBAL = { cfdi: CFDI_VIVO } satisfies Prisma.CfdiGlobalOrdenWhereInput

/** Las cuentas que se pueden marcar como facturadas por fuera, si el negocio tiene la función de facturación. */
export async function lasQueSePuedenMarcar(venueId: string, { cuentas }: Pick<Saldo, 'cuentas'>): Promise<Set<string>> {
  const conImporte = cuentas.filter(c => c.total.greaterThan(0)).map(c => c.id)
  if (!conImporte.length || !(await venueHasFeatureAccess(venueId, 'CFDI'))) return new Set()
  const sinFactura = await prisma.order.findMany({
    where: { id: { in: conImporte }, venueId, cfdis: { none: SU_FACTURA }, enGlobales: { none: SU_GLOBAL } },
    select: { id: true },
    take: conImporte.length,
  })
  return new Set(sinFactura.map(({ id }) => id))
}

/** El dinero de la ficha, para quien la lee. `zona`: la de la sucursal; `marcables`: `lasQueSePuedenMarcar`, o nada si no factura. */
export function dineroDe(
  encargo: WorkOrder,
  { pagos, cuentas, ...saldo }: DineroLeido,
  {
    zona,
    terminal,
    quien,
    marcables,
  }: { zona: string; terminal: DineroVista['terminal']; quien: LoQuePuede; marcables: Set<string> | null },
): DineroVista {
  const mueve = !!quien.devolver && !saldo.esperando
  return {
    agreed: saldo.acordado.toNumber(),
    receivedBefore: encargo.receivedBefore?.toNumber() ?? 0,
    received: saldo.recibido.toNumber(),
    forgiven: saldo.perdonado.toNumber(),
    returned: saldo.regresado.toNumber(),
    remaining: saldo.falta.toNumber(),
    depositMissing: saldo.anticipoQueFalta.toNumber(),
    deliveredAt: encargo.deliveredAt?.toISOString() ?? null,
    dueOn: saldo.vence,
    terminal,
    atTerminal: saldo.esperando && { since: saldo.esperando.toISOString() },
    accounts: cuentas.map(c => {
      // La que se canceló sin quedarse con nada queda en $0 y reembolsada.
      const state = !c.cerrada ? 'OPEN' : c.paymentStatus !== 'PAID' && c.total.isZero() ? 'VOID' : 'PAID'
      return {
        orderId: c.id,
        folio: c.orderNumber,
        additional: esAdicional(encargo, c),
        state,
        total: c.total.toNumber(),
        remaining: c.falta.toNumber(),
        // Al quedar pagada, la base le pone a la cuenta la fecha de ese momento.
        saleOn: state === 'PAID' ? diaDe(c.createdAt, zona) : null,
        invoicedOutsideAt: c.invoicedOutsideAt?.toISOString() ?? null,
        canMarkInvoiced: !!marcables?.has(c.id),
      }
    }),
    movements: movimientosDe(pagos, { vivo: encargo.status !== 'CANCELLED', mueve, quien }),
  }
}

/**
 * Lo que se le puede hacer ahora: las mismas condiciones con que cada acción contesta que no. `dinero` es `null` sin nada aprobado. Mientras
 * espera en la terminal, sólo quitarlo de ahí.
 */
export function accionesDe(
  { status, receivedBefore }: Pick<WorkOrder, 'status' | 'receivedBefore'>,
  dinero: DineroLeido | null,
  { conCambio, conTerminal, quien }: { conCambio: boolean; conTerminal: boolean; quien: LoQuePuede },
): AccionDeDinero[] {
  const { cobrar, verLiga: administra, fiar, devolver } = quien
  if (dinero?.esperando) return cobrar ? ['TERMINAL_REMOVE'] : []
  const debe = !!dinero?.falta.greaterThan(0)
  const aprobado = status === 'ACCEPTED'
  const entregado = status === 'DELIVERED'
  const huboCobro = !!dinero?.huboCobro
  const sinCobros = (aprobado || status === 'QUOTED') && !huboCobro
  // Aprobado, lo recibido antes sale de lo que falta: con todo perdonado, sólo se puede bajar el que ya había.
  const cabeOtroDeAntes = !dinero || debe || !!receivedBefore?.greaterThan(0)
  const puede: [AccionDeDinero, boolean | undefined][] = [
    ['COLLECT', cobrar && debe],
    ['TERMINAL', cobrar && debe && aprobado && conTerminal],
    ['DELIVER', administra && aprobado && !debe && !conCambio],
    ['DELIVER_OWING', administra && fiar && aprobado && debe && !conCambio],
    ['UNDO_DELIVERY', administra && entregado],
    ['FORGIVE', fiar && debe],
    ['CANCEL', administra && sinCobros],
    ['CANCEL_WITH_MONEY', administra && devolver && aprobado && huboCobro],
    ['RECEIVED_BEFORE', devolver && sinCobros && cabeOtroDeAntes],
  ]
  return puede.flatMap(([accion, si]) => (si ? [accion] : []))
}

/** En la misma transacción que el cobro o la devolución: un movimiento, un renglón del historial. Una corrección sólo dice de cuánto a cuánto. */
export async function anotarMovimientoEnTx(
  tx: Prisma.TransactionClient,
  paymentId: string,
  staffId: string | null,
  accion: 'WORK_ORDER_PAYMENT_ADDED' | 'WORK_ORDER_REFUNDED' | 'WORK_ORDER_PAYMENT_CORRECTED',
  ademas: Prisma.InputJsonObject = {},
): Promise<void> {
  const pago = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      ...CAJA_DEL_PAGO,
      amount: true,
      order: { select: { workOrder: { select: { id: true, venueId: true, number: true, acceptedQuote: { select: { number: true } } } } } },
    },
  })
  const encargo = pago.order!.workOrder!
  const register = cajaDe(pago)
  const suyos = { amount: pago.amount.toNumber(), method: pago.method, ...(register && { register }) }
  const datos = accion === 'WORK_ORDER_PAYMENT_CORRECTED' ? ademas : { ...suyos, ...ademas }
  await anotarPaso(tx, encargo, accion, encargo.acceptedQuote?.number, { staffId }, datos)
}
