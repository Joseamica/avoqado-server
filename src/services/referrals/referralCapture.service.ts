import prisma from '@/utils/prismaClient'
import { Prisma, Referral } from '@prisma/client'
import logger from '@/config/logger'
import { leerSiEsCuentaDeTarjetas, WHERE_ORDEN_SIN_TARJETAS } from '@/services/giftCards/giftCardMarks'
import { candadoDeFichaEnTx } from '@/services/customer/fichaVigente'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import { getContext } from '@/observability/executionContext'
import { onOrderPaid } from './referralQualification.service'

/**
 * Why these six reasons and not Zod-style messages: callers (controllers
 * + TPV widget) need a stable machine-readable discriminator to drive
 * UX. The frontend maps each enum value to its own Spanish copy + CTA
 * (e.g., `EXISTING_CUSTOMER` triggers the "Forzar referido" manager
 * override flow). Free-form messages would be impossible to switch on.
 */
export type ValidationReason =
  | 'PROGRAM_INACTIVE'
  | 'CODE_NOT_FOUND'
  | 'SELF_REFERRAL'
  | 'EXISTING_CUSTOMER'
  | 'CUSTOMER_NOT_FOUND'
  | 'ORDER_OF_ANOTHER_CUSTOMER'
  | 'ORDER_CANCELLED'
  | 'GIFT_CARD_SALE'

/**
 * Spanish copy for each machine reason. The enum stays the discriminator the
 * clients switch on (never remove it — dashboard/TPV/Android/iOS map it to
 * their own CTA); this is the sentence a cashier actually reads, so the
 * clients no longer each have to invent their own wording and drift apart.
 */
export const VALIDATION_REASON_MESSAGE_ES: Record<ValidationReason, string> = {
  PROGRAM_INACTIVE: 'El programa de referidos no está activo en esta sucursal.',
  CODE_NOT_FOUND: 'No encontramos ese código de referido en esta sucursal.',
  SELF_REFERRAL: 'Un cliente no puede referirse a sí mismo.',
  EXISTING_CUSTOMER: 'Este cliente ya tiene una compra pagada aquí, así que no cuenta como referido nuevo.',
  CUSTOMER_NOT_FOUND: 'No encontramos al cliente referido en esta sucursal.',
  ORDER_OF_ANOTHER_CUSTOMER: 'Esa venta está a nombre de otra persona, así que no se cambió su referido.',
  ORDER_CANCELLED: 'Esa venta está cancelada, así que no cuenta para un referido.',
  GIFT_CARD_SALE: 'El referido se registra en la primera compra; la venta de una tarjeta de regalo no cuenta.',
}

export interface ValidationResult {
  valid: boolean
  reason?: ValidationReason
  /** Spanish sentence for `reason` — what the cashier reads. */
  message?: string
  referrer?: { id: string; firstName: string | null; lastName: string | null }
  /** Convenience copy of `ReferralProgramConfig.newCustomerDiscountPercent`
   *  so callers don't have to re-query the config row. */
  discountPercent?: number
}

export interface ValidateInput {
  venueId: string
  referralCode: string
  newCustomerId: string
  /**
   * The order this very checkout is creating, when the caller already knows
   * it. Excluded from the "prior paid sale" count — see rule 5 below.
   */
  intendedOrderId?: string
}

function rechazoDeValidacion(reason: ValidationReason): ValidationResult {
  return { valid: false, reason, message: VALIDATION_REASON_MESSAGE_ES[reason] }
}

