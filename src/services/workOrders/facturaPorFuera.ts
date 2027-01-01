// «Ya la facturó tu contador»: la cuenta que se facturó fuera de Avoqado, para que aquí no se facture otra vez.
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { NoSeFacturaError } from '@/services/shared/cuentaDeEncargo'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { anotarPaso, type Actor } from './candado'
import { lasFacturadas } from './dinero'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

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
          workOrder: { select: { id: true, venueId: true, number: true, acceptedQuote: { select: { number: true } } } },
        },
      })
      if (!cuenta?.workOrder) throw new NotFoundError('No encontramos esa cuenta en este encargo.')
      if (!!cuenta.invoicedOutsideAt === outside) return
      if (outside) {
        if (!cuenta.subtotal.greaterThan(cuenta.discountAmount)) throw new NoSeFacturaError('ENCARGO_EN_CEROS')
        if ((await lasFacturadas(tx, venueId, [orderId])).size)
          throw new ConflictError('Esta cuenta ya tiene factura de Avoqado. Cancélala primero.', 'WORK_ORDER_ALREADY_INVOICED')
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
