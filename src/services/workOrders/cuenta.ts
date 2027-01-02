/**
 * La cuenta de un encargo: una venta normal (`Order`) que se cobra en abonos. A lo más una sin cerrar; las ya cerradas no se tocan. Lo que
 * falte por cobrar después de cerrar la principal va en otra, el Adicional (`E-0142-2`).
 *
 * Nace de un solo alta, con sus totales, renglones y cliente: después sólo `contenido.ts` le cambia el contenido.
 */
import { Prisma, type Order, type WorkOrder } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { clavesSatCompletas } from '@/services/fiscal/satCatalog'
import {
  computeOrderBalance,
  esVentaCerrada,
  FOLIO_PAID_STATUSES,
  FULL_PAYMENT_TOLERANCE,
  isRefundPayment,
  PAGO_PARA_SALDO_SELECT,
} from '@/services/shared/orderBalance'
import type { UnicoParcial } from '@/services/shared/turnoDeCaja'
import type { TxConReintento } from '@/utils/serializableRetry'
import { esperaEnLaTerminal, filasDeRenglones, reescribirCuentaEnTx, sinUnCentavoPorCobrar } from './contenido'
import { deLaCorreccion, diaDeLaFecha, folioDeEncargo } from './reglas'
import type { TasaDeEncargo } from './tipos'

/** El índice de «una sola cuenta sin cerrar por encargo». `cuentaSinCerrar` filtra con su misma condición. */
export const CUENTA_SIN_CERRAR: UnicoParcial = { indice: 'Order_workOrder_sin_cerrar_key', columnas: ['workOrderId'] }

export const SIN_CERRAR = { paymentStatus: { notIn: FOLIO_PAID_STATUSES }, status: { not: 'CANCELLED' } } satisfies Prisma.OrderWhereInput

export const cuentaSinCerrar = (db: Prisma.TransactionClient, venueId: string, workOrderId: string): Promise<Order | null> =>
  db.order.findFirst({ where: { venueId, workOrderId, ...SIN_CERRAR } })

/** Lo que se cobra de una cotización, con sus piezas y renglones en su orden. */
const COTIZACION_CON_RENGLONES = {
  total: true,
  items: { orderBy: { position: 'asc' }, select: { title: true, lines: { orderBy: { position: 'asc' } } } },
} satisfies Prisma.WorkOrderQuoteSelect
export type CotizacionConRenglones = Prisma.WorkOrderQuoteGetPayload<{ select: typeof COTIZACION_CON_RENGLONES }>

export type RenglonDeCuenta = {
  productName: string
  quantity: number
  unitPrice: Prisma.Decimal
  total: Prisma.Decimal
  ivaTratamiento: TasaDeEncargo
  satProductKey: string | null
  satUnitKey: string | null
}

const SIN_CLAVES = { satProductKey: null, satUnitKey: null }

/** Para un renglón que resume varios: las claves del SAT que comparten todos, o ninguna. */
function clavesDeTodos({ items }: Pick<CotizacionConRenglones, 'items'>) {
  const [primera, ...demas] = items.flatMap(p => p.lines).map(clavesSatCompletas)
  const igual = demas.every(c => c?.satProductKey === primera?.satProductKey && c?.satUnitKey === primera?.satUnitKey)
  return (igual && primera) || SIN_CLAVES
}

/**
 * Los renglones de la cuenta principal. Con algo recibido antes de usar Avoqado, uno solo por lo que falta, con el nombre de la primera
 * pieza, como en la lista; y ninguno si aquello ya lo cubre todo: no hay nada que cobrar ni cuenta que abrir.
 */
