/**
 * Lo que dice la cuenta de un encargo: el único código que le cambia los renglones y el total, la deja en $0 o la cierra sin un cobro nuevo.
 *
 * La base niega esos cambios (`cuentaDeEncargoGuard`) salvo con `avoqado.encargo` encendida, y sólo se enciende aquí, alrededor de la
 * escritura. Una cuenta ya cerrada no se reescribe nunca. Nada aquí toma candados: la cuenta y el encargo llegan tomados por `conEncargo`.
 */
import { Prisma, type Order, type WorkOrder } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { applySalePosting } from '@/services/inventory/inventoryPosting.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import { CERRADA_SIN_COBRO } from '@/services/shared/cuentaDeEncargo'
import { filaDeDescuentoDeCuenta } from '@/services/shared/discount.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import { computeOrderBalance, esVentaCerrada, FULL_PAYMENT_TOLERANCE, PAGO_PARA_SALDO_SELECT } from '@/services/shared/orderBalance'
import { sincronizarRepartos } from '@/services/shared/repartoDescuentoTx'
import { settleStandalonePaymentInTx } from '@/services/tpv/payment.tpv.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import type { RenglonDeCuenta } from './cuenta'
import type { TasaDeEncargo } from './tipos'

/** `primeraVez`: esta llamada la cerró y le tocan sus efectos. `staffId`: nadie, si la cerró el cliente al aprobar desde su liga. */
export interface CierreSinCobro {
  cuenta: Order
  staffId: string | null
  primeraVez: boolean
  postingId: string | null
}

export const filasDeRenglones = (renglones: RenglonDeCuenta[]) =>
  renglones.map((r, sequence) => ({ ...r, categoryName: 'Encargos', taxAmount: 0, sequence }))

export const pesos = (importe: Prisma.Decimal) => importe.toNumber().toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })

/** Un centavo no se puede cobrar: para quien cobra la cuenta ya está saldada, y se quedaría abierta o se cerraría sin puntos, sello ni vale. */
export function sinUnCentavoPorCobrar(falta: Prisma.Decimal, remedio: string, details?: { suggested: number }): void {
  if (falta.greaterThan(0) && falta.lessThanOrEqualTo(FULL_PAYMENT_TOLERANCE))
    throw new BadRequestError(`Con eso faltaría ${pesos(falta)}. ${remedio}`, 'WORK_ORDER_AMOUNT', details)
}

/** Desde cuándo la espera la terminal, o `null`. Al quedar pagada, la base borra la señal. */
export const esperaEnLaTerminal = (cuenta: Pick<Order, 'terminalRequestedAt'> | null): Date | null => cuenta?.terminalRequestedAt ?? null

/**
 * Mientras la terminal lo espera puede estar cobrándolo: primero se quita de ahí. La única que contesta ese 409; quién la llama está en
 * `tests/unit/architecture/encargosEnLaTerminal.test.ts`. `para`: qué se iba a hacer, o `null` si es el cliente desde su liga.
 */
export function sinEsperarEnLaTerminal(cuenta: Pick<Order, 'terminalRequestedAt'> | null, para: string | null): void {
  if (!esperaEnLaTerminal(cuenta)) return
  throw new ConflictError(
    para === null
      ? 'Te están cobrando este encargo. Intenta en unos minutos.'
      : `Este encargo está esperando en la terminal. En Encargos, toca «Quitar» para ${para}.`,
    'WORK_ORDER_AT_TERMINAL',
  )
}

/**
 * Lo que detiene un abono anotado a mano, con la cuenta tomada: el mismo texto en Encargos, en «Pago manual» y en el asistente. La terminal
 * y el punto de venta no pasan por aquí: ahí el dinero ya entró. `yaEntro`: al corregir uno de menos, lo que ya decía, porque quien corrige
 * escribe el importe completo.
 */
export function revisarAbono(
  cuenta: Pick<Order, 'terminalRequestedAt'>,
  abono: Prisma.Decimal,
  falta: Prisma.Decimal,
  yaEntro: Prisma.Decimal.Value = 0,
) {
  sinEsperarEnLaTerminal(cuenta, yaEntro ? 'corregir un abono' : 'anotar un abono')
  const todo = falta.plus(yaEntro)
  const cabe = { suggested: todo.toNumber() }
  if (abono.greaterThan(falta))
    throw new BadRequestError(`Es más de lo que falta. Anota ${pesos(todo)} o menos.`, 'WORK_ORDER_AMOUNT', cabe)
  sinUnCentavoPorCobrar(falta.minus(abono), `Anota ${pesos(todo)}.`, cabe)
}

