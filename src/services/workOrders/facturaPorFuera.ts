// «Ya la facturó tu contador»: la cuenta que se facturó fuera de Avoqado, para que aquí no se facture otra vez.
import type { Cfdi } from '@prisma/client'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { NoSeFacturaError } from '@/services/shared/cuentaDeEncargo'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { anotarPaso, type Actor } from './candado'
import { SU_FACTURA, SU_GLOBAL } from './dinero'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

/** La factura que ya trae la cuenta, dicha con lo que sí se puede hacer: una global no se cancela por una venta. */
function yaTieneFactura(suya?: Pick<Cfdi, 'status' | 'cancelStatus'>, global?: Pick<Cfdi, 'globalPeriod'>): string | null {
  if (suya) {
    if (suya.status === 'CANCEL_REQUESTED' || suya.status === 'CANCELLED' || suya.cancelStatus === 'REQUESTED')
      return 'Su factura se está cancelando: espera a que termine.'
    if (suya.status !== 'STAMPED') return 'Su factura se está haciendo: espera a que termine.'
    return 'Esta cuenta ya tiene factura de Avoqado. Cancélala primero.'
  }
  if (!global) return null
  const { meses, anio } = (global.globalPeriod ?? {}) as { meses?: string; anio?: number }
  // Del 13 al 18 son bimestres.
  if (!anio || !(Number(meses) <= 12)) return 'Está en una factura global de Avoqado.'
  const mes = new Date(Date.UTC(anio, Number(meses) - 1)).toLocaleDateString('es-MX', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  return `Está en la factura global de ${mes}.`
}

/**
 * Gana lo último que se dijo: repetirlo no escribe nada. Se marca también la que sólo lleva abonos, porque el contador factura el anticipo.
 *
 * Toma la cuenta que le piden, casi siempre ya pagada, con el candado que esperan «Facturar» y la global: o queda la marca o sale la
 * factura. Sin `conEncargo`: ése sólo toma la que está sin cerrar, y aquí no cambia nada del encargo.
 */
export async function marcarFacturadaPorFuera(
  venueId: string,
  id: string,
  orderId: string,
  { outside }: { outside: boolean },
  actor: Actor,
): Promise<FichaVista> {
  await withDeadlockRetry(
    async tx => {
      await lockExistingOrderForPayment(tx, { venueId, orderId })
      const cuenta = await tx.order.findUnique({
        where: { id: orderId, venueId, workOrderId: id },
        select: {
          orderNumber: true,
          subtotal: true,
          discountAmount: true,
          invoicedOutsideAt: true,
          cfdis: { where: SU_FACTURA, select: { status: true, cancelStatus: true }, orderBy: { createdAt: 'desc' }, take: 1 },
          enGlobales: { where: SU_GLOBAL, select: { cfdi: { select: { globalPeriod: true } } }, take: 1 },
          workOrder: { select: { id: true, venueId: true, number: true, acceptedQuote: { select: { number: true } } } },
        },
      })
      if (!cuenta?.workOrder) throw new NotFoundError('No encontramos esa cuenta en este encargo.')
      if (!!cuenta.invoicedOutsideAt === outside) return
      if (outside) {
        if (!cuenta.subtotal.greaterThan(cuenta.discountAmount)) throw new NoSeFacturaError('ENCARGO_EN_CEROS')
        const suFactura = yaTieneFactura(cuenta.cfdis[0], cuenta.enGlobales[0]?.cfdi)
        if (suFactura) throw new ConflictError(suFactura, 'WORK_ORDER_ALREADY_INVOICED')
      }
      await tx.order.update({ where: { id: orderId, venueId }, data: { invoicedOutsideAt: outside ? new Date() : null } })
      await anotarPaso(
        tx,
        cuenta.workOrder,
        outside ? 'WORK_ORDER_INVOICED_OUTSIDE' : 'WORK_ORDER_INVOICED_OUTSIDE_UNDONE',
        cuenta.workOrder.acceptedQuote?.number,
        actor,
        { folio: cuenta.orderNumber },
      )
    },
    { etiqueta: 'marcarFacturadaPorFuera', ...ORDER_LOCK_WAIT_BUDGET },
  )
  return fichaDe(venueId, id, actor)
}
