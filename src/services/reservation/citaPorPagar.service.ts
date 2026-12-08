/**
 * hz:ea4f509b:D7 — Abrir la cita por pagar del alta pública. Una cita con anticipo en línea sólo existe pagada: aquí no se inserta la
 * `Reservation`. Un ensayo de `createReservation` (que se deshace) pasa todas sus revisiones y dice el bloque que guardaría; el
 * apartado de horario se alarga hasta el fin de ese bloque y hasta la liga + 15 min; se guarda la cita por pagar (`ReservationCheckout`
 * ESPERANDO_PAGO) y se abre la liga de Stripe. La cita nace cuando Stripe confirma el pago (`crearCitaPagada`).
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma, type ReservationCheckout } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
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
import { logAction } from '@/services/dashboard/activity-log.service'
import { porcentajeDeDevolucion } from '@/services/dashboard/creditPack.public.service'
import { choqueConApartadoDePago, noEsDeUnaCitaPorPagar } from '@/services/reservation/apartadosDePago'
import { invalidHold, mintNormalAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { crearCitaPagada, leerPagoDeLaCita } from '@/services/reservation/citaPagada.service'
import { bloqueDeJson, solicitudAJson, solicitudDeJson, type SolicitudDeCita } from '@/services/reservation/citaPorPagar.tipos'
import { enLaCitaAceptado } from '@/services/reservation/saldoEnLaCita'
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

// ── La página de la clienta (su liga, `cancelSecret`) mientras la cita no nace ──

/** La cita por pagar de la liga de la clienta, con el negocio que enseña su página. */
export async function buscarCitaPorPagar(venueSlug: string, cancelSecret: string) {
  return prisma.reservationCheckout.findFirst({
    where: { cancelSecret, venue: { slug: venueSlug } },
    include: { venue: { select: { name: true, slug: true, timezone: true } } },
  })
}

export type CitaPorPagarDeLaLiga = NonNullable<Awaited<ReturnType<typeof buscarCitaPorPagar>>>

/**
 * La respuesta del GET de la liga mientras la cita no nace: las MISMAS llaves y tipos que la de una reserva (la página publicada no
 * cambia), con lo que la clienta aceptó y quedó congelado (servicios, horario, profesionista, extras y anticipo). Esperando el pago:
 * PENDING/PENDING, `cancellation.allowed` siempre (abandonar una liga sin pagar no depende de la política de cancelación) y SIN
 * `reschedule` (la página sólo esconde «Cambiar horario» si falta). Vencida o cancelada: CANCELLED/EXPIRED.
 */
export async function fichaPendiente(
  c: ReservationCheckout,
  venue: { name: string; slug: string; timezone: string },
): Promise<Record<string, unknown>> {
  const { data, contexto } = solicitudDeJson(c.solicitud)
  const bloque = bloqueDeJson(c.bloqueAceptado)
  const espera = c.status === 'ESPERANDO_PAGO'
  const status = espera ? 'PENDING' : 'CANCELLED'
  const { productIds, leadProductId } = normalizeBookedProductIds({ productId: data.productId, productIds: data.productIds })
  const [productos, profesionista, settings] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: productIds }, venueId: c.venueId },
      select: { id: true, name: true, price: true, duration: true },
      take: productIds.length,
    }),
    bloque.assignedStaffId
      ? prisma.staff.findUnique({ where: { id: bloque.assignedStaffId }, select: { firstName: true, lastName: true } })
      : null,
    getReservationSettings(c.venueId),
  ])
  const porId = new Map(productos.map(p => [p.id, p] as const))
  const principal = leadProductId ? porId.get(leadProductId) : undefined
  // La misma cuenta y etiqueta que la vista previa de la reserva (`computeCancellationPreview`); sin canjes, no devuelve nada.
  const { percent, tardia } = porcentajeDeDevolucion(settings.cancellation, data.startsAt, new Date())
  const modo = settings.cancellation.creditRefundMode
  return {
    confirmationCode: c.confirmationCode,
    status,
    startsAt: data.startsAt,
    endsAt: new Date(bloque.finalEndsAt),
    duration: bloque.duration,
    partySize: data.partySize ?? 1,
    guestName: data.guestName ?? null,
    venue: { name: venue.name, slug: venue.slug, timezone: venue.timezone },
    product: principal ? { id: principal.id, name: principal.name, price: principal.price } : null,
    services: productIds
      .map(id => porId.get(id))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .map(p => ({ id: p.id, name: p.name, price: Number(p.price), duration: p.duration ?? null })),
    assignedStaff: profesionista ? { firstName: profesionista.firstName, lastName: profesionista.lastName } : null,
    table: null,
    specialRequests: data.specialRequests ?? null,
    depositAmount: c.depositAmount,
    depositStatus: espera ? 'PENDING' : 'EXPIRED',
    refundStatus: null,
    aPagarEnLaCita: enLaCitaAceptado(contexto.cobroAceptado, status),
    cancellation: {
      allowed: espera,
      reason: espera ? null : 'NOT_CANCELLABLE_STATUS',
      allowCustomerCancel: settings.cancellation.allowCustomerCancel,
      minHoursBeforeStart: settings.cancellation.minHoursBeforeStart,
      creditsUsed: 0,
      creditsRefundable: 0,
      refundPercent: percent,
      policyLabel: modo === 'TIME_BASED' ? (tardia ? 'TIME_BASED:late' : 'TIME_BASED:free') : modo,
    },
    modifiers: bloque.extras.map(e => ({
      id: e.modifierId,
      productId: e.productId,
      name: e.name,
      quantity: e.quantity,
      price: Number(e.price),
    })),
  }
}

