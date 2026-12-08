/**
 * hz:ea4f509b:D7 — Abrir la cita por pagar del alta pública. Una cita con anticipo en línea sólo existe pagada: aquí no se inserta la
 * `Reservation`. Un ensayo de `createReservation` (que se deshace) pasa todas sus revisiones y dice el bloque que guardaría; el
 * apartado de horario se alarga hasta el fin de ese bloque y hasta la liga + 15 min; se guarda la cita por pagar (`ReservationCheckout`
 * ESPERANDO_PAGO) y se abre la liga de Stripe. La cita nace cuando Stripe confirma el pago (`crearCitaPagada`).
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { withSerializableRetry } from '@/utils/serializableRetry'
import {
  createReservation,
  generateConfirmationCode,
  minutosParaPagarElAnticipo,
  type BloqueAceptado,
  type CreateReservationInput,
} from '@/services/dashboard/reservation.dashboard.service'
import { lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { countAppointmentOccupancy, effectiveAppointmentPacing } from '@/services/dashboard/reservationAvailability.service'
import { getReservationSettings, isStaffAware } from '@/services/dashboard/reservationSettings.service'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '@/services/payments/providers/money'
import { getProvider } from '@/services/payments/provider-registry'
import type { EcommerceMerchantWithProvider } from '@/services/payments/providers/provider.interface'
import { getVatRateBps } from '@/services/superadmin/platformSettings.service'
import { choqueConApartadoDePago, noEsDeUnaCitaPorPagar } from '@/services/reservation/apartadosDePago'
import { invalidHold, mintNormalAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { solicitudAJson, type SolicitudDeCita } from '@/services/reservation/citaPorPagar.tipos'
import { normalizeBookedProductIds } from '@/services/reservation/resolveAppointmentWindow'
import { buildReservationCheckoutReturnUrls } from '@/services/reservation/reservationReturnUrl'

/** El apartado dura lo que la liga y 15 min más: la clienta que paga en el último minuto no pierde su horario mientras llega el aviso. */
const MARGEN_DEL_APARTADO_MS = 15 * 60_000

/** La señal del ensayo: `createReservation` pasó todas sus revisiones. Se lanza DENTRO de su transacción para que se deshaga. */
class EnsayoTerminado extends Error {
  constructor(
    readonly bloque: BloqueAceptado,
    readonly confirmationCode: string,
  ) {
    super('Ensayo del alta terminado')
  }
}

/** A12: los extras del ensayo no cuestan lo que cotizó el cobro (la dueña cambió un precio en medio). El alta contesta el 409 de hoy. */
export class ExtrasCambiaron extends Error {
  constructor() {
    super('Los extras de la cita cambiaron de precio después de cotizar el cobro')
  }
}

export interface AbrirCitaPorPagar {
  venue: { id: string; slug: string; website: string | null }
  data: CreateReservationInput
  contexto: SolicitudDeCita['contexto']
  holdId: string | null
  /** Identidad de la sesión pública (`undefined` = invitada). Sólo la usa el apartado que se pide aquí. */
  customerId: string | undefined
  fingerprint: string | null
  merchant: EcommerceMerchantWithProvider & { id: string; platformFeeBps: number }
  depositAmount: Prisma.Decimal
  /** Lo que sumaron los extras en la cotización del cobro (A12). */
  extrasCotizados: Prisma.Decimal
  requestedSuccessUrl?: string
  requestedCancelUrl?: string
  customerEmail?: string
  description: string
}

