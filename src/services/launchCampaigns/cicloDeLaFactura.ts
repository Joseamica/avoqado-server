import type Stripe from 'stripe'

/** Un renglón en las DOS formas: basil (`parent.subscription_item_details`) y la vieja del endpoint de planes (2020-03-02). */
type Renglon = Stripe.InvoiceLineItem & { subscription_item?: string | null; proration?: boolean }

/**
 * Ola r7 (ronda 1, B): el ciclo de una factura de suscripción, UN solo lector para la entrega (`reconcileInvoice`), el conciliador
 * (`avisarSiStripeLaRechazo`) y el webhook `invoice.payment_failed`: renglones de la suscripción (1 a 8, sin prorrateos, cantidad 1,
 * importe positivo), todos con el mismo periodo, y la lista completa. `null` = sin evidencia del ciclo: la entrega no entrega y el aviso
 * no sale (la falta de evidencia nunca autoriza otro cargo).
 *
 * Lee las dos formas, como `invoiceSubscriptionId` del webhook: el SDK lee con basil, pero un aviso de Stripe llega con la versión de su
 * endpoint, y el de planes sigue la de la cuenta (2020-03-02, con `subscription_item` y `proration` en el propio renglón).
 */
export function cicloDeLaFactura(factura: Pick<Stripe.Invoice, 'lines'>): { renglones: Renglon[]; inicio: number; fin: number } | null {
  const lista = factura.lines
  if (!lista || lista.has_more) return null
  const deLaSuscripcion = (l: Renglon) => l.parent?.subscription_item_details?.subscription_item ?? l.subscription_item
  const renglones = ((lista.data ?? []) as Renglon[]).filter(deLaSuscripcion)
  if (
    !renglones.length ||
    renglones.length > 8 ||
    renglones.some(l => (l.parent?.subscription_item_details?.proration ?? l.proration) || l.quantity !== 1 || !(l.amount > 0))
  )
    return null
  const inicio = renglones[0].period?.start
  const fin = renglones[0].period?.end
  if (!inicio || !fin || fin <= inicio || renglones.some(l => l.period?.start !== inicio || l.period?.end !== fin)) return null
  return { renglones, inicio, fin }
}