/**
 * Validate a referral code presented at checkout. Returns a discriminated
 * result rather than throwing because the most common "failure" cases
 * (existing customer, self-referral) are normal UX paths, not exceptions.
 *
 * Checks are short-circuited in this order:
 *   1. Program must exist + be `active`.
 *   2. Code must resolve to a Customer in the same venue.
 *   3. The presenter (newCustomerId) cannot be the same Customer as the
 *      code's owner.
 *   4. `intendedOrderId`, when given, is not a gift-card account (R1: selling a gift card is not a purchase, so a referral
 *      bound to it would never qualify — `GIFT_CARD_SALE`). The charge already happened, so this never blocks the sale.
 *   5. The presenter must have no PRIOR PAID sale in this venue ("prior" = paid before `intendedOrderId`, once that one is paid). A
 *      paid gift-card account does not count either: the referral is captured at the first real purchase.
 *
 * 🔴 Rule 5 used to be "zero prior Orders in this venue, in any state", and
 * that was a defect in two directions at once (founder decision 2026-08-18,
 * after comparing Mindbody / Booksy / Square):
 *
 *   a) It disqualified people who never bought anything. A booking, an
 *      abandoned cart or a cancelled check leaves an `Order` row, so a
 *      customer who "exists" but never paid was refused forever. The market
 *      defines new by MONEY: Booksy charges only for "visits that actually
 *      took place", Square requires "one payment greater than $1", Mindbody
 *      claims the offer only when the brand-new client makes a purchase.
 *      Capture is attribution, not the reward — the reward still waits for
 *      the first completed payment (`onOrderPaid`).
 *
 *   b) It made the POS flow impossible. Android and iOS capture on payment
 *      SUCCESS, so by the time they call, the sale of THIS checkout already
 *      exists and is PAID for this customer — counting it rejected every
 *      single mobile capture with EXISTING_CUSTOMER. Passing
 *      `intendedOrderId` excludes exactly that one order, and nothing else.
 *
 * Both money signals are checked (`paymentStatus: PAID` OR a COMPLETED
 * REGULAR payment) because prod carries historically inconsistent rows —
 * orders left PENDING with completed payments attached. `cancelOrder` in
 * `order.dashboard.service.ts` already guards with the same pair.
 */
export async function validateReferralCode(input: ValidateInput): Promise<ValidationResult> {
  // hz:95925cb6:D13: la ficha vieja de una clienta juntada decide como la que quedó (su historial y su código; Codex r6 #2), con el
  // candado de la clienta, el mismo de la junta: si la junta está a medias, la espera (r9 #1, r10 #1).
  return withDeadlockRetry(
    async tx => {
      const ficha = await candadoDeFichaEnTx(tx, input.venueId, input.newCustomerId)
      return validarCodigoEnTx({ ...input, newCustomerId: ficha.id }, tx)
    },
    { etiqueta: 'validateReferralCode' },
  )
}

const DINERO_COBRADO = { status: 'COMPLETED', type: { in: ['REGULAR', 'FAST'] } } satisfies Prisma.PaymentWhereInput