export async function abrirCitaPorPagar(a: AbrirCitaPorPagar): Promise<{
  checkout: { id: string; reservationId: string; confirmationCode: string; cancelSecret: string }
  checkoutUrl: string
  bloque: BloqueAceptado
}> {
  const venueId = a.venue.id

  // 0. Sin apartado (la página vieja /book, o el WIDGET tras fallar al pedirlo), se pide uno como el de la página: su propia
  // transacción y 10 min. Si el proceso muere después, vence solo, como uno abandonado.
  const holdId =
    a.holdId ??
    (
      await mintNormalAppointmentHold({
        venueId,
        startsAt: a.data.startsAt,
        endsAt: a.data.endsAt,
        productIds: normalizeBookedProductIds({ productId: a.data.productId, productIds: a.data.productIds }).productIds,
        partySize: a.data.partySize,
        fingerprint: a.fingerprint,
        staffId: a.data.assignedStaffId,
        modifierSelections: a.data.modifierSelections,
        windowSemantics: a.contexto.windowSemantics,
        customerId: a.customerId ?? null,
      })
    ).id

  let guardada: Awaited<ReturnType<typeof guardarCitaPorPagar>>
  try {
    guardada = await guardarCitaPorPagar(a, holdId)
  } catch (error) {
    // El apartado que se pidió aquí es de esta petición: si la cita por pagar no se guardó, se suelta, o el reintento de la página
    // lo vería ocupado 10 min. El de la página no se toca (lo reusa al reintentar).
    if (a.holdId === null) {
      await prisma.slotHold
        .deleteMany({ where: { id: holdId, venueId, ...noEsDeUnaCitaPorPagar } })
        .catch(e => logger.warn(`⚠️ [CITA POR PAGAR] No se pudo soltar el apartado ${holdId}`, { venueId, error: e }))
    }
    throw error
  }
  const { checkout, bloque, ligaVence, successUrl, cancelUrl } = guardada

  // 5. La liga de Stripe, con la llave de esta cita por pagar (un reintento da la misma sesión).
  const amount = toStripeAmount(a.depositAmount)
  const provider = getProvider(a.merchant)
  const sesion = await provider.createCheckoutSession(a.merchant, {
    amount,
    currency: 'mxn',
    applicationFeeAmount: calculateApplicationFeeWithVAT(amount, a.merchant.platformFeeBps, await getVatRateBps()),
    successUrl,
    cancelUrl,
    expiresAt: ligaVence,
    customerEmail: a.customerEmail,
    metadata: {
      type: 'reservation_checkout',
      reservationCheckoutId: checkout.id,
      reservationId: checkout.reservationId,
      venueId,
      confirmationCode: checkout.confirmationCode,
    },
    description: a.description,
    statementDescriptorSuffix: 'RESERVA',
    idempotencyKey: `reservation-checkout:${checkout.id}:v1`,
    paymentMethodTypes: ['card'],
  })

  // 6. Instalar la liga sólo si la cita por pagar sigue esperando (la clienta pudo cancelarla en ese instante).
  const instalada = await prisma.reservationCheckout.updateMany({
    where: { id: checkout.id, venueId, status: 'ESPERANDO_PAGO', OR: [{ checkoutSessionId: null }, { checkoutSessionId: sesion.id }] },
    data: { checkoutSessionId: sesion.id },
  })
  if (instalada.count === 0) {
    await provider
      .expireAuthorizationCheckout(a.merchant, sesion.id)
      .catch(error =>
        logger.warn(`⚠️ [CITA POR PAGAR] No se pudo vencer la liga ${sesion.id}`, { venueId, checkoutId: checkout.id, error }),
      )
    throw new ConflictError(
      'Se terminó el tiempo para pagar el anticipo y se liberó el horario. Vuelve a elegir tu horario.',
      'APPOINTMENT_DEPOSIT_EXPIRED',
    )
  }

  logger.info(`🕒 [CITA POR PAGAR] ${checkout.confirmationCode} espera su anticipo`, { venueId, checkoutId: checkout.id })
  return { checkout, checkoutUrl: sesion.url, bloque }
}