/** Como está ahora en la base, no como la traía quien llama. */
async function leer(tx: TxConReintento, { id, venueId }: Pick<Order, 'id' | 'venueId'>) {
  const { payments, ...cuenta } = await tx.order.findFirstOrThrow({
    where: { id, venueId, workOrderId: { not: null } },
    include: { payments: { where: { status: 'COMPLETED' }, select: PAGO_PARA_SALDO_SELECT } },
  })
  return { cuenta, payments }
}

/** Si la base rechaza la escritura ya no se puede apagar, ni hace falta: se apaga sola al deshacer la transacción o su SAVEPOINT. */
async function conPermiso<T>(tx: TxConReintento, escritura: () => Promise<T>): Promise<T> {
  const poner = (valor: 'on' | 'off') => tx.$executeRaw`SELECT set_config('avoqado.encargo', ${valor}, true)`
  await poner('on')
  try {
    const hecho = await escritura()
    await poner('off')
    return hecho
  } catch (error) {
    await poner('off').catch(() => undefined)
    throw error
  }
}

/** `appliedById` es su membresía en el negocio (`StaffVenue`, la da `membresiaDeQuienLlama`), no su `Staff`. */
export interface DescuentoDeCuenta {
  nombre: string
  monto: Prisma.Decimal
  reason?: string
  appliedById?: string
}

/**
 * Cambia todo lo que dice la cuenta: sus renglones, su descuento y sus totales. No toca sus cobros, su fecha ni su estado: si `falta` es
 * $0, quien llama la cierra con `cerrarSinCobroEnTx` en la misma transacción.
 *
 * `descuento` es lo que se le perdona: una fila como las demás de una venta. El motor de descuentos no toca una cuenta con abonos.
 */
export async function reescribirCuentaEnTx(
  tx: TxConReintento,
  { id, venueId }: Order,
  { renglones, descuento }: { renglones: RenglonDeCuenta[]; descuento?: DescuentoDeCuenta },
): Promise<{ cuenta: Order; falta: Prisma.Decimal }> {
  const { cuenta: antes, payments } = await leer(tx, { id, venueId })
  if (esVentaCerrada(antes.paymentStatus))
    throw new ConflictError(`La cuenta ${antes.orderNumber} ya está cerrada: no se le cambia nada.`, 'WORK_ORDER_CHANGED')

  const importes = {
    subtotal: Prisma.Decimal.sum(0, ...renglones.map(r => r.total)),
    discountAmount: descuento?.monto ?? new Prisma.Decimal(0),
  }
  const { total, paidAmount, remainingBalance, tipAmount } = computeOrderBalance({ ...antes, ...importes }, payments)
  // Por debajo de lo recibido, el dinero del cliente se quedaría sin venta ni devolución que lo explique.
  if (paidAmount.greaterThan(total))
    throw new ConflictError(
      `Ya recibiste ${pesos(paidAmount.minus(tipAmount))} de ${antes.orderNumber}. Devuelve ${pesos(paidAmount.minus(total))} antes de bajar el precio.`,
      'WORK_ORDER_PRICE_BELOW_PAID',
    )
  sinUnCentavoPorCobrar(remainingBalance, `Cambia el importe de ${antes.orderNumber}.`)

  await tx.orderDiscount.deleteMany({ where: { orderId: id } })
  await tx.orderItem.deleteMany({ where: { orderId: id } })
  const cuenta = await conPermiso(tx, () =>
    tx.order.update({
      where: { id, venueId },
      data: {
        ...importes,
        ...{ total, paidAmount, remainingBalance, tipAmount },
        version: { increment: 1 },
        items: { create: filasDeRenglones(renglones) },
      },
    }),
  )
  if (descuento) {
    const { nombre: name, monto, reason, appliedById = null } = descuento
    const fila = filaDeDescuentoDeCuenta({ orderId: id, montoPesos: monto.toNumber(), appliedById, delCatalogo: { name } })
    await tx.orderDiscount.create({ data: { ...fila, reason } })
    await sincronizarRepartos(tx, id)
  }
  return { cuenta, falta: cuenta.remainingBalance }
}