/** La validación, dentro de una transacción que ya tomó el candado de la clienta y resolvió su ficha (la captura, Codex r7 #2). */
export async function validarCodigoEnTx(input: ValidateInput, db: Prisma.TransactionClient): Promise<ValidationResult> {
  const config = await db.referralProgramConfig.findUnique({
    where: { venueId: input.venueId },
    select: { active: true, newCustomerDiscountPercent: true },
  })
  if (!config || !config.active) {
    return rechazoDeValidacion('PROGRAM_INACTIVE')
  }

  const referrer = await db.customer.findFirst({
    where: { venueId: input.venueId, referralCode: input.referralCode },
    select: { id: true, firstName: true, lastName: true },
  })
  if (!referrer) {
    return rechazoDeValidacion('CODE_NOT_FOUND')
  }

  if (referrer.id === input.newCustomerId) {
    return rechazoDeValidacion('SELF_REFERRAL')
  }

  // ⭐ (B6 menor 1): la marca se lee sobre el id YA resuelto en este venue. Con el id crudo, un cuid de otro negocio respondía si
  // aquélla era una venta de tarjetas (oráculo de 1 bit) y /validate y /capture divergían. Otro negocio = como si no viniera.
  const intendedOrderId = await resolveIntendedOrderId(input.venueId, input.intendedOrderId, db)
  if (intendedOrderId && (await leerSiEsCuentaDeTarjetas(db, intendedOrderId))) {
    return rechazoDeValidacion('GIFT_CARD_SALE')
  }

  // hz:f0195707:D2 (Codex r5 #1): registrar una venta YA pagada da lo mismo que haberlo hecho cuando terminó de pagarse: sólo cuentan las
  // compras que la clienta ya había pagado (o abonado) para entonces. Antes, dos cajas a la vez se descartaban entre sí y nadie sumaba, y
  // un registro tardío no podía corregirlo. Si la venta aún debe, o no es de ella, cuenta cualquiera, como siempre (r6 #2 y #3).
  const pagoFinal = intendedOrderId
    ? await db.payment.findFirst({
        where: { orderId: intendedOrderId, order: { paymentStatus: 'PAID', customerId: input.newCustomerId }, ...DINERO_COBRADO },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
    : null
  const antes = { createdAt: { lt: pagoFinal?.createdAt } }
  const priorPaidOrderCount = await db.order.count({
    where: {
      customerId: input.newCustomerId,
      venueId: input.venueId,
      ...(intendedOrderId ? { id: { not: intendedOrderId } } : {}),
      OR: [{ paymentStatus: 'PAID' }, { payments: { some: { status: 'COMPLETED', type: 'REGULAR' } } }],
      // `AND`, never a top-level key: it must not collide with the `OR` above.
      AND: [
        WHERE_ORDEN_SIN_TARJETAS,
        ...(pagoFinal
          ? [{ OR: [{ payments: { some: { ...DINERO_COBRADO, ...antes } } }, { payments: { none: DINERO_COBRADO }, ...antes }] }]
          : []),
      ],
    },
  })
  // hz:0dc01bdd:D17 (Codex r2 #2): una clienta nueva cuenta UNA vez, aunque después la hayan quitado de aquella venta en el panel.
  const yaConto = await db.referral.count({
    where: {
      venueId: input.venueId,
      referredCustomerId: input.newCustomerId,
      status: 'QUALIFIED',
      ...(intendedOrderId ? { NOT: { qualifyingOrderId: intendedOrderId } } : {}),
    },
  })
  if (priorPaidOrderCount > 0 || yaConto > 0) {
    return rechazoDeValidacion('EXISTING_CUSTOMER')
  }

  return {
    valid: true,
    referrer,
    discountPercent: Number(config.newCustomerDiscountPercent),
  }
}

export interface CaptureInput {
  venueId: string
  referralCode: string
  newCustomerId: string
  capturedByStaffVenueId: string
  /** Optional: link the pending Referral to a specific Order before
   *  payment so the qualifying-order webhook can flip the status with
   *  no extra lookup. */
  intendedOrderId?: string
}

/**
 * Resolve a client-supplied staff identifier into a valid `StaffVenue.id`
 * for this venue, returning `null` when no match exists.
 *
 * WHY: the mobile clients (TPV, Android POS, iOS POS) persist a `Staff.id`
 * (a.k.a. userId) in their secure storage, NOT the `StaffVenue` join-row id
 * that the `Referral.capturedByStaffVenueId` FK requires. Passing a raw
 * Staff.id (or anything else) straight to the insert violates the FK and
 * crashes the capture with a 500. This helper makes capture tolerant of
 * either id:
 *   1. If the value already IS a StaffVenue.id for this venue → use it.
 *   2. Else if it matches a Staff.id with a StaffVenue at this venue → map it.
 *   3. Else → null (capture still succeeds; the audit link is simply absent).
 */
export async function resolveStaffVenueId(venueId: string, candidate: string | null | undefined): Promise<string | null> {
  if (!candidate) return null

  // 1. Already a valid StaffVenue id at this venue?
  const direct = await prisma.staffVenue.findFirst({
    where: { id: candidate, venueId },
    select: { id: true },
  })
  if (direct) return direct.id

  // 2. A Staff id that has a StaffVenue at this venue?
  const byStaff = await prisma.staffVenue.findFirst({
    where: { staffId: candidate, venueId },
    select: { id: true },
  })
  if (byStaff) return byStaff.id

  // 3. Unknown identifier — don't crash the capture; just drop the link.
  return null
}

/**
 * Keep `intendedOrderId` only when it really is an order of this venue.
 *
 * WHY: the POS can hand us an id the server has never seen — a provisional
 * id from an offline/table session, or a stale one. `Referral
 * .qualifyingOrderId` is an FK, so persisting it would throw and turn the
 * capture into a 500: the cashier sees a red error right after a successful
 * charge, and the attribution is lost anyway. Capture must never block the
 * sale, so we do exactly what `resolveStaffVenueId` does — drop the link,
 * keep the row. Tenant-scoped on purpose: another venue's order is as
 * unusable here as a made-up one.
 */
async function resolveIntendedOrderId(
  venueId: string,
  candidate: string | null | undefined,
  // hz:95925cb6:D13 (Codex r8 #2): dentro de la captura va por su transacción; con el cliente global pediría otra conexión.
  db: Prisma.TransactionClient = prisma,
): Promise<string | null> {
  if (!candidate) return null
  const order = await db.order.findFirst({ where: { id: candidate, venueId }, select: { id: true } })
  return order?.id ?? null
}

/**
 * hz:f0195707:D1: el POS captura DESPUÉS de cobrar, cuando el `onOrderPaid` de ese cobro ya corrió sin encontrar el referido; sin esto
 * se quedaba PENDING para siempre y quien recomendó no recibía su premio.
 *
 * El estado de la venta se lee aquí, DESPUÉS de guardar el referido, y no antes: si el cobro termina mientras se captura, o su
 * `onOrderPaid` ya ve el referido o esta lectura ya ve el `PAID`; si pasan las dos cosas, `onOrderPaid` lo reclama una sola vez.
 * Nunca lanza: el referido ya quedó guardado y la captura contesta lo de siempre.
 */
export async function calificarSiYaSePago(venueId: string, orderId: string | null): Promise<void> {
  if (!orderId) return
  try {
    const order = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { paymentStatus: true } })
    if (order?.paymentStatus === 'PAID') await onOrderPaid({ orderId, venueId })
  } catch (error) {
    logger.error('🚨 [referral] el referido de una venta ya cobrada se guardó pero no se pudo calificar', {
      orderId,
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * hz:f0195707:D2 (Codex r1 #3): «Pagar después» perdió la respuesta, la cajera quitó el referido y la misma venta llega otra vez: el que se
 * guardó la primera vez ya no cuenta. Uno que ya contó no se toca, ni el de una venta ya pagada (está por contar) ni el de otra clienta:
 * si la caja cambió de clienta, esta venta sigue siendo de la primera (Codex r2 #3).
 */
export async function quitarReferidoPendiente(venueId: string, orderId: string, customerId: unknown): Promise<void> {
  if (typeof customerId !== 'string' || !customerId) return
  await prisma.referral.updateMany({
    where: {
      venueId,
      qualifyingOrderId: orderId,
      status: 'PENDING',
      referredCustomerId: customerId,
      qualifyingOrder: { paymentStatus: { not: 'PAID' } },
    },
    data: { status: 'VOID', voidedAt: new Date(), voidReason: 'REFERRER_REMOVED' },
  })
}

/**
 * Create a PENDING Referral row after re-running validation. We don't
 * trust the caller to have called `validateReferralCode` first — this
 * function is the only consumer-safe entrypoint that persists state.
 *
 * If validation fails, we throw with the `ValidationReason` as the
 * error message so HTTP handlers can map it to the appropriate 4xx code.
 */
export async function captureReferral(input: CaptureInput): Promise<Referral> {
  const qualifyingOrderId = await resolveIntendedOrderId(input.venueId, input.intendedOrderId)
  const capturedByStaffVenueId = await resolveStaffVenueId(input.venueId, input.capturedByStaffVenueId)

  // hz:95925cb6:D13 (Codex r7 #2): la ficha, la decisión y el alta van en UNA transacción con el candado de la clienta (el mismo
  // de la junta): una junta en curso termina antes y el referido se decide con la ficha que quedó (su historial y su código).
  const referral = await withDeadlockRetry(
    async tx => {
      const ficha = await candadoDeFichaEnTx(tx, input.venueId, input.newCustomerId)
      const validation = await validarCodigoEnTx(
        {
          venueId: input.venueId,
          referralCode: input.referralCode,
          newCustomerId: ficha.id,
          // Must travel: re-running validation without it counts the very sale we
          // are about to attach the referral to as a "prior paid order", so every
          // capture-on-payment-success would reject itself with EXISTING_CUSTOMER.
          intendedOrderId: qualifyingOrderId ?? undefined,
        },
        tx,
      )
      if (!validation.valid) {
        throw new Error(validation.reason)
      }
      // El referido tiene que EXISTIR y ser de ESTE venue antes de escribir la fila. Sin
      // esto, un id inventado (o de otro negocio) llegaba al INSERT y reventaba con 500 +
      // ruta interna del server por la FK `Referral_referredCustomerId_fkey` — y lo
      // alcanzaba hasta un VIEWER (hallazgo de /full-testing 2026-08-18). Razón de
      // negocio, misma familia que las demás: el controller la mapea a 4xx.
      const referred = await tx.customer.findFirst({
        where: { id: ficha.id, venueId: input.venueId },
        select: { id: true },
      })
      if (!referred) {
        throw new Error('CUSTOMER_NOT_FOUND')
      }
      // hz:f0195707:D2 (Codex r2 #3): la caja cambió de clienta y la misma venta llegó otra vez: sigue siendo de la primera, con el suyo.
      if (qualifyingOrderId) {
        const venta = await tx.order.findFirst({
          where: { id: qualifyingOrderId, venueId: input.venueId },
          select: { customerId: true, status: true },
        })
        if (venta?.customerId && venta.customerId !== ficha.id) throw new Error('ORDER_OF_ANOTHER_CUSTOMER')
        // Al cancelarla ya se anuló su referido; el reintento no lo revive (Codex r3 #6).
        if (venta?.status === 'CANCELLED' || venta?.status === 'DELETED') throw new Error('ORDER_CANCELLED')
      }
      // hz:0dc01bdd:D17 (Codex r2 #1): UN referido por venta, y mientras no cuente manda el último código: si se perdió la respuesta y la
      // cajera corrigió quién recomendó, la misma venta llega otra vez con el nuevo. Uno que ya contó no se toca, ni el de una venta ya
      // pagada: ése está por contar (hz:f0195707:D2, Codex r3 #3), y el alta de abajo choca con él.
      if (qualifyingOrderId) {
        await tx.referral.updateMany({
          where: {
            venueId: input.venueId,
            qualifyingOrderId,
            status: 'PENDING',
            referrerCustomerId: { not: validation.referrer!.id },
            qualifyingOrder: { paymentStatus: { not: 'PAID' } },
          },
          data: { status: 'VOID', voidedAt: new Date(), voidReason: 'REFERRER_CHANGED' },
        })
      }
      return tx.referral.create({
        data: {
          venueId: input.venueId,
          referrerCustomerId: validation.referrer!.id,
          referredCustomerId: ficha.id,
          status: 'PENDING',
          capturedByStaffVenueId,
          qualifyingOrderId,
        },
      })
    },
    { etiqueta: 'captureReferral' },
  ).catch(async error => {
    // Esta venta ya tiene su referido (reintento, o lo registran a mano): si se guardó y no se alcanzó a contar, aquí cuenta.
    if (error?.code === 'P2002') await calificarSiYaSePago(input.venueId, qualifyingOrderId)
    throw error
  })
  await calificarSiYaSePago(input.venueId, qualifyingOrderId)
  return referral
}

export interface ForceOverrideInput {
  venueId: string
  referralCode: string
  existingCustomerId: string
  capturedByStaffVenueId: string
  managerStaffVenueId: string
  reason: string
}

/**
 * Manager-authorized "force this referral even though the customer
 * isn't new" path. Bypasses the EXISTING_CUSTOMER check, but NOT the
 * structural ones (code must exist, can't be a self-referral).
 *
 * Side effects:
 *   - Creates a Referral row with `forcedOverride=true` and the manager's
 *     stated reason persisted on `overrideReason`.
 *   - Writes an `ActivityLog` row tagged `REFERRAL_FORCE_OVERRIDE` with
 *     the manager and waiter ids in the JSON `data` column for audit.
 */
export async function forceOverrideReferral(input: ForceOverrideInput): Promise<Referral> {
  const capturedByStaffVenueId = await resolveStaffVenueId(input.venueId, input.capturedByStaffVenueId)
  // hz:95925cb6:D13 (Codex r11): como la captura (r7 #2), con el candado de la clienta (el mismo de la junta): una junta a medias
  // termina antes, y el «es ella misma» se decide con la ficha que quedó.
  return withDeadlockRetry(
    async tx => {
      const referrer = await tx.customer.findFirst({
        where: { venueId: input.venueId, referralCode: input.referralCode },
        select: { id: true },
      })
      if (!referrer) throw new Error('CODE_NOT_FOUND')
      const ficha = await candadoDeFichaEnTx(tx, input.venueId, input.existingCustomerId)
      if (referrer.id === ficha.id) throw new Error('SELF_REFERRAL')

      const referral = await tx.referral.create({
        data: {
          venueId: input.venueId,
          referrerCustomerId: referrer.id,
          referredCustomerId: ficha.id,
          status: 'PENDING',
          capturedByStaffVenueId,
          forcedOverride: true,
          overrideReason: input.reason,
        },
      })

      await tx.activityLog.create({
        data: {
          staffId: normalizeLegacyActivityActor(getContext()?.userId, undefined).staffId,
          venueId: input.venueId,
          action: 'REFERRAL_FORCE_OVERRIDE',
          entity: 'Referral',
          entityId: referral.id,
          data: {
            reason: input.reason,
            managerStaffVenueId: input.managerStaffVenueId,
            capturedByStaffVenueId: input.capturedByStaffVenueId,
            referrerCustomerId: referrer.id,
            existingCustomerId: input.existingCustomerId,
          },
        },
      })

      return referral
    },
    { etiqueta: 'forceOverrideReferral' },
  )
}

export interface ManualVoidInput {
  referralId: string
  reason: string
  staffVenueId: string
}

/**
 * Soft-void a Referral that is still PENDING.
 *
 * Why we refuse to void QUALIFIED rows: once a referral has qualified,
 * a reward coupon has already been emitted (and possibly redeemed) on
 * the referrer's account. Walking that back requires reversing the
 * discount via the refund flow, not a status flip — bare voiding would
 * leave dangling coupon state.
 */
export async function manualVoidReferral(input: ManualVoidInput): Promise<Referral> {
  const existing = await prisma.referral.findUnique({ where: { id: input.referralId } })
  if (!existing) throw new Error('Referral not found')
  if (existing.status === 'QUALIFIED') {
    throw new Error('Referral already qualified — use refund flow instead')
  }

  const updated = await prisma.referral.update({
    where: { id: input.referralId },
    data: {
      status: 'VOID',
      voidedAt: new Date(),
      voidReason: input.reason,
    },
  })

  await prisma.activityLog.create({
    data: {
      staffId: normalizeLegacyActivityActor(getContext()?.userId, undefined).staffId,
      venueId: existing.venueId,
      action: 'REFERRAL_MANUAL_VOID',
      entity: 'Referral',
      entityId: input.referralId,
      data: { reason: input.reason, staffVenueId: input.staffVenueId },
    },
  })

  return updated
}