/** Pasos 1 a 4: la identidad, el ensayo, el importe de los extras y, bajo los candados, el apartado alargado y la cita por pagar. */
async function guardarCitaPorPagar(a: AbrirCitaPorPagar, holdId: string) {
  const venueId = a.venue.id
  // 1-2. La identidad que tendrá la cita, y el ensayo del alta con ella.
  const ensayo = await ensayar(venueId, a, holdId, {
    id: cuid(),
    confirmationCode: generateConfirmationCode(),
    cancelSecret: randomUUID(),
  })
  const { bloque } = ensayo

  // A12: antes de apartar y de cobrar, los extras que guardaría la cita valen lo que se cotizó.
  const extras = bloque.extras.reduce((total, e) => total.add(new Prisma.Decimal(e.price).mul(e.quantity)), new Prisma.Decimal(0))
  if (!extras.equals(a.extrasCotizados)) throw new ExtrasCambiaron()

  // 3. La liga vence con la regla de hoy; el apartado, 15 min después.
  const ligaVence = new Date(Date.now() + minutosParaPagarElAnticipo(a.contexto.paymentPolicyOverride.deposits) * 60_000)
  const apartadoVence = new Date(ligaVence.getTime() + MARGEN_DEL_APARTADO_MS)
  const blockedEndsAt = new Date(bloque.blockedEndsAt)
  const { successUrl, cancelUrl } = buildReservationCheckoutReturnUrls({
    bookingPublicUrl: process.env.BOOKING_PUBLIC_URL || 'http://localhost:5174',
    venueSlug: a.venue.slug,
    venueWebsite: a.venue.website,
    requestedSuccessUrl: a.requestedSuccessUrl,
    requestedCancelUrl: a.requestedCancelUrl,
    reservationId: ensayo.reservationId,
  })

  // 4. Apartar, en el orden de candados del alta: primero la agenda del negocio, luego el apartado.
  const checkout = await withSerializableRetry(
    async tx => {
      await lockAppointmentVenue(tx, venueId)
      const [apartado] = await tx.$queryRaw<{ id: string; endsAt: Date; expiresAt: Date; tieneCitaPorPagar: boolean }[]>`
        SELECT id, "endsAt", "expiresAt",
               EXISTS (SELECT 1 FROM "ReservationCheckout" rc WHERE rc."holdId" = "SlotHold".id) AS "tieneCitaPorPagar"
        FROM "SlotHold"
        WHERE id = ${holdId} AND "venueId" = ${venueId}
        FOR UPDATE
      `
      const ahora = new Date()
      // Vencido, consumido por otra alta, o ya con su cita por pagar (un segundo POST con el mismo apartado): el 409 de hoy.
      if (!apartado || apartado.expiresAt.getTime() <= ahora.getTime() || apartado.tieneCitaPorPagar) throw invalidHold()
      // El ensayo ya soltó la agenda: el tramo que la preparación agrega al apartado se revisa otra vez, bajo el candado.
      if (blockedEndsAt.getTime() > apartado.endsAt.getTime()) {
        await assertTramoLibre(tx, {
          venueId,
          holdId,
          staffId: bloque.assignedStaffId,
          desde: apartado.endsAt,
          hasta: blockedEndsAt,
          ahora,
        })
      }
      await tx.slotHold.update({ where: { id: holdId }, data: { endsAt: blockedEndsAt, expiresAt: apartadoVence } })
      return tx.reservationCheckout.create({
        data: {
          venueId,
          reservationId: ensayo.reservationId,
          confirmationCode: ensayo.confirmationCode,
          cancelSecret: ensayo.cancelSecret,
          solicitud: solicitudAJson({ data: a.data, contexto: a.contexto }),
          bloqueAceptado: bloque as unknown as Prisma.InputJsonValue,
          holdId,
          depositAmount: a.depositAmount,
          ecommerceMerchantId: a.merchant.id,
          successUrl,
          cancelUrl,
          expiresAt: ligaVence,
        },
        select: { id: true, reservationId: true, confirmationCode: true, cancelSecret: true },
      })
    },
    { reintentarInterbloqueo: true, etiqueta: 'abrirCitaPorPagar' },
  )

  return { checkout, bloque, ligaVence, successUrl, cancelUrl }
}

