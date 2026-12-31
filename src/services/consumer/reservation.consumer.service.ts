import { ReservationChannel, ReservationStatus, VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from '@/errors/AppError'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { exigirClaseAbierta } from '@/services/reservation/fechasEspeciales.service'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '@/services/payments/providers/money'
import { getVatRateBps } from '@/services/superadmin/platformSettings.service'
import { getProvider } from '@/services/payments/provider-registry'
import { resolveChargeableStripeMerchant as resolveActiveStripeMerchant } from '@/services/payments/ecommerceCapability'
import logger from '@/config/logger'
import { activateCustomerAccount, assertCustomerCanCreateReservation } from '@/services/public/customerBookingAccess.service'
import { withDeadlockRetry, withSerializableRetry, type TxConReintento } from '@/utils/serializableRetry'
import { fastFailLiveHold } from '@/services/reservation/appointmentSlotHold.service'
import { normalizeBookedProductIds } from '@/services/reservation/resolveAppointmentWindow'
import { redeemCreditsForReservation, titularDelPase } from '@/services/reservation/creditRedemption.service'
import { devolverCobroDeReservaCancelada, registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'

type ConsumerReservationInput = {
  startsAt?: Date
  endsAt?: Date
  duration?: number
  guestName?: string
  guestPhone?: string
  guestEmail?: string
  partySize?: number
  productId?: string
  productIds?: string[]
  modifierSelections?: { productId: string; modifierId: string; quantity?: number }[]
  holdId?: string
  staffId?: string
  windowSemantics?: 'base'
  classSessionId?: string
  spotIds?: string[]
  specialRequests?: string
  creditItemBalanceId?: string
}

function displayName(consumer: { firstName: string | null; lastName: string | null; email: string | null }) {
  const name = [consumer.firstName, consumer.lastName].filter(Boolean).join(' ').trim()
  return name || consumer.email || 'Cliente Avoqado'
}

async function resolveVenue(venueSlug: string) {
  const venue = await prisma.venue.findFirst({
    where: {
      slug: venueSlug,
      active: true,
      status: { notIn: [VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED] },
    },
    select: { id: true, slug: true, name: true },
  })
  if (!venue) throw new NotFoundError('Negocio no encontrado')
  return venue
}

async function previewDepositRequirement(venueId: string, input: ConsumerReservationInput, settings: any) {
  if (!settings.deposits?.enabled || settings.deposits.mode === 'none') {
    return { required: false, amount: null as any }
  }

  if (settings.deposits.mode === 'card_hold') {
    throw new BadRequestError('El modo card_hold aun no esta soportado para reservas en la app')
  }

  let servicePrice: number | null = null
  if (input.productId) {
    const product = await prisma.product.findFirst({
      where: { id: input.productId, venueId, active: true },
      select: { price: true },
    })
    servicePrice = product?.price ? Number(product.price) : null
  }

  return reservationService.calculateDepositAmount(settings.deposits, input.partySize ?? 1, servicePrice)
}

function getStripeChargeBounds() {
  return {
    min: Number(process.env.STRIPE_MIN_CHARGE_MXN_CENTS ?? 1000),
    max: Number(process.env.STRIPE_MAX_CHARGE_MXN_CENTS ?? 5000000),
  }
}

function buildConsumerPaymentReturnUrl(path: 'success' | 'cancelled', venueSlug: string, reservationId: string) {
  const baseUrl = (process.env.CONSUMER_APP_RETURN_URL || 'avoqado://payment-result').replace(/\/$/, '')
  const params = new URLSearchParams({
    payment: path,
    venueSlug,
    reservationId,
  })
  const checkoutSessionParam = path === 'success' ? '&session_id={CHECKOUT_SESSION_ID}' : ''
  return `${baseUrl}?${params.toString()}${checkoutSessionParam}`
}

async function createReservationDepositCheckout(
  venue: { id: string; slug: string; name: string },
  reservation: {
    id: string
    confirmationCode: string
    guestEmail: string | null
    depositAmount: any
    depositExpiresAt: Date | null
    idempotencyKey?: string | null
    /** La sesión vigente al revisar el estado (null si nunca hubo): la escritura sólo pasa si sigue siendo ésa. */
    checkoutSessionId?: string | null
  },
  idempotencyKey?: string,
) {
  const stripeMerchant = await resolveActiveStripeMerchant(venue.id)
  if (!stripeMerchant) {
    throw new BadRequestError('Este negocio aun no tiene pagos en linea configurados')
  }

  const stripeAmount = toStripeAmount(reservation.depositAmount)
  const bounds = getStripeChargeBounds()
  if (stripeAmount < bounds.min) {
    throw new BadRequestError('El deposito es menor al minimo permitido por Stripe')
  }
  if (stripeAmount > bounds.max) {
    throw new BadRequestError('El deposito excede el maximo permitido por transaccion')
  }

  const vatRateBps = await getVatRateBps()
  const applicationFeeAmount = calculateApplicationFeeWithVAT(stripeAmount, stripeMerchant.platformFeeBps, vatRateBps)
  const provider = getProvider(stripeMerchant)
  const expiresAt =
    reservation.depositExpiresAt && reservation.depositExpiresAt > new Date()
      ? reservation.depositExpiresAt
      : new Date(Date.now() + 30 * 60_000)
  const session = await provider.createCheckoutSession(stripeMerchant, {
    amount: stripeAmount,
    currency: 'mxn',
    applicationFeeAmount,
    successUrl: buildConsumerPaymentReturnUrl('success', venue.slug, reservation.id),
    cancelUrl: buildConsumerPaymentReturnUrl('cancelled', venue.slug, reservation.id),
    expiresAt,
    customerEmail: reservation.guestEmail ?? undefined,
    metadata: {
      type: 'reservation_deposit',
      source: 'consumer_app',
      reservationId: reservation.id,
      venueId: venue.id,
      confirmationCode: reservation.confirmationCode,
    },
    description: `Reserva ${venue.name}`,
    statementDescriptorSuffix: 'RESERVA',
    idempotencyKey: idempotencyKey ?? reservation.idempotencyKey ?? `reservation:${reservation.id}:deposit:v1`,
    paymentMethodTypes: ['card'],
  })

  // D20 0b: la revisión del estado se hizo ANTES de crear la sesión; en medio, el enlace anterior pudo cobrarse. Se escribe sólo si
  // la reserva sigue con la MISMA sesión, viva y con un depósito que se puede pagar; si no, se vence el enlace nuevo.
  const instalado = await prisma.reservation.updateMany({
    where: {
      id: reservation.id,
      checkoutSessionId: reservation.checkoutSessionId ?? null,
      depositRequestedAt: null,
      status: { not: ReservationStatus.CANCELLED },
      OR: [{ depositStatus: null }, { depositStatus: { in: ['PENDING', 'EXPIRED', 'CARD_HOLD'] } }],
    },
    data: {
      checkoutSessionId: session.id,
      depositStatus: 'PENDING',
      depositExpiresAt: session.expiresAt,
      // Pin the connected account that processed this charge so refunds
      // and reconciliation route through the same merchant later. Required
      // by Stripe (refunds must originate from the capturing account).
      ecommerceMerchantId: stripeMerchant.id,
    },
  })
  // Dos toques a la vez con la misma llave reciben de Stripe la MISMA sesión: si la otra petición ya la instaló, es la vigente y
  // no se vence (Codex 0-r2 #4).
  const yaInstalada =
    instalado.count === 1 ||
    (await prisma.reservation.findFirst({ where: { id: reservation.id, venueId: venue.id }, select: { checkoutSessionId: true } }))
      ?.checkoutSessionId === session.id
  if (!yaInstalada) {
    await provider.expireAuthorizationCheckout(stripeMerchant, session.id).catch(err =>
      logger.warn('[RESERVATION DEPOSIT] No se pudo vencer el enlace que ya no aplica', {
        reservationId: reservation.id,
        err: (err as Error)?.message,
      }),
    )
    throw new ConflictError('El depósito de esta reserva cambió mientras se preparaba el pago. Vuelve a abrir tu reserva.')
  }

  return {
    checkoutUrl: session.url,
    reservationId: reservation.id,
    confirmationCode: reservation.confirmationCode,
    depositAmount: Number(reservation.depositAmount),
  }
}

/**
 * Fase 0.B: un Customer que el venue desactivó no se vincula ni se usa desde la app de
 * consumidor, en ninguna de las tres ramas. No se crea un duplicado (chocaría con los
 * índices únicos por venue) ni se degrada a invitado: reactivar es decisión del venue.
 * `=== false` a propósito: `active` es @default(true); un registro sin el campo no es inactivo.
 */
function assertCustomerActive(customer: { active?: boolean | null } | null | undefined) {
  if (customer && customer.active === false) {
    throw new UnauthorizedError('Esta cuenta está desactivada en este negocio', 'CUSTOMER_INACTIVE')
  }
}

export async function ensureVenueCustomer(tx: TxConReintento, venueId: string, consumerId: string) {
  const consumer = await tx.consumer.findUnique({
    where: { id: consumerId },
    select: { id: true, email: true, phone: true, firstName: true, lastName: true, active: true },
  })
  if (!consumer || !consumer.active) throw new BadRequestError('Cuenta de consumidor no disponible')

  const existingByConsumer = await tx.customer.findFirst({
    where: { venueId, consumerId },
  })
  assertCustomerActive(existingByConsumer)
  if (existingByConsumer) return { consumer, customer: existingByConsumer }

  const existingByEmail = consumer.email
    ? await tx.customer.findUnique({
        where: { venueId_email: { venueId, email: consumer.email } },
      })
    : null
  assertCustomerActive(existingByEmail)

  if (existingByEmail) {
    const customer = await tx.customer.update({
      where: { id: existingByEmail.id },
      data: {
        consumerId,
        ...(consumer.firstName && !existingByEmail.firstName ? { firstName: consumer.firstName } : {}),
        ...(consumer.lastName && !existingByEmail.lastName ? { lastName: consumer.lastName } : {}),
        ...(consumer.phone && !existingByEmail.phone ? { phone: consumer.phone } : {}),
      },
    })
    return { consumer, customer }
  }

  const existingByPhone = consumer.phone
    ? await tx.customer.findUnique({
        where: { venueId_phone: { venueId, phone: consumer.phone } },
      })
    : null
  assertCustomerActive(existingByPhone)

  if (existingByPhone) {
    const customer = await tx.customer.update({
      where: { id: existingByPhone.id },
      data: {
        consumerId,
        ...(consumer.email && !existingByPhone.email ? { email: consumer.email } : {}),
        ...(consumer.firstName && !existingByPhone.firstName ? { firstName: consumer.firstName } : {}),
        ...(consumer.lastName && !existingByPhone.lastName ? { lastName: consumer.lastName } : {}),
      },
    })
    return { consumer, customer }
  }

  const customer = await tx.customer.create({
    data: {
      venueId,
      consumerId,
      email: consumer.email,
      phone: consumer.phone,
      firstName: consumer.firstName,
      lastName: consumer.lastName,
      provider: 'EMAIL',
    },
  })

  return { consumer, customer }
}

/**
 * Fase 1 — envoltorio transaccional del vínculo Consumer→Customer.
 *
 * Abre una transacción CORTA: sólo Consumer + Customer + activación. Deliberadamente NO
 * envuelve `createReservationForConsumer` entero — ése abre después sus propias transacciones
 * serializables y puede llamar a Stripe, y sostener una tx durante una llamada de red es lo
 * que agota el pool de conexiones.
 */
export async function ensureVenueCustomerActivated(venueId: string, consumerId: string) {
  return withDeadlockRetry(
    async tx => {
      const { consumer, customer } = await ensureVenueCustomer(tx, venueId, consumerId)
      const activation = await activateCustomerAccount(tx, { customerId: customer.id, venueId, origin: 'CONSUMER' })
      return { consumer, customer, approvalStatus: activation.approvalStatus }
    },
    { etiqueta: 'ensureVenueCustomerActivated' },
  )
}

export async function createReservationForConsumer(consumerId: string, venueSlug: string, input: ConsumerReservationInput) {
  const venue = await resolveVenue(venueSlug)
  const settings = await getReservationSettings(venue.id)

  if (!settings.publicBooking.enabled) {
    throw new BadRequestError('Las reservaciones en linea no estan habilitadas')
  }

  const normalizedProducts = normalizeBookedProductIds({ productId: input.productId, productIds: input.productIds })
  if (normalizedProducts.productIds.length > 1) {
    throw new BadRequestError('La app de consumidor admite un solo servicio por reservación')
  }
  const appointmentHold = input.holdId ? await fastFailLiveHold({ venueId: venue.id, holdId: input.holdId }) : null
  if (appointmentHold && (input.classSessionId || normalizedProducts.productIds.length !== 1)) {
    throw new BadRequestError('holdId solo es válido para reservaciones de cita con un servicio')
  }

  if (!input.classSessionId && input.staffId && settings.publicBooking.showStaffPicker !== true && !appointmentHold) {
    throw new BadRequestError('La selección de profesionista no está habilitada para este negocio')
  }

  const { consumer, customer } = await ensureVenueCustomerActivated(venue.id, consumerId)
  const guestName = input.guestName ?? displayName(consumer)
  const guestEmail = input.guestEmail ?? consumer.email ?? undefined
  const guestPhone = input.guestPhone ?? consumer.phone ?? undefined

  if (settings.publicBooking.requirePhone && !guestPhone) {
    throw new BadRequestError('Agrega un telefono a tu perfil para reservar este negocio')
  }
  if (settings.publicBooking.requireEmail && !guestEmail) {
    throw new BadRequestError('Agrega un correo a tu perfil para reservar este negocio')
  }

  if (input.classSessionId) {
    // D679 (C3) · pagando con un Ilimitado, la reserva va a nombre y contacto de la titular, nunca de lo que escribió.
    const titular = input.creditItemBalanceId
      ? await titularDelPase(prisma, { venueId: venue.id, sessionCustomerId: customer.id, balanceIds: [input.creditItemBalanceId] })
      : null
    const reservation = await createClassReservationForConsumer(
      venue.id,
      {
        classSessionId: input.classSessionId,
        ...(titular
          ? { guestName: titular.guestName, guestPhone: titular.guestPhone, guestEmail: titular.guestEmail ?? undefined }
          : { guestName, guestPhone: guestPhone ?? '', guestEmail }),
        partySize: input.partySize,
        spotIds: input.spotIds,
        specialRequests: input.specialRequests,
        creditItemBalanceId: input.creditItemBalanceId,
        customerId: customer.id,
      },
      settings,
    )

    return {
      confirmationCode: reservation.confirmationCode,
      cancelSecret: reservation.cancelSecret,
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      status: reservation.status,
      depositRequired: false,
      depositAmount: null,
      creditRedeemed: reservation.creditRedeemed || false,
      creditsUsed: reservation.creditsUsed || 0,
    }
  }

  if (!input.startsAt || !input.endsAt || !input.duration) {
    throw new BadRequestError('startsAt, endsAt y duration son requeridos')
  }

  const depositPreview = await previewDepositRequirement(venue.id, { ...input, productId: normalizedProducts.leadProductId }, settings)
  const stripeMerchant = depositPreview.required ? await resolveActiveStripeMerchant(venue.id) : null

  if (depositPreview.required && !stripeMerchant) {
    throw new BadRequestError('Este negocio aun no tiene pagos en linea configurados')
  }

  if (depositPreview.required && depositPreview.amount) {
    const stripeAmount = toStripeAmount(depositPreview.amount)
    const bounds = getStripeChargeBounds()
    if (stripeAmount < bounds.min) {
      throw new BadRequestError('El deposito es menor al minimo permitido por Stripe')
    }
    if (stripeAmount > bounds.max) {
      throw new BadRequestError('El deposito excede el maximo permitido por transaccion')
    }
  }

  const reservation = await reservationService.createReservation(
    venue.id,
    {
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      duration: input.duration,
      channel: ReservationChannel.APP,
      customerId: customer.id,
      guestName,
      guestPhone,
      guestEmail,
      partySize: input.partySize,
      productId: normalizedProducts.leadProductId,
      productIds: normalizedProducts.productIdsWasProvided ? normalizedProducts.productIds : undefined,
      modifierSelections: input.modifierSelections,
      assignedStaffId: input.staffId,
      specialRequests: input.specialRequests,
    },
    {
      writeOrigin: 'CONSUMER',
      ...(input.windowSemantics === 'base' ? { windowSemantics: input.windowSemantics } : {}),
      ...(appointmentHold ? { appointmentHoldId: appointmentHold.id } : {}),
    },
  )

  let checkoutUrl: string | null = null
  if (reservation.depositAmount && stripeMerchant) {
    const checkout = await createReservationDepositCheckout(venue, reservation)
    checkoutUrl = checkout.checkoutUrl
  }

  return {
    confirmationCode: reservation.confirmationCode,
    cancelSecret: reservation.cancelSecret,
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    status: reservation.status,
    depositRequired: !!reservation.depositAmount,
    depositAmount: reservation.depositAmount ? Number(reservation.depositAmount) : null,
    checkoutUrl,
  }
}

export async function getConsumerReservations(consumerId: string) {
  const customers = await prisma.customer.findMany({
    where: { consumerId },
    select: { id: true },
  })
  const customerIds = customers.map(customer => customer.id)
  if (customerIds.length === 0) {
    return { upcoming: [], past: [] }
  }

  const now = new Date()
  const [upcoming, past] = await Promise.all([
    prisma.reservation.findMany({
      where: {
        customerId: { in: customerIds },
        startsAt: { gte: now },
        status: { in: ['PENDING', 'CONFIRMED'] },
      },
      select: reservationSelect,
      orderBy: { startsAt: 'asc' },
      take: 50,
    }),
    prisma.reservation.findMany({
      where: {
        customerId: { in: customerIds },
        startsAt: { lt: now },
      },
      select: reservationSelect,
      orderBy: { startsAt: 'desc' },
      take: 50,
    }),
  ])

  return { upcoming, past }
}

export async function createDepositCheckoutForConsumer(consumerId: string, venueSlug: string, cancelSecret: string) {
  const venue = await resolveVenue(venueSlug)
  const customers = await prisma.customer.findMany({
    where: { consumerId, venueId: venue.id },
    select: { id: true },
  })
  const customerIds = customers.map(customer => customer.id)

  if (customerIds.length === 0) {
    throw new NotFoundError('Reserva no encontrada')
  }

  const reservation = await prisma.reservation.findFirst({
    where: {
      venueId: venue.id,
      cancelSecret,
      customerId: { in: customerIds },
    },
    select: {
      id: true,
      confirmationCode: true,
      status: true,
      guestEmail: true,
      depositAmount: true,
      depositStatus: true,
      depositExpiresAt: true,
      depositRequestedAt: true,
      checkoutSessionId: true,
      cobroAceptado: true,
    },
  })

  if (!reservation) {
    throw new NotFoundError('Reserva no encontrada')
  }
  if (reservation.status === 'CANCELLED') {
    throw new BadRequestError('Esta reserva ya fue cancelada')
  }
  if (!reservation.depositAmount) {
    throw new BadRequestError('Esta reserva no requiere deposito')
  }
  if (reservation.depositStatus === 'PAID') {
    throw new BadRequestError('El deposito de esta reserva ya fue pagado')
  }
  if (['REFUNDED', 'FORFEITED', 'DISPUTED'].includes(reservation.depositStatus ?? '')) {
    throw new BadRequestError('El deposito de esta reserva no se puede pagar desde la app')
  }
  // hz:0e9fdf20:D1: el anticipo que pidió el personal tiene UNA liga, la del negocio, y no lleva plazo; la app abriría otra con plazo.
  if (reservation.depositRequestedAt) {
    throw new BadRequestError('El anticipo de esta reserva se paga con la liga que te manda el negocio, no desde la app')
  }
  // hz:cf6cbc51:D1 (compatibilidad r3 #2): una cita de la página con saldo para el local (`cobroAceptado` sin anticipo en línea)
  // guarda TODO lo que se paga al llegar en `depositAmount`, también servicios que nunca se cobran en línea. La app vieja lo
  // cobraría completo. Una reserva sin `cobroAceptado` (antes de D1, o de la propia app) sigue como siempre: si el negocio
  // conecta pagos después, se puede pagar (D20 0b).
  if (reservation.depositStatus == null && reservation.cobroAceptado != null) {
    throw new BadRequestError('Esta reserva se paga en el negocio, no desde la app')
  }

  return createReservationDepositCheckout(venue, reservation, `reservation:${reservation.id}:deposit:retry:${Date.now()}`)
}

export async function finalizeDepositCheckoutForConsumer(consumerId: string, sessionId: string) {
  const reservation = await prisma.reservation.findFirst({
    where: {
      checkoutSessionId: sessionId,
      customer: { consumerId },
    },
    select: {
      id: true,
      venueId: true,
      confirmationCode: true,
      cancelSecret: true,
      status: true,
      depositStatus: true,
      checkoutSessionId: true,
      ecommerceMerchantId: true,
      venue: { select: { slug: true } },
    },
  })

  if (!reservation) {
    throw new NotFoundError('Reserva no encontrada')
  }

  // Resolve the SAME connected account that minted the checkout. Falling
  // back to "latest active" here would break refunds + status polls for
  // venues that swapped Stripe accounts between checkout-mint and return.
  const stripeMerchant = reservation.ecommerceMerchantId
    ? await prisma.ecommerceMerchant.findFirst({
        where: { id: reservation.ecommerceMerchantId, active: true, provider: { code: 'STRIPE_CONNECT', active: true } },
        include: { provider: true },
      })
    : await resolveActiveStripeMerchant(reservation.venueId, { paraLeerUnCobroYaHecho: true })
  if (!stripeMerchant) {
    throw new BadRequestError('Este negocio aun no tiene pagos en linea configurados')
  }

  const provider = getProvider(stripeMerchant)
  const paymentStatus = await provider.getPaymentStatus(stripeMerchant, sessionId)

  // D20 0b: sólo un depósito PENDIENTE o VENCIDO de ESTA sesión pasa a pagado (antes, cualquiera que no fuera PAID: también uno
  // devuelto o retenido), y una reserva cancelada por una persona no se re-confirma (`registrarCobroDelDeposito`).
  if (paymentStatus.status === 'PAID' && reservation.depositStatus !== 'PAID') {
    const desenlace = await prisma.$transaction(tx =>
      registrarCobroDelDeposito(tx, {
        reservationId: reservation.id,
        checkoutSessionId: sessionId,
        paymentIntentId: paymentStatus.paymentIntentId ?? null,
        paidAt: paymentStatus.paidAt ?? new Date(),
        desde: ['PENDING', 'EXPIRED'],
      }),
    )
    if (desenlace === 'COBRADA_EN_CANCELADA') {
      await devolverCobroDeReservaCancelada({ reservationId: reservation.id, venueId: reservation.venueId, checkoutSessionId: sessionId })
    }
  }

  const latest = await prisma.reservation.findUnique({
    where: { id: reservation.id },
    select: {
      confirmationCode: true,
      cancelSecret: true,
      status: true,
      depositStatus: true,
      venue: { select: { slug: true } },
    },
  })

  // D20 0b: la app sólo mira el depósito; con «pagado» diría «Tu reserva quedó confirmada» de una reserva cancelada (Codex 0-r1
  // #13). Se contesta la verdad: está cancelada y el depósito se devuelve.
  if (paymentStatus.status === 'PAID' && latest?.status === 'CANCELLED') {
    throw new ConflictError(
      'Esta reserva ya estaba cancelada cuando se completó el pago: el negocio te devuelve el depósito.',
      'RESERVATION_CANCELLED_DEPOSIT_REFUND',
    )
  }

  return {
    confirmationCode: latest?.confirmationCode ?? reservation.confirmationCode,
    cancelSecret: latest?.cancelSecret ?? reservation.cancelSecret,
    venueSlug: latest?.venue.slug ?? reservation.venue.slug,
    status: latest?.status ?? reservation.status,
    depositStatus: latest?.depositStatus ?? reservation.depositStatus,
    paymentStatus: paymentStatus.status,
  }
}

const reservationSelect = {
  confirmationCode: true,
  cancelSecret: true,
  status: true,
  startsAt: true,
  endsAt: true,
  duration: true,
  partySize: true,
  spotIds: true,
  guestName: true,
  specialRequests: true,
  depositAmount: true,
  depositStatus: true,
  venue: { select: { name: true, slug: true, logo: true, timezone: true } },
  product: { select: { id: true, name: true, price: true, type: true } },
} as const

async function createClassReservationForConsumer(
  venueId: string,
  body: {
    classSessionId: string
    /** `null` sólo con un Ilimitado cuya titular no tiene ese dato en su ficha (D679). */
    guestName: string | null
    guestPhone: string | null
    guestEmail?: string
    partySize?: number
    spotIds?: string[]
    specialRequests?: string
    creditItemBalanceId?: string
    customerId: string
  },
  moduleConfig: any,
) {
  const requestedSpotIds = body.spotIds ?? []
  const requestedPartySize = requestedSpotIds.length > 0 ? requestedSpotIds.length : (body.partySize ?? 1)
  const onlinePercent = moduleConfig?.scheduling?.onlineCapacityPercent ?? 100
  const autoConfirm = moduleConfig?.scheduling?.autoConfirm ?? true
  const initialStatus: ReservationStatus = autoConfirm ? 'CONFIRMED' : 'PENDING'

  return withSerializableRetry(
    async tx => {
      // Fase 1: el gate va primero, dentro de la MISMA tx que aparta el lugar. Las clases no
      // pasan por `createReservation` (tienen su propia transacción con lock de la sesión),
      // así que necesitan su propia llamada — el gate del servicio de citas no las cubre.
      await assertCustomerCanCreateReservation(tx, { customerId: body.customerId, venueId })

      const sessions = await tx.$queryRaw<
        { id: string; productId: string; startsAt: Date; endsAt: Date; duration: number; capacity: number; status: string }[]
      >`
      SELECT id, "productId", "startsAt", "endsAt", duration, capacity, status
      FROM "ClassSession"
      WHERE id = ${body.classSessionId}
        AND "venueId" = ${venueId}
      FOR UPDATE
    `
      if (sessions.length === 0) throw new NotFoundError('Sesion de clase no encontrada')

      const session = sessions[0]
      if (session.status !== 'SCHEDULED') {
        throw new BadRequestError('Esta sesion de clase ya no acepta reservaciones')
      }
      await exigirClaseAbierta(tx, venueId, session)

      const product = await tx.product.findFirst({
        where: { id: session.productId, venueId },
        select: { type: true, active: true, layoutConfig: true, requireCreditForBooking: true },
      })
      if (!product || product.type !== 'CLASS') throw new BadRequestError('El producto asociado no es una clase valida')
      if (!product.active) throw new BadRequestError('Este servicio ya no esta disponible')
      if (product.requireCreditForBooking && !body.creditItemBalanceId) {
        throw new BadRequestError('Este servicio requiere un credito para reservar. Compra un paquete de creditos primero.')
      }

      const enrolledResult = await tx.$queryRaw<{ total: bigint }[]>`
      SELECT COALESCE(SUM("partySize"), 0) as total
      FROM "Reservation"
      WHERE "classSessionId" = ${body.classSessionId}
        AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
    `
      const enrolled = Number(enrolledResult[0].total)
      const effectiveCapacity = Math.floor((session.capacity * onlinePercent) / 100)

      if (enrolled + requestedPartySize > effectiveCapacity) {
        throw new ConflictError(
          `No hay suficientes lugares disponibles. Disponibles: ${effectiveCapacity - enrolled}, solicitados: ${requestedPartySize}`,
        )
      }

      if (requestedSpotIds.length > 0 && product.layoutConfig) {
        const layout = product.layoutConfig as { spots?: { id: string; enabled: boolean }[] }
        const validSpotIds = new Set((layout.spots ?? []).filter(s => s.enabled).map(s => s.id))

        for (const spotId of requestedSpotIds) {
          if (!validSpotIds.has(spotId)) throw new BadRequestError(`Lugar "${spotId}" no es valido`)
        }

        const takenReservations = await tx.reservation.findMany({
          where: {
            classSessionId: body.classSessionId,
            status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
            spotIds: { hasSome: requestedSpotIds },
          },
          select: { spotIds: true },
        })
        if (takenReservations.length > 0) {
          const takenIds = takenReservations.flatMap(r => r.spotIds).filter(id => requestedSpotIds.includes(id))
          throw new ConflictError(`Los lugares ${takenIds.join(', ')} ya estan reservados`)
        }
      }

      const confirmationCode = reservationService.generateConfirmationCode()
      const existing = await tx.reservation.findUnique({
        where: { venueId_confirmationCode: { venueId, confirmationCode } },
        select: { id: true },
      })
      const finalCode = existing ? reservationService.generateConfirmationCode() : confirmationCode

      const reservation = await tx.reservation.create({
        data: {
          venueId,
          confirmationCode: finalCode,
          classSessionId: body.classSessionId,
          productId: session.productId,
          startsAt: session.startsAt,
          endsAt: session.endsAt,
          // Clase: sin buffer post-servicio, el bloque coincide con la sesión.
          blockedEndsAt: session.endsAt,
          duration: session.duration,
          status: initialStatus,
          channel: ReservationChannel.APP,
          customerId: body.customerId,
          guestName: body.guestName,
          guestPhone: body.guestPhone,
          guestEmail: body.guestEmail ?? null,
          partySize: requestedPartySize,
          spotIds: requestedSpotIds,
          specialRequests: body.specialRequests ?? null,
          confirmedAt: autoConfirm ? new Date() : null,
          statusLog: [{ status: initialStatus, at: new Date().toISOString(), by: null }],
        },
      })

      let creditRedeemed = false
      let creditsUsed = 0
      if (body.creditItemBalanceId) {
        // Mismo canje que el widget (D679): la dueña de los créditos es la clienta de esta cuenta.
        await redeemCreditsForReservation(tx, {
          venueId,
          reservationId: reservation.id,
          confirmationCode: reservation.confirmationCode,
          balanceIds: [body.creditItemBalanceId],
          creditsPerBalance: requestedPartySize,
          customerId: body.customerId,
          expectedProductIds: [session.productId],
          contexto: 'CLASE',
        })
        creditRedeemed = true
        creditsUsed = requestedPartySize
      }

      logger.info(
        `✅ [CONSUMER CLASS BOOKING] Created ${reservation.confirmationCode} | venue=${venueId} session=${body.classSessionId} party=${requestedPartySize}`,
      )

      return { ...reservation, creditRedeemed, creditsUsed }
    },
    { reintentarInterbloqueo: true, etiqueta: 'createClassReservationForConsumer' },
  )
}