export function renglonesDeLoAprobado(encargo: WorkOrder, cotizacion: CotizacionConRenglones): RenglonDeCuenta[] {
  const ivaTratamiento = encargo.ivaTratamiento as TasaDeEncargo
  const folio = folioDeEncargo(encargo.number)
  const falta = cotizacion.total.minus(encargo.receivedBefore ?? 0)
  sinUnCentavoPorCobrar(falta, `Cambia el importe de ${folio}.`)
  if (encargo.receivedBefore?.greaterThan(0)) {
    if (!falta.greaterThan(0)) return []
    const productName = `Saldo de ${folio} · ${cotizacion.items[0].title}`
    return [{ productName, quantity: 1, unitPrice: falta, total: falta, ivaTratamiento, ...clavesDeTodos(cotizacion) }]
  }
  return cotizacion.items.flatMap(pieza =>
    pieza.lines.map(l => {
      const entera = l.quantity.isInteger()
      return {
        productName: `${pieza.title} · ${l.concept}${entera ? '' : ` × ${l.quantity}`}`,
        // La columna es entera: 1.5 horas va como una, por su importe, y el texto dice cuántas fueron.
        quantity: entera ? l.quantity.toNumber() : 1,
        unitPrice: entera ? l.unitPrice : l.amount,
        total: l.amount,
        ivaTratamiento,
        ...(clavesSatCompletas(l) ?? SIN_CLAVES),
      }
    }),
  )
}

/** Los que ya dice una cuenta, para reescribirla sin cambiarlos. */
export async function renglonesDe(tx: TxConReintento, { id, venueId }: Order): Promise<RenglonDeCuenta[]> {
  const { items } = await tx.order.findUniqueOrThrow({
    where: { id, venueId },
    select: {
      items: {
        orderBy: { sequence: 'asc' },
        select: {
          productName: true,
          quantity: true,
          unitPrice: true,
          total: true,
          ivaTratamiento: true,
          satProductKey: true,
          satUnitKey: true,
        },
      },
    },
  })
  return items as RenglonDeCuenta[]
}

const crearCuenta = (
  tx: TxConReintento,
  { id: workOrderId, venueId, customerId, customerName, customerPhone, sellerStaffId, createdByStaffId }: WorkOrder,
  { orderNumber, renglones, creadaPor }: { orderNumber: string; renglones: RenglonDeCuenta[]; creadaPor: string | null },
): Promise<Order> => {
  const total = Prisma.Decimal.sum(0, ...renglones.map(r => r.total))
  return tx.order.create({
    data: {
      venueId,
      workOrderId,
      orderNumber,
      source: 'DASHBOARD_MANUAL',
      type: 'MANUAL_ENTRY',
      status: 'CONFIRMED',
      payLater: false, // vacío saldría como deuda en «Cuentas por cobrar»
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: total,
      taxAmount: 0,
      total,
      remainingBalance: total,
      customerId,
      customerName,
      customerPhone,
      // Quien creó la venta es quien levantó el encargo: la cuenta la suele abrir quien cobra el primer abono.
      createdById: createdByStaffId ?? creadaPor,
      servedById: sellerStaffId,
      orderCustomers: { create: { customerId, isPrimary: true } },
      items: { create: filasDeRenglones(renglones) },
    },
  })
}

export function loAprobado(tx: TxConReintento, { venueId, acceptedQuoteId }: WorkOrder): Promise<CotizacionConRenglones> {
  if (!acceptedQuoteId) throw new BadRequestError('Este encargo todavía no está aprobado: no hay nada que cobrar.')
  return tx.workOrderQuote.findUniqueOrThrow({
    where: { id: acceptedQuoteId, workOrder: { venueId } },
    select: COTIZACION_CON_RENGLONES,
  })
}

/**
 * Con el encargo tomado por `conEncargo({ conCuenta: true })`, que es quien entrega `cuenta`. Repetirla usa la misma: si el cobro falló
 * después de abrirla, el siguiente intento la encuentra. La bitácora la escribe quien cobra.
 */
export async function abrirCuentaEnTx(
  tx: TxConReintento,
  encargo: WorkOrder,
  cuenta: Order | null,
  creadaPor: string | null = null,
): Promise<Order> {
  if (cuenta) return cuenta
  const { id: workOrderId, venueId } = encargo
  const cotizacion = await loAprobado(tx, encargo)
  if (cotizacion.total.isZero()) throw new BadRequestError('Este encargo es de $0: no hay nada que cobrar.')
  const renglones = renglonesDeLoAprobado(encargo, cotizacion)
  // Con todas cerradas ya no falta nada (`saldoDelEncargo`): otra por lo aprobado lo cobraría dos veces. Ninguna llega a `CANCELLED`: lo
  // impiden el freno de cancelar (`orderCancelGuard`) y el disparador de la base.
  if (!renglones.length || (await tx.order.findFirst({ where: { venueId, workOrderId }, select: { id: true } })))
    throw new BadRequestError('Este encargo ya no debe nada: no hay nada que cobrar.')
  return crearCuenta(tx, encargo, { orderNumber: folioDeEncargo(encargo.number), renglones, creadaPor })
}

