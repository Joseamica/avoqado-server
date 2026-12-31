/**
 * La cuenta de un encargo: una venta normal (`Order`) que se cobra en abonos. A lo más una sin cerrar; las ya cerradas no se tocan.
 *
 * Nace de un solo alta, con sus totales, renglones y cliente: después la base no deja cambiarle el contenido.
 */
import { Prisma, type Order, type WorkOrder } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { clavesSatCompletas } from '@/services/fiscal/satCatalog'
import { computeOrderBalance, esVentaCerrada, FOLIO_PAID_STATUSES, PAGO_PARA_SALDO_SELECT } from '@/services/shared/orderBalance'
import type { UnicoParcial } from '@/services/shared/turnoDeCaja'
import type { TxConReintento } from '@/utils/serializableRetry'
import { folioDeEncargo } from './reglas'

/** El índice de «una sola cuenta sin cerrar por encargo». `cuentaSinCerrar` filtra con su misma condición. */
export const CUENTA_SIN_CERRAR: UnicoParcial = { indice: 'Order_workOrder_sin_cerrar_key', columnas: ['workOrderId'] }

export const cuentaSinCerrar = (db: Prisma.TransactionClient, venueId: string, workOrderId: string): Promise<Order | null> =>
  db.order.findFirst({
    where: { venueId, workOrderId, paymentStatus: { notIn: FOLIO_PAID_STATUSES }, status: { not: 'CANCELLED' } },
  })

/**
 * Con el encargo tomado por `conEncargo({ conCuenta: true })`, que es quien entrega `cuenta`. Repetirla usa la misma: si el cobro falló
 * después de abrirla, el siguiente intento la encuentra. La bitácora la escribe quien cobra.
 */
export async function abrirCuentaEnTx(tx: TxConReintento, encargo: WorkOrder, cuenta: Order | null): Promise<Order> {
  if (cuenta) return cuenta
  const { id: workOrderId, venueId, customerId, acceptedQuoteId, ivaTratamiento } = encargo
  if (!acceptedQuoteId) throw new BadRequestError('Este encargo todavía no está aprobado: no hay nada que cobrar.')
  const { total, items } = await tx.workOrderQuote.findUniqueOrThrow({
    where: { id: acceptedQuoteId, workOrder: { venueId } },
    select: { total: true, items: { orderBy: { position: 'asc' }, select: { title: true, lines: { orderBy: { position: 'asc' } } } } },
  })
  if (total.isZero()) throw new BadRequestError('Este encargo es de $0: no hay nada que cobrar.')
  // Con todas cerradas ya no falta nada (`saldoDelEncargo`): otra por lo aprobado lo cobraría dos veces. Ninguna llega a `CANCELLED`: lo
  // impiden el freno de cancelar (`orderCancelGuard`) y el disparador de la base.
  if (await tx.order.findFirst({ where: { venueId, workOrderId }, select: { id: true } }))
    throw new BadRequestError('Este encargo ya no debe nada: no hay nada que cobrar.')

  // El cotizador no pide claves del SAT: el renglón que no las trae nace con las de Ajustes.
  const ajustes = await tx.workOrderSettings.findUnique({ where: { venueId }, select: { satProductKey: true, satUnitKey: true } })
  const renglones = items.flatMap(pieza =>
    pieza.lines.map(l => {
      const entera = l.quantity.isInteger()
      return {
        productName: `${pieza.title} · ${l.concept}${entera ? '' : ` × ${l.quantity}`}`,
        categoryName: 'Encargos',
        // La columna es entera: 1.5 horas va como una, por su importe, y el texto dice cuántas fueron.
        quantity: entera ? l.quantity.toNumber() : 1,
        unitPrice: entera ? l.unitPrice : l.amount,
        taxAmount: 0,
        total: l.amount,
        ivaTratamiento,
        ...(clavesSatCompletas(l) ?? clavesSatCompletas(ajustes)),
      }
    }),
  )
  return tx.order.create({
    data: {
      venueId,
      workOrderId,
      orderNumber: folioDeEncargo(encargo.number),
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
      customerName: encargo.customerName,
      customerPhone: encargo.customerPhone,
      servedById: encargo.sellerStaffId,
      orderCustomers: { create: { customerId, isPrimary: true } },
      items: { create: renglones.map((r, sequence) => ({ ...r, sequence })) },
    },
  })
}

/**
 * Lo acordado, lo recibido por ello (sin propina) y lo que falta: sin cuenta, todo lo aprobado; con una sin cerrar, su saldo; con todas
 * cerradas, nada.
 */
export async function saldoDelEncargo(db: Prisma.TransactionClient, { id, venueId }: Pick<WorkOrder, 'id' | 'venueId'>) {
  const { acceptedQuote, orders } = await db.workOrder.findUniqueOrThrow({
    where: { id, venueId },
    select: {
      acceptedQuote: { select: { total: true } },
      orders: {
        select: {
          subtotal: true,
          discountAmount: true,
          serviceChargeAmount: true,
          contratoDePrecio: true,
          taxAmount: true,
          status: true,
          paymentStatus: true,
          payments: { where: { status: 'COMPLETED' }, select: PAGO_PARA_SALDO_SELECT },
        },
      },
    },
  })
  const acordado = acceptedQuote?.total ?? new Prisma.Decimal(0)
  let recibido = new Prisma.Decimal(0)
  let falta = orders.length ? new Prisma.Decimal(0) : acordado
  for (const { payments, ...cuenta } of orders) {
    const saldo = computeOrderBalance(cuenta, payments)
    recibido = recibido.plus(saldo.paidAmount).minus(saldo.tipAmount)
    if (!esVentaCerrada(cuenta.paymentStatus) && cuenta.status !== 'CANCELLED') falta = saldo.remainingBalance
  }
  return { acordado, recibido, falta }
}