/**
 * La deja en $0, con todo el dinero ya regresado: ni venta ni deuda. El renglón de $0 conserva la tasa: sin él, el IVA de sus abonos y
 * devoluciones se recalcularía al 16 %. Queda `REFUNDED` y no cancelada, para que un cobro que llegue tarde no la reabra. `texto` es lo que dice
 * ese renglón: el encargo se canceló, o sigue vivo y sólo esta cuenta ya no va.
 */
export async function dejarEnCeroEnTx(tx: TxConReintento, encargo: WorkOrder, cuenta: Order, texto: string): Promise<void> {
  const cero = new Prisma.Decimal(0)
  const renglon = { productName: texto, quantity: 1, unitPrice: cero, total: cero, satProductKey: null, satUnitKey: null }
  await reescribirCuentaEnTx(tx, cuenta, { renglones: [{ ...renglon, ivaTratamiento: encargo.ivaTratamiento as TasaDeEncargo }] })
  await tx.order.update({ where: { id: cuenta.id, venueId: cuenta.venueId }, data: { paymentStatus: 'REFUNDED', payLater: false } })
}

/**
 * La que ya no debe nada se vuelve venta de hoy, sin cobro, turno ni caja. Sobre una ya cerrada no hace nada. `conEfectos: false` al
 * cancelar quedándose con una parte: ni puntos ni sello, y si no tenía vendedor tampoco es de quien la canceló.
 */
export async function cerrarSinCobroEnTx(
  tx: TxConReintento,
  cuenta: Order,
  { staffId, conEfectos }: { staffId: string | null; conEfectos: boolean },
): Promise<CierreSinCobro> {
  const { cuenta: antes, payments } = await leer(tx, cuenta)
  if (esVentaCerrada(antes.paymentStatus)) return { cuenta: antes, staffId, primeraVez: false, postingId: null }
  const { remainingBalance } = computeOrderBalance(antes, payments)
  if (remainingBalance.greaterThan(0))
    throw new ConflictError(
      `A ${antes.orderNumber} todavía le faltan ${pesos(remainingBalance)}: no se puede cerrar.`,
      'WORK_ORDER_CHANGED',
    )

  const { id, venueId } = antes
  const sinDinero = { amount: new Prisma.Decimal(0), tipAmount: new Prisma.Decimal(0), shiftId: null }
  const { firstSettlement, postingId } = await settleStandalonePaymentInTx(
    tx,
    venueId,
    id,
    sinDinero,
    (conEfectos && staffId) || undefined,
    false,
    conEfectos,
    undefined,
    true,
  )
  const cerrada = await tx.order.update({ where: { id, venueId }, data: { tags: { push: CERRADA_SIN_COBRO } } })
  return { cuenta: cerrada, staffId, primeraVez: firstSettlement, postingId }
}

/**
 * Después del commit, lo mismo que hace quien cobra el último abono: vale, puntos y sello, y referido. Nunca truena: la cuenta ya está
 * cerrada, y los dos primeros los retoma su barrido. Si el proceso muere aquí, el referido no lo retoma nadie: igual que en «Pago manual».
 */
export async function trasCerrarSinCobro(venueId: string, { cuenta, staffId, primeraVez, postingId }: CierreSinCobro): Promise<void> {
  if (!primeraVez) return
  const orderId = cuenta.id
  const orderTotal = cuenta.total.minus(cuenta.tipAmount).toNumber()
  const efectos = {
    vale: async () => postingId && applySalePosting(postingId, staffId),
    lealtad: () => awardLoyaltyForPaidOrder({ venueId, orderId, orderTotal, staffId }),
    referido: () => onOrderPaid({ orderId, venueId }),
  }
  for (const [efecto, hacer] of Object.entries(efectos))
    try {
      await hacer()
    } catch (error) {
      logger.error('[encargos] La cuenta quedó cerrada sin cobro y falló un efecto de la venta', { venueId, orderId, efecto, error })
    }
}