export const esAdicional = (encargo: Pick<WorkOrder, 'number'>, cuenta: Pick<Order, 'orderNumber'>): boolean =>
  cuenta.orderNumber !== folioDeEncargo(encargo.number)

/**
 * Lo que se debe además de una cuenta ya cerrada, que no se reescribe: otra con su propio folio. Con una sin cerrar (`abierta`, la que
 * entrega `conEncargo`), se le suma a ésa: nunca trae descuento que conservar, porque perdonar la cierra.
 */
export async function abrirAdicionalEnTx(
  tx: TxConReintento,
  encargo: WorkOrder,
  abierta: Order | null,
  { monto, motivo, creadaPor }: { monto: Prisma.Decimal; motivo: string; creadaPor: string | null },
): Promise<Order> {
  // Una cuenta de un centavo nace «pagada» para quien cobra: se quedaría abierta para siempre.
  if (!monto.greaterThan(FULL_PAYMENT_TOLERANCE)) throw new BadRequestError('Escribe un importe mayor a $0.01.', 'WORK_ORDER_AMOUNT')
  const { id: workOrderId, venueId } = encargo
  const folio = folioDeEncargo(encargo.number)
  const ivaTratamiento = encargo.ivaTratamiento as TasaDeEncargo
  const nuevo: RenglonDeCuenta = {
    productName: `Adicional de ${folio}: ${motivo}`,
    quantity: 1,
    unitPrice: monto,
    total: monto,
    ivaTratamiento,
    ...clavesDeTodos(await loAprobado(tx, encargo)),
  }
  if (abierta) {
    // Sin un solo cobro, el encargo pudo cambiar de tasa: una cuenta lleva una sola.
    const suyos = (await renglonesDe(tx, abierta)).map(r => ({ ...r, ivaTratamiento }))
    return (await reescribirCuentaEnTx(tx, abierta, { renglones: [...suyos, nuevo] })).cuenta
  }
  // Las cuentas de un encargo no se borran: la primera es la principal, y cuántas hay dice cuál sigue. Antes de la principal no cabe un
  // Adicional: ella ya no se podría abrir. Llegar aquí así es un error de quien llama.
  const hay = await tx.order.count({ where: { venueId, workOrderId } })
  if (!hay) throw new Error(`${folio} todavía no tiene cuenta: no lleva Adicional.`)
  return crearCuenta(tx, encargo, { orderNumber: `${folio}-${hay + 1}`, renglones: [nuevo], creadaPor })
}

/**
 * Lo que hay que leer de un encargo para decir su dinero (`saldoDe`). Con ella, 100 encargos cuestan las mismas consultas que uno. Las
 * cuentas y sus cobros van sin tope: ninguna cifra sale de una lista recortada.
 */
export const PARA_SU_SALDO = {
  status: true,
  receivedBefore: true,
  creditDueOn: true,
  acceptedQuote: { select: { total: true, depositAmount: true } },
  orders: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      orderNumber: true,
      createdAt: true,
      terminalRequestedAt: true,
      invoicedOutsideAt: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      contratoDePrecio: true,
      taxAmount: true,
      status: true,
      paymentStatus: true,
      payments: {
        where: { status: 'COMPLETED' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { ...PAGO_PARA_SALDO_SELECT, id: true, createdAt: true, method: true, processorData: true },
      },
    },
  },
} satisfies Prisma.WorkOrderSelect
export type ParaSuSaldo = Prisma.WorkOrderGetPayload<{ select: typeof PARA_SU_SALDO }>

/**
 * Lo acordado, lo recibido por ello y lo que falta, también cuenta por cuenta. Lo recibido es lo que se quedó el negocio: sin propina y sin
 * lo que devolvió. Falta: sin cuenta, lo aprobado menos lo que ya se había recibido antes de usar Avoqado; con una sin cerrar, su saldo; con
 * todas cerradas, o cancelado, nada.
 */
