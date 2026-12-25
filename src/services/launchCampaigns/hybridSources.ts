import type Stripe from 'stripe'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { unusedPaidCredit } from './hybridQuote'
import { hybridFundingReader } from './hybridFundingGraph'
import { fromStripeAmount } from '@/services/payments/providers/money'
import { fechaConHora } from '@/utils/datetime'

const idOf = (value: string | { id: string } | null) => (typeof value === 'string' ? value : value?.id)

/** De qué es esa suscripción y la zona del negocio, para decirle a la dueña qué hacer. Sólo se lee cuando hace falta. */
async function deQueEs(venueId: string, stripeSubscriptionId: string) {
  const [contrato, venue] = await Promise.all([
    prisma.hybridContract.findFirst({ where: { venueId, stripeSubscriptionId }, select: { planId: true, planTier: true } }),
    prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }),
  ])
  return {
    // Los planes nuevos conservan 3 días después de terminar; uno de antes (sin contrato, o con su tier) se apaga en ese momento.
    planNuevo: !!contrato?.planId,
    nombre: contrato && !contrato.planId && !contrato.planTier ? 'Esta suscripción' : 'Tu plan',
    cuando: (segundos: number) => fechaConHora(new Date(segundos * 1000), venue?.timezone),
  }
}

/** Called only for subscriptions already found in this venue's complete obligation inventory. */
export async function readHybridCreditSource(
  venueId: string,
  subscriptionId: string,
  customerId: string,
  effectiveAt: number,
  excludingPurchaseId?: string,
) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] }, STRIPE_DENTRO_DEL_CANDADO)
  if (sub.id !== subscriptionId || idOf(sub.customer) !== customerId)
    throw new ConflictError('La suscripción no coincide con el negocio.', 'HYBRID_SOURCE_MISMATCH')
  const invoice = sub.latest_invoice
  if (!invoice || typeof invoice === 'string' || idOf(invoice.customer) !== customerId)
    throw new ConflictError('No pudimos verificar la factura de origen.', 'HYBRID_FUNDING_UNVERIFIED')
  if (invoice.status !== 'paid')
    throw new ConflictError(
      // La renovación pasa cerca de una hora en borrador: todavía no hay factura que pagar ni cobro que fallara.
      invoice.status === 'draft'
        ? 'Estamos cobrando tu plan; puede tardar cerca de una hora. Haz el cambio después.'
        : (await deQueEs(venueId, subscriptionId)).planNuevo
          ? 'No pudimos cobrar tu plan. Págalo, o quita tu tarjeta, y después haz el cambio.'
          : 'Paga primero la factura pendiente. Al hacer el cambio se te descuenta lo que no uses.',
      'HYBRID_SOURCE_UNPAID',
    )
  if (invoice.lines.has_more || sub.items.has_more || !sub.items.data.length)
    throw new ConflictError('La factura de origen requiere revisión.', 'HYBRID_FUNDING_UNVERIFIED')
  const periods = invoice.lines.data.filter(line => line.parent?.subscription_item_details?.subscription_item)
  const start = periods[0]?.period.start
  const end = periods[0]?.period.end
  if (
    !start ||
    !end ||
    end <= start ||
    periods.some(
      line =>
        line.period.start !== start || line.period.end !== end || line.amount < 0 || line.parent?.subscription_item_details?.proration,
    ) ||
    sub.items.data.some(item => item.current_period_start !== start || item.current_period_end !== end)
  ) {
    const { nombre, cuando } = await deQueEs(venueId, subscriptionId)
    const siguiente = Math.max(...sub.items.data.map(item => item.current_period_end))
    throw new ConflictError(
      `${nombre} tuvo un ajuste este mes. Puedes hacer el cambio a partir del ${cuando(siguiente)}`,
      'HYBRID_FUNDING_UNVERIFIED',
    )
  }
  // default_incomplete remains payable for up to 23h. Do not allow the source to renew while that confirmation is open.
  if (end <= effectiveAt + 24 * 3600) {
    const { planNuevo, nombre, cuando } = await deQueEs(venueId, subscriptionId)
    const yaNoSeCobra = sub.status === 'canceled' || (!!sub.cancel_at && sub.cancel_at <= end)
    // hz:e5b93316:D6: un plan nuevo con la baja puesta ya no se cobra (guardar otra tarjeta no lo reanuda): se puede dejar hasta el último
    // minuto. Uno de antes sí se reanuda con un toque, y se cobraría con esta compra todavía por pagar: se le dice desde qué hora.
    if (!(planNuevo && yaNoSeCobra))
      throw new ConflictError(
        yaNoSeCobra
          ? `${nombre} termina el ${cuando(end)} Desde esa hora elige aquí tus funciones.`
          : `${nombre} se cobra otra vez el ${cuando(end)} Haz el cambio después de ese cobro${planNuevo ? ', o quita tu tarjeta y hazlo cuando termine tu plan' : ''}.`,
        'HYBRID_SOURCE_RENEWING',
      )
  }
  const [funding, previousCredits] = await Promise.all([
    hybridFundingReader(venueId).invoice(invoice),
    prisma.hybridCreditAllocation.aggregate({
      where: {
        sourceInvoiceId: invoice.id,
        status: { not: 'RELEASED' },
        ...(excludingPurchaseId ? { purchaseId: { not: excludingPurchaseId } } : {}),
      },
      _sum: { amount: true },
    }),
  ])
  if (funding.disputed) throw new ConflictError('El pago de origen está en disputa.', 'HYBRID_FUNDING_UNVERIFIED')
  const recurringAmount = periods.reduce((sum, line) => sum.add(fromStripeAmount(line.amount)), new Decimal(0))
  funding.funded = Decimal.min(funding.funded, recurringAmount).toFixed(2)
  funding.refunded = Decimal.min(funding.refunded, funding.funded).toFixed(2)
  const alreadyCredited = previousCredits._sum.amount?.toString() ?? '0'
  const amount = unusedPaidCredit({ paid: funding.funded, refunded: funding.refunded, alreadyCredited, start, end, effectiveAt })
  return {
    sourceSubscriptionId: subscriptionId,
    sourceInvoiceId: invoice.id,
    sourceCustomerId: customerId,
    startsAt: new Date(start * 1000).toISOString(),
    endsAt: new Date(end * 1000).toISOString(),
    funded: funding.funded,
    refunded: funding.refunded,
    alreadyCredited: new Decimal(alreadyCredited).toFixed(2),
    amount,
  }
}

/**
 * B4 P6: la tarjeta con que se queda la compra que el crédito cubre entera (Stripe sólo se la guarda a una suscripción cuando le cobra): la de
 * la primera que reemplaza y traiga una, y de cuál viene. La usan la entrega, que se la pone, y la cotización, que se la dice antes de confirmar.
 */
export async function tarjetaQueHereda(origenes: readonly { sourceSubscriptionId: string }[]) {
  for (const { sourceSubscriptionId } of origenes) {
    const origen = await stripe.subscriptions.retrieve(
      sourceSubscriptionId,
      { expand: ['default_payment_method'] },
      STRIPE_DENTRO_DEL_CANDADO,
    )
    const tarjeta = origen.default_payment_method as Stripe.PaymentMethod | null
    // Sin cliente es que ya la borró de sus métodos de pago: Stripe no dejaría ponerla.
    if (tarjeta?.customer)
      return {
        id: tarjeta.id,
        brand: tarjeta.card?.brand ?? null,
        last4: tarjeta.card?.last4 ?? null,
        deLaSuscripcion: sourceSubscriptionId,
      }
  }
  return null
}