/** Corre el alta de verdad con la identidad pre-generada y la deshace desde dentro. Cualquier otro error sale igual que hoy. */
async function ensayar(
  venueId: string,
  a: AbrirCitaPorPagar,
  holdId: string,
  identidad: { id: string; confirmationCode: string; cancelSecret: string },
): Promise<{ bloque: BloqueAceptado; reservationId: string; confirmationCode: string; cancelSecret: string }> {
  try {
    await createReservation(venueId, a.data, {
      writeOrigin: 'PUBLIC',
      paymentPolicyOverride: a.contexto.paymentPolicyOverride,
      cobroAceptado: a.contexto.cobroAceptado,
      ...(a.contexto.windowSemantics ? { windowSemantics: a.contexto.windowSemantics } : {}),
      appointmentHoldId: holdId,
      identidad,
      enLaMismaTransaccion: async (_tx, reserva, extras) => {
        throw new EnsayoTerminado(
          {
            finalEndsAt: reserva.endsAt.toISOString(),
            blockedEndsAt: reserva.blockedEndsAt.toISOString(),
            duration: reserva.duration,
            assignedStaffId: reserva.assignedStaffId ?? null,
            extras: extras.map(e => ({
              productId: e.productId,
              modifierId: e.modifierId,
              name: e.name,
              quantity: e.quantity,
              price: e.price.toString(),
            })),
          },
          // Si el código chocó con otra cita, el alta ya eligió otro: ése es el de la cita por pagar.
          reserva.confirmationCode,
        )
      },
    })
  } catch (error) {
    if (error instanceof EnsayoTerminado) {
      return {
        bloque: error.bloque,
        reservationId: identidad.id,
        confirmationCode: error.confirmationCode,
        cancelSecret: identidad.cancelSecret,
      }
    }
    throw error
  }
  // `createReservation` siempre corre el callback en su transacción: si regresó sin él, guardó una cita y algo cambió por dentro.
  throw new Error(`[CITA POR PAGAR] El ensayo del alta ${identidad.id} terminó sin pasar por su transacción: no se abre la cita por pagar`)
}

/**
 * A8: el tramo [desde, hasta) que la preparación agrega al apartado, contra CADA restricción que aplique, por separado: la
 * profesionista (sus citas vivas y los apartados de pago de otras citas por pagar) y el cupo global del negocio.
 */
async function assertTramoLibre(
  tx: Prisma.TransactionClient,
  t: { venueId: string; holdId: string; staffId: string | null; desde: Date; hasta: Date; ahora: Date },
): Promise<void> {
  const ocupado = () => new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
  if (t.staffId) {
    const cita = await tx.reservation.findFirst({
      where: {
        venueId: t.venueId,
        assignedStaffId: t.staffId,
        status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
        startsAt: { lt: t.hasta },
        blockedEndsAt: { gt: t.desde },
      },
      select: { id: true },
    })
    if (cita) throw ocupado()
    const conApartadoDePago = await choqueConApartadoDePago(tx, {
      venueId: t.venueId,
      staffId: t.staffId,
      startsAt: t.desde,
      blockedEndsAt: t.hasta,
      excluirHoldId: t.holdId,
      ahora: t.ahora,
    })
    if (conApartadoDePago) throw ocupado()
  }
  // El cupo global sólo si el negocio lo configuró (A8); con él, el mismo valor que aplica el alta pública.
  const settings = await getReservationSettings(t.venueId, tx)
  const configurado = settings.scheduling.pacingMaxPerSlot ?? null
  if (configurado !== null) {
    const cupo = isStaffAware(settings) ? configurado : effectiveAppointmentPacing(configurado)
    const { reservations, holds } = await countAppointmentOccupancy(tx, {
      venueId: t.venueId,
      startsAt: t.desde,
      endsAt: t.hasta,
      excludeHoldId: t.holdId,
      checkedAt: t.ahora,
    })
    if (reservations + holds >= cupo) throw ocupado()
  }
}