/**
 * G3: la ficha que contesta el GET cuando vence su plazo antes de que la completa esté lista (base lenta). Las MISMAS llaves que
 * `fichaPendiente`, sólo con lo que la fila ya trae (sin leer la base): servicios, profesionista y política quedan vacíos o neutros;
 * la página sigue consultando y la siguiente lectura trae la completa.
 */
export function fichaMinima(c: ReservationCheckout, venue: { name: string; slug: string; timezone: string }): Record<string, unknown> {
  const { data, contexto } = solicitudDeJson(c.solicitud)
  const bloque = bloqueDeJson(c.bloqueAceptado)
  const espera = c.status === 'ESPERANDO_PAGO'
  const status = espera ? 'PENDING' : 'CANCELLED'
  return {
    confirmationCode: c.confirmationCode,
    status,
    startsAt: data.startsAt,
    endsAt: new Date(bloque.finalEndsAt),
    duration: bloque.duration,
    partySize: data.partySize ?? 1,
    guestName: data.guestName ?? null,
    venue: { name: venue.name, slug: venue.slug, timezone: venue.timezone },
    product: null,
    services: [],
    assignedStaff: null,
    table: null,
    specialRequests: data.specialRequests ?? null,
    depositAmount: c.depositAmount,
    depositStatus: espera ? 'PENDING' : 'EXPIRED',
    refundStatus: null,
    aPagarEnLaCita: enLaCitaAceptado(contexto.cobroAceptado, status),
    cancellation: {
      allowed: espera,
      reason: espera ? null : 'NOT_CANCELLABLE_STATUS',
      allowCustomerCancel: true,
      minHoursBeforeStart: null,
      creditsUsed: 0,
      creditsRefundable: 0,
      refundPercent: 0,
      policyLabel: '',
    },
    modifiers: bloque.extras.map(e => ({
      id: e.modifierId,
      productId: e.productId,
      name: e.name,
      quantity: e.quantity,
      price: Number(e.price),
    })),
  }
}

/** A9: el GET de la liga consulta Stripe a lo más cada 3 s (CAS sobre la marca de la última consulta). */
export async function tocaConsultarStripe(c: { id: string; venueId: string }): Promise<boolean> {
  const ahora = new Date()
  const { count } = await prisma.reservationCheckout.updateMany({
    where: {
      id: c.id,
      venueId: c.venueId,
      status: 'ESPERANDO_PAGO',
      OR: [{ lastStripeCheckAt: null }, { lastStripeCheckAt: { lte: new Date(ahora.getTime() - 3_000) } }],
    },
    data: { lastStripeCheckAt: ahora },
  })
  return count === 1
}

/**
 * A1: cierra la cita por pagar que sigue esperando el pago, con la MISMA condición con que se eligió (sin liga → `checkoutSessionId:
 * null`; por Stripe → esa liga), y sólo si ganó la transición borra su apartado, en la misma transacción. Candados: la agenda del
 * negocio primero, luego las filas (el orden de las demás escrituras de la cita por pagar).
 */
async function cerrarCitaPorPagar(
  checkoutId: string,
  estado: 'VENCIDA' | 'CANCELADA',
  condicion: { checkoutSessionId: string | null },
): Promise<boolean> {
  const fila = await prisma.reservationCheckout.findUnique({ where: { id: checkoutId }, select: { venueId: true, holdId: true } })
  if (!fila) return false
  return withSerializableRetry(
    async tx => {
      await lockAppointmentVenue(tx, fila.venueId)
      const { count } = await tx.reservationCheckout.updateMany({
        where: { id: checkoutId, venueId: fila.venueId, status: 'ESPERANDO_PAGO', ...condicion },
        data: { status: estado },
      })
      if (count === 0) return false
      if (fila.holdId) await tx.slotHold.deleteMany({ where: { id: fila.holdId, venueId: fila.venueId } })
      return true
    },
    { etiqueta: 'cerrarCitaPorPagar' },
  )
}

/**
 * La liga venció: ESPERANDO_PAGO → VENCIDA y se suelta su apartado. Quien llama pasa SIEMPRE la condición con que la eligió (A1): sin
 * liga → `checkoutSessionId: null`; por Stripe → esa liga exacta. Nunca «con cualquier liga».
 */