export function saldoDe({ status, receivedBefore, creditDueOn, acceptedQuote, orders }: ParaSuSaldo) {
  const nada = new Prisma.Decimal(0)
  const suma = (importes: Prisma.Decimal[]) => Prisma.Decimal.sum(0, ...importes)
  const cancelado = status === 'CANCELLED'
  const cuentas = orders.map(({ payments, ...cuenta }) => {
    const { total, tipAmount, paidAmount, remainingBalance } = computeOrderBalance(cuenta, payments)
    const cerrada = esVentaCerrada(cuenta.paymentStatus) || cuenta.status === 'CANCELLED'
    // Lo devuelto que volvió a deberse ya viene restado de lo pagado.
    const devuelto = payments.filter(isRefundPayment).map(p => p.amount.abs().minus(p.reopenedAmount ?? 0))
    return {
      id: cuenta.id,
      orderNumber: cuenta.orderNumber,
      createdAt: cuenta.createdAt,
      paymentStatus: cuenta.paymentStatus,
      invoicedOutsideAt: cuenta.invoicedOutsideAt,
      cerrada,
      total: total.minus(tipAmount),
      recibido: paidAmount.minus(tipAmount).minus(suma(devuelto)),
      falta: cerrada ? nada : remainingBalance,
    }
  })
  const acordado = acceptedQuote?.total ?? nada
  const recibido = suma(cuentas.map(c => c.recibido))
  const porCobrar = cuentas.length ? suma(cuentas.map(c => c.falta)) : Prisma.Decimal.max(0, acordado.minus(receivedBefore ?? 0))
  const falta = cancelado ? nada : porCobrar
  const delAnticipo = (acceptedQuote?.depositAmount ?? nada).minus(recibido).minus(receivedBefore ?? 0)
  // Una corrección no es dinero que salió. Vivo, tampoco cuenta lo que volvió a deberse; cancelado, ya nadie debe nada.
  const salio = orders.flatMap(o => o.payments).filter(p => isRefundPayment(p) && !deLaCorreccion(p).correccion)
  const sinDeberse = cancelado ? salio : salio.filter(p => !deLaCorreccion(p).debidaEn)
  return {
    acordado,
    recibido,
    /** A la cuenta de un encargo sólo le pone descuento «Perdonar». */
    perdonado: suma(orders.map(o => o.discountAmount)),
    regresado: suma(sinDeberse.map(p => p.amount.abs().minus(cancelado ? 0 : (p.reopenedAmount ?? 0)))),
    falta,
    /** Sólo aprobado: después de entregar ya no se cobra un anticipo, sino el saldo. */
    anticipoQueFalta: status === 'ACCEPTED' ? Prisma.Decimal.max(0, Prisma.Decimal.min(falta, delAnticipo)) : nada,
    /** Qué día paga lo que debe. Queda guardado aunque después lo pague o se lo perdonen; deshacer la entrega sí lo borra. */
    vence: creditDueOn && falta.greaterThan(0) ? diaDeLaFecha(creditDueOn) : null,
    /** Entró dinero a alguna, aunque ya se haya regresado. */
    huboCobro: orders.some(o => o.payments.length > 0),
    /** Desde cuándo lo espera la terminal. */
    esperando: orders.map(esperaEnLaTerminal).find(Boolean) ?? null,
    cuentas,
  }
}
export type Saldo = ReturnType<typeof saldoDe>

export const saldoDelEncargo = async (db: Prisma.TransactionClient, { id, venueId }: Pick<WorkOrder, 'id' | 'venueId'>): Promise<Saldo> =>
  saldoDe(await db.workOrder.findUniqueOrThrow({ where: { id, venueId }, select: PARA_SU_SALDO }))

/** El de cada uno de éstos que ya se aprobó: antes no hay nada que cobrar. */
export async function saldosDe(db: Prisma.TransactionClient, venueId: string, ids: string[]): Promise<Map<string, Saldo>> {
  const encargos = await db.workOrder.findMany({
    where: { venueId, id: { in: ids }, acceptedQuoteId: { not: null } },
    take: ids.length,
    select: { id: true, ...PARA_SU_SALDO },
  })
  return new Map(encargos.map(({ id, ...encargo }) => [id, saldoDe(encargo)]))
}
