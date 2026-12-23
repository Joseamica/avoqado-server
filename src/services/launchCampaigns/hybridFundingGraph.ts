import type Stripe from 'stripe'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { stripe, STRIPE_DENTRO_DEL_CANDADO as options } from '@/services/stripe.service'
import { fromStripeAmount } from '@/services/payments/providers/money'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { casoDeSaldoSinRespaldo } from '@/services/moneyCases/facturaPagadaSinEntregar'
import { invoiceFunding, resolveHybridPaymentDisputes } from './hybridInvoiceFunding'
import type { HybridQuoteSnapshot } from './hybridPurchase.service'

const idOf = (value: string | { id: string } | null) => (typeof value === 'string' ? value : value?.id)
const unverified = () => new ConflictError('El origen del saldo necesita revisión antes de usarlo.', 'HYBRID_FUNDING_UNVERIFIED')
type Funding = ReturnType<typeof invoiceFunding> & { disputed: boolean; impaired: boolean; creditLoss: string }

/** One bounded provider observation shared by the invoice, its transfers and any balance it consumed. */
export function hybridFundingReader(venueId: string) {
  const completed = new Map<string, Funding>()
  const visiting = new Set<string>()
  let observed = 0
  const deadline = Date.now() + 45000
  const withinBudget = () => {
    if (++observed > 100 || Date.now() > deadline) throw unverified()
  }

  async function readInvoice(value: Stripe.Invoice): Promise<Funding> {
    if (!value?.id || visiting.has(value.id)) throw unverified()
    const cached = completed.get(value.id)
    if (cached) return cached
    withinBudget()
    visiting.add(value.id)
    try {
      const [paymentList, noteList, purchase] = await Promise.all([
        stripe.invoicePayments.list(
          { invoice: value.id, status: 'paid', limit: 100, expand: ['data.payment.charge', 'data.payment.payment_intent.latest_charge'] },
          options,
        ),
        stripe.creditNotes.list({ invoice: value.id, limit: 100 }, options),
        prisma.hybridPurchase.findUnique({
          where: { initialInvoiceId: value.id },
          select: { venueId: true, stripeCustomerId: true, quote: true },
        }),
      ])
      if (paymentList.has_more || noteList.has_more) throw unverified()
      if (purchase && (purchase.venueId !== venueId || purchase.stripeCustomerId !== idOf(value.customer))) throw unverified()
      // Anulada: Stripe ya le regresó el saldo que usó, y su crédito no pagó nada: no hay crédito que perder.
      const quote = value.status === 'void' ? undefined : (purchase?.quote as unknown as HybridQuoteSnapshot | undefined)
      let transfer = new Decimal(0)
      if (quote) {
        if (quote.sources.length > 8) throw unverified()
        for (const source of quote.sources) {
          const sourceInvoice = await stripe.invoices.retrieve(source.sourceInvoiceId, {}, options)
          if (idOf(sourceInvoice.customer) !== source.sourceCustomerId || source.sourceCustomerId !== idOf(value.customer))
            throw unverified()
          const funding = await readInvoice(sourceInvoice)
          // Lo que ese pago perdió DESPUÉS de cotizar sale entero de su crédito: los días que ya usó se descontaron al cotizar.
          const tenia = new Decimal(source.funded).sub(source.refunded)
          const tiene = Decimal.min(source.funded, funding.funded).sub(funding.refunded)
          const perdido = Decimal.max(0, tenia.sub(tiene))
          if (!funding.disputed) transfer = transfer.add(Decimal.max(0, new Decimal(source.amount).sub(perdido)))
        }
      }
      const nominalTransfer = new Decimal(quote?.credit ?? '0')
      if (transfer.gt(nominalTransfer)) throw unverified()
      const applied = fromStripeAmount(Math.max(0, Math.max(0, -value.starting_balance) - Math.max(0, -(value.ending_balance ?? 0))))
      const balance = applied.gt(0)
        ? await readBalance(idOf(value.customer)!, value.id)
        : { nominal: new Decimal(0), valid: new Decimal(0) }
      if (!balance.nominal.eq(applied)) throw unverified()
      const loss = nominalTransfer.sub(transfer).add(applied.sub(balance.valid))
      const resolved = await resolveHybridPaymentDisputes(paymentList.data)
      const funding = invoiceFunding(value, resolved.payments, noteList.data, nominalTransfer.toFixed(2), loss.toFixed(2))
      const result = { ...funding, disputed: resolved.disputed, impaired: loss.gt(0), creditLoss: loss.toFixed(2) }
      completed.set(value.id, result)
      return result
    } finally {
      visiting.delete(value.id)
    }
  }

  async function readBalance(customerId: string, invoiceId?: string) {
    withinBudget()
    // ponytail: last 100 movements; persist funded balance lots if long-lived credit cycles exceed this ceiling.
    const response = await stripe.customers.listBalanceTransactions(customerId, { limit: 100 }, options)
    const ultimo = response.data[0]
    // Su saldo entero: si nunca tuvo o ya se gastó, no hay de dónde buscar.
    if (!invoiceId && (!ultimo || ultimo.ending_balance >= 0)) return { nominal: new Decimal(0), valid: new Decimal(0), ultimo: ultimo?.id }
    const chronological = [...response.data].reverse()
    // El uso que una factura hizo del saldo es su `applied_to_invoice`. Lo que falta por menos de $10 Stripe no lo cobra: lo pasa al siguiente
    // cobro con un `invoice_too_small` positivo. En una renovación va aparte y no gasta el saldo; en la primera factura de una compra es su
    // único movimiento, con el saldo y el faltante juntos, y entonces el uso es ése (medido en Stripe de prueba).
    const esUso = (row: Stripe.CustomerBalanceTransaction) =>
      row.type === 'applied_to_invoice' ||
      (row.type === 'invoice_too_small' &&
        row.amount > 0 &&
        !chronological.some(otro => otro.type === 'applied_to_invoice' && idOf(otro.invoice) === idOf(row.invoice)))
    let last = invoiceId ? -1 : chronological.length - 1
    if (invoiceId)
      chronological.forEach((row, index) => {
        if (esUso(row) && idOf(row.invoice) === invoiceId) last = index
      })
    if (last < 0) throw unverified()
    const rows = chronological.slice(0, last + 1)
    const firstUse = invoiceId ? rows.findIndex(row => esUso(row) && idOf(row.invoice) === invoiceId) : rows.length - 1
    // Start at the latest zero/debit balance before this use. Older closed cycles cannot fund it.
    let start = 0
    for (let index = 0; index <= firstUse; index++) if (rows[index].ending_balance - rows[index].amount >= 0) start = index
    if (rows[start].ending_balance - rows[start].amount < 0) throw unverified()
    const lots: Array<{ nominal: Decimal; valid: Decimal }> = []
    let nominalUsed = new Decimal(0),
      validUsed = new Decimal(0)
    let previous = rows[start].ending_balance - rows[start].amount
    for (const row of rows.slice(start)) {
      if (row.currency !== 'mxn' || idOf(row.customer) !== customerId || row.ending_balance - row.amount !== previous) throw unverified()
      previous = row.ending_balance
      if (row.amount < 0) {
        const nominal = fromStripeAmount(Math.min(-row.amount, Math.max(0, -row.ending_balance)))
        let loss = new Decimal(0)
        const originId = idOf(row.invoice)
        // El sobrante de un cambio de plan es un `applied_to_invoice` negativo (medido en Stripe). El que paga una deuda no deja saldo.
        if (
          originId &&
          nominal.gt(0) &&
          ['applied_to_invoice', 'invoice_too_small', 'invoice_overpaid', 'unapplied_from_invoice'].includes(row.type)
        ) {
          const origin = await stripe.invoices.retrieve(originId, {}, options)
          if (idOf(origin.customer) !== customerId) throw unverified()
          const source = await readInvoice(origin)
          loss = new Decimal(source.creditLoss).add(source.refunded)
          if (source.disputed) loss = nominal
        }
        lots.push({ nominal, valid: Decimal.max(0, nominal.sub(loss)) })
      } else if (row.type !== 'invoice_too_small' || esUso(row)) {
        // El `invoice_too_small` de una renovación no entra: sólo pasa lo que faltó al siguiente cobro.
        let debit = fromStripeAmount(row.amount)
        // Lo que una persona quita a mano sale primero de lo que ya no tiene respaldo, en todos los lotes: el importe de su caso es justo eso.
        // El límite: uno que se hizo antes y por otra razón también cuenta como ya quitado, a favor de ella.
        if (row.type === 'adjustment')
          for (const lot of lots) {
            const sinRespaldo = Decimal.min(lot.nominal.sub(lot.valid), debit)
            lot.nominal = lot.nominal.sub(sinRespaldo)
            debit = debit.sub(sinRespaldo)
          }
        while (debit.gt(0) && lots.length) {
          const lot = lots[0],
            used = Decimal.min(lot.nominal, debit),
            valid = Decimal.min(lot.valid, used)
          if (invoiceId && esUso(row) && idOf(row.invoice) === invoiceId) {
            nominalUsed = nominalUsed.add(used)
            validUsed = validUsed.add(valid)
          }
          lot.nominal = lot.nominal.sub(used)
          lot.valid = lot.valid.sub(valid)
          debit = debit.sub(used)
          if (lot.nominal.isZero()) lots.shift()
        }
      }
    }
    return invoiceId
      ? { nominal: nominalUsed, valid: validUsed }
      : {
          nominal: lots.reduce((sum, lot) => sum.add(lot.nominal), new Decimal(0)),
          valid: lots.reduce((sum, lot) => sum.add(lot.valid), new Decimal(0)),
          ultimo: ultimo.id,
        }
  }
  return { invoice: readInvoice, balance: readBalance }
}

/**
 * El saldo a favor de un cliente y cuánto sigue respaldado. Si el pago de donde salió se devolvió o está en disputa, deja su caso: lo quita
 * una persona, en Stripe. Con `prisma`, no con la transacción de quien pregunta: al negarle la compra, ésa se revierte.
 */
export async function revisarSaldoAFavor(venueId: string, customerId: string) {
  const saldo = await hybridFundingReader(venueId).balance(customerId)
  if (saldo.valid.lt(saldo.nominal)) await abrirCasos(prisma, [casoDeSaldoSinRespaldo(venueId, customerId, saldo)])
  return saldo
}

/** A reversed transfer is not a usable discount for another subscription. No automatic debt or new charge is created. */
export async function assertHybridBalanceUsable(venueId: string, customerId: string, balance: number) {
  if (balance >= 0) return
  const observed = await revisarSaldoAFavor(venueId, customerId)
  if (!observed.nominal.eq(fromStripeAmount(-balance))) throw unverified()
  if (!observed.valid.eq(observed.nominal))
    throw new ConflictError(
      'Un reembolso afectó el saldo transferido. Revisaremos ese saldo antes de abrir otra compra.',
      'HYBRID_TRANSFER_REVERSED',
    )
}