export async function vencerCitaPorPagar(checkoutId: string, condicion: { checkoutSessionId: string | null }): Promise<boolean> {
  return cerrarCitaPorPagar(checkoutId, 'VENCIDA', condicion)
}

export type DesenlaceDeCancelar =
  | { estado: 'CANCELADA' }
  | { estado: 'PAGADA'; reservationId: string; creadaAqui: boolean }
  | { estado: 'SIGUE_ABIERTA' }

/** Lo que quedó cuando otro camino ya la resolvió (el aviso, el barrido u otra cancelación). */
const segunLaFila = (f: { status: string; reservationId: string }): DesenlaceDeCancelar =>
  f.status === 'CREADA'
    ? { estado: 'PAGADA', reservationId: f.reservationId, creadaAqui: false }
    : f.status === 'ESPERANDO_PAGO'
      ? { estado: 'SIGUE_ABIERTA' }
      : { estado: 'CANCELADA' }

const PLAZO_DE_STRIPE_MS = 10_000

/**
 * Vence la liga en Stripe (plazo de 10 s; nunca lanza). `false` si falló o no se sabe cómo terminó: entonces se decide leyendo Stripe.
 * La usan cancelar y el barrido.
 */
export async function vencerLaLiga(fila: { id: string; venueId: string; ecommerceMerchantId: string }, sesion: string): Promise<boolean> {
  let reloj: NodeJS.Timeout | undefined
  try {
    const merchant = await prisma.ecommerceMerchant.findFirst({
      where: { id: fila.ecommerceMerchantId, venueId: fila.venueId },
      include: { provider: true },
    })
    if (!merchant) throw new NotFoundError('El comercio de la cita por pagar no existe')
    await Promise.race([
      getProvider(merchant).expireAuthorizationCheckout(merchant, sesion),
      new Promise((_, rechazar) => {
        reloj = setTimeout(() => rechazar(new Error('Stripe no contestó a tiempo')), PLAZO_DE_STRIPE_MS)
      }),
    ])
    return true
  } catch (error) {
    logger.warn('[CITA POR PAGAR] No se pudo vencer la liga; se lee Stripe', {
      venueId: fila.venueId,
      checkoutId: fila.id,
      err: (error as Error)?.message,
    })
    return false
  } finally {
    clearTimeout(reloj)
  }
}

/**
 * La clienta cancela desde su liga a medio pago (siempre se puede: todavía no hay cita). Se vence la liga en Stripe y la cita por
 * pagar queda CANCELADA, con su apartado borrado. Si vencerla falla o no se sabe, se lee Stripe: vencida → CANCELADA; abierta o sin
 * respuesta → SIGUE_ABIERTA (la página reintenta); ya pagada → se crea la cita SIN confirmación y quien llama sigue con la
 * cancelación de siempre. `creadaAqui`: sólo el llamado que la creó decide el aviso (A10).
 */
export async function cancelarCitaPorPagar(checkoutId: string): Promise<DesenlaceDeCancelar> {
  const leer = async () => {
    const f = await prisma.reservationCheckout.findUnique({
      where: { id: checkoutId },
      select: { id: true, venueId: true, status: true, reservationId: true, checkoutSessionId: true, ecommerceMerchantId: true },
    })
    if (!f) throw new NotFoundError('La cita por pagar no existe')
    return f
  }
  const fila = await leer()
  if (fila.status !== 'ESPERANDO_PAGO') return segunLaFila(fila)
  const sesion = fila.checkoutSessionId
  if (sesion && !(await vencerLaLiga(fila, sesion))) {
    const lectura = await leerPagoDeLaCita(checkoutId)
    if (lectura === 'ABIERTA' || lectura === 'SIN_RESPUESTA') return { estado: 'SIGUE_ABIERTA' }
    if (lectura !== 'VENCIDA') {
      const { desenlace, reservationId } = await crearCitaPagada(checkoutId, lectura, { sinConfirmacion: true })
      return desenlace === 'CREADA' ? { estado: 'PAGADA', reservationId, creadaAqui: true } : segunLaFila(await leer())
    }
  }
  // Con la condición con que se leyó: sin liga, sólo si sigue sin liga; con liga, sólo esa liga (A1).
  if (!(await cerrarCitaPorPagar(checkoutId, 'CANCELADA', { checkoutSessionId: sesion }))) return segunLaFila(await leer())
  logger.info('🚫 [CITA POR PAGAR] La clienta canceló a medio pago', { venueId: fila.venueId, checkoutId })
  void logAction({
    venueId: fila.venueId,
    action: 'RESERVATION_CHECKOUT_CANCELLED',
    entity: 'ReservationCheckout',
    entityId: checkoutId,
    data: { reservationId: fila.reservationId, checkoutSessionId: sesion, cancelledBy: 'CUSTOMER' },
  })
  return { estado: 'CANCELADA' }
}
