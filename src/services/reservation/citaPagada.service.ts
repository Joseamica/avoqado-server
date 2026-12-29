/**
 * hz:ea4f509b:D7 — La cita con anticipo en línea nace cuando Stripe confirma el pago. Mientras la clienta paga sólo existe su cita
 * por pagar (`ReservationCheckout` ESPERANDO_PAGO) con su apartado. Aquí, UNA función idempotente la convierte en la `Reservation`
 * real (ya CONFIRMED/PAID) o, si ya no cabe, en una CANCELADA que conserva su pago y queda con la devolución pedida. La llaman el
 * aviso de Stripe, el GET de la clienta al volver y el barrido, a veces a la vez: gana el CAS `ESPERANDO_PAGO → CREADA`, que corre
 * en la misma transacción que la escritura de la cita; los demás contestan YA_RESUELTA.
 */
import { Prisma, type ReservationCheckout } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import logger from '@/config/logger'
import AppError, { NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { esConflictoPersistente, withSerializableRetry } from '@/utils/serializableRetry'
import {
  appendStatusLog,
  createReservation,
  generateConfirmationCode,
  type BloqueAceptado,
} from '@/services/dashboard/reservation.dashboard.service'
import { lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import emailService from '@/services/email.service'
import { CATEGORIA_COBRO_EN_CANCELADA, devolverCobroDeReservaCancelada, llaveDeLaAlerta } from '@/services/payments/cobroDelDeposito'
import { devolucionPedida } from '@/services/payments/devolucionDelDeposito'
import { getProvider } from '@/services/payments/provider-registry'
import { esApartadoInvalido } from '@/services/reservation/appointmentSlotHold.service'
import { avisarCitaConfirmada } from '@/services/reservation/avisoDeCitaConfirmada'
import { bloqueDeJson, solicitudDeJson, type SolicitudDeCita } from '@/services/reservation/citaPorPagar.tipos'
import { normalizeBookedProductIds } from '@/services/reservation/resolveAppointmentWindow'

/** UNA lectura de la sesión en Stripe (con la cuenta conectada), la misma para el aviso, el GET y el barrido (A3). */
export interface LecturaDelPago {
  checkoutSessionId: string
  pagado: boolean
  montoPagado: Prisma.Decimal
  paymentIntentId: string | null
  /** La hora del cargo exitoso, no la de la consulta. */
  pagadoEn: Date
}

export type DesenlaceDeLaCitaPagada = 'CREADA' | 'CANCELADA_CON_SU_PAGO' | 'YA_RESUELTA'

/** El motivo de la cancelada con su pago, tal cual lo lee la clienta. */
export const MOTIVO_PAGO_SIN_HORARIO = 'El pago llegó cuando el horario ya no estaba disponible'
/** G5: el motivo cuando no es el horario (la cuenta de la clienta está desactivada): no se le dice por qué, sólo que se le devuelve. */
export const MOTIVO_NO_SE_PUDO_CONFIRMAR = 'No pudimos confirmar tu reservación.'

/** F1: la liga venció hace más de 30 min y la cita por pagar sigue esperando: nadie pudo leer ni cerrar su pago (comercio sin acceso). */
export const CATEGORIA_CITA_POR_PAGAR_ATORADA = 'RESERVATION_CHECKOUT_STUCK'
/** F1 (T7 m2): Stripe avisa un pago de una cita por pagar que ya se cerró sin cita (vencida o cancelada). */
export const CATEGORIA_PAGO_SOBRE_CITA_POR_PAGAR_CERRADA = 'RESERVATION_CHECKOUT_PAID_AFTER_CLOSE'

/**
 * Una alerta de dinero por cita por pagar y categoría, con llave estable (`cita-por-pagar:<id>`): repetirla no crea otra ni la
 * cambia (INSERT … ON CONFLICT DO NOTHING). `true` sólo la primera vez, para que el 🚨 del log tampoco se repita.
 */
export async function alertarCitaPorPagar(
  fila: { id: string; reservationId: string },
  category: string,
  estados: { expectedState: Prisma.InputJsonValue; observedState: Prisma.InputJsonValue },
): Promise<boolean> {
  const { count } = await prisma.moneyAnomaly.createMany({
    data: [{ category, stripeEventId: `cita-por-pagar:${fila.id}`, reservationId: fila.reservationId, ...estados }],
    skipDuplicates: true,
  })
  return count === 1
}

/** El CAS de la cita por pagar no aplicó: otro camino ya la resolvió. Se lanza DENTRO de la transacción para deshacerla. */
class YaResuelta extends Error {}

/** Como `leerLigaDeLaCita`, para quien sólo decide si ya pagó. */
export async function leerPagoDeLaCita(
  checkoutId: string,
  plazoMs = 10_000,
): Promise<LecturaDelPago | 'ABIERTA' | 'VENCIDA' | 'SIN_RESPUESTA'> {
  const liga = await leerLigaDeLaCita(checkoutId, plazoMs)
  return typeof liga === 'object' && 'url' in liga ? 'ABIERTA' : liga
}

/**
 * Pregunta a Stripe por la sesión de la cita por pagar, con un plazo. Nunca lanza: un error o el plazo vencido son `SIN_RESPUESTA`.
 * Sólo `pagado === true` es pago: `status` PAID también cubre una sesión completa sin pagar. Abierta, contesta su dirección (hz:0f02ba7c:D5).
 */
export async function leerLigaDeLaCita(
  checkoutId: string,
  plazoMs: number,
): Promise<LecturaDelPago | { url: string | null } | 'VENCIDA' | 'SIN_RESPUESTA'> {
  let reloj: NodeJS.Timeout | undefined
  const plazo = new Promise<'SIN_RESPUESTA'>(resolve => {
    reloj = setTimeout(() => resolve('SIN_RESPUESTA'), plazoMs)
  })
  try {
    return await Promise.race([leerEnStripe(checkoutId), plazo])
  } catch (error) {
    logger.warn('[CITA PAGADA] No se pudo leer el pago de la cita por pagar', { checkoutId, err: (error as Error)?.message })
    return 'SIN_RESPUESTA'
  } finally {
    clearTimeout(reloj)
  }
}

async function leerEnStripe(checkoutId: string): Promise<LecturaDelPago | { url: string | null } | 'VENCIDA'> {
  const fila = await prisma.reservationCheckout.findUnique({
    where: { id: checkoutId },
    select: { venueId: true, checkoutSessionId: true, ecommerceMerchantId: true, expiresAt: true },
  })
  if (!fila) throw new NotFoundError('La cita por pagar no existe')
  if (!fila.checkoutSessionId) return { url: null }
  const merchant = await prisma.ecommerceMerchant.findFirst({
    where: { id: fila.ecommerceMerchantId, venueId: fila.venueId },
    include: { provider: true },
  })
  if (!merchant) throw new NotFoundError('El comercio de la cita por pagar no existe')
  const estado = await getProvider(merchant).getPaymentStatus(merchant, fila.checkoutSessionId)
  if (estado.pagado === true) {
    return {
      checkoutSessionId: fila.checkoutSessionId,
      pagado: true,
      montoPagado: new Prisma.Decimal(estado.amountPaid ?? 0),
      paymentIntentId: estado.paymentIntentId ?? null,
      // Sin la hora del cargo: ahora, pero nunca después de que venció la liga (ya no se podía pagar).
      pagadoEn: estado.pagadoEn ?? new Date(Math.min(Date.now(), fila.expiresAt.getTime())),
    }
  }
  return estado.status === 'EXPIRED' ? 'VENCIDA' : { url: estado.url ?? null }
}

/**
 * Convierte la cita por pagar ya cobrada en su cita. Viva si el importe es el de la fila, se pagó antes del fin de la cita y el alta
 * pasa sus revisiones; si una regla de negocio lo impide, nace cancelada con su pago. Un error de la base, de concurrencia (A2) o
 * de red se propaga para que quien llamó reintente. Con `sinConfirmacion` no manda el aviso de «Reservación confirmada».
 */
export async function crearCitaPagada(
  checkoutId: string,
  lectura: LecturaDelPago,
  opciones: { sinConfirmacion?: boolean } = {},
): Promise<{ desenlace: DesenlaceDeLaCitaPagada; reservationId: string }> {
  const fila = await prisma.reservationCheckout.findUnique({ where: { id: checkoutId } })
  if (!fila) throw new NotFoundError('La cita por pagar no existe')
  const yaResuelta = { desenlace: 'YA_RESUELTA' as const, reservationId: fila.reservationId }
  // A7: si ya se resolvió, ni siquiera se abre una transacción.
  if (fila.status !== 'ESPERANDO_PAGO') return yaResuelta
  if (!lectura.pagado || (fila.checkoutSessionId !== null && fila.checkoutSessionId !== lectura.checkoutSessionId)) {
    throw new Error(`[CITA PAGADA] ${checkoutId}: la lectura no es un pago de su sesión de Stripe; no se crea nada`)
  }
  // A7: antes de clasificar un error, se relee: si otro camino ya la resolvió, ese error no dice nada de esta cita.
  const yaNoEspera = async () =>
    (await prisma.reservationCheckout.findUnique({ where: { id: fila.id }, select: { status: true } }))?.status !== 'ESPERANDO_PAGO'
  const solicitud = solicitudDeJson(fila.solicitud)
  const bloque = bloqueDeJson(fila.bloqueAceptado)

  let causa: string
  let motivo = MOTIVO_PAGO_SIN_HORARIO
  if (!lectura.montoPagado.equals(fila.depositAmount)) {
    causa = `Se pagaron ${lectura.montoPagado.toFixed(2)} y el anticipo era ${new Prisma.Decimal(fila.depositAmount).toFixed(2)}`
  } else if (lectura.pagadoEn >= new Date(bloque.finalEndsAt)) {
    causa = 'El pago llegó después de que terminó la cita'
  } else if (await cuentaDesactivada(fila.venueId, solicitud.data.customerId)) {
    // F2: el alta sólo la revisa con la aprobación de clientes prendida; una cuenta desactivada no estrena cita, nunca.
    causa = 'Esta cuenta está desactivada'
    motivo = MOTIVO_NO_SE_PUDO_CONFIRMAR
  } else {
    const viva = await intentarViva(fila, solicitud, bloque, lectura, yaNoEspera)
    if (viva === 'YA_RESUELTA') return yaResuelta
    if ('reservationId' in viva) {
      logger.info(`✅ [CITA PAGADA] La cita ${fila.confirmationCode} nació pagada`, {
        venueId: fila.venueId,
        reservationId: viva.reservationId,
      })
      void logAction({
        venueId: fila.venueId,
        action: 'RESERVATION_DEPOSIT_PAID_ONLINE',
        entity: 'Reservation',
        entityId: viva.reservationId,
        data: {
          reservationCheckoutId: fila.id,
          depositAmount: lectura.montoPagado.toFixed(2),
          checkoutSessionId: lectura.checkoutSessionId,
          paymentIntentId: lectura.paymentIntentId,
        },
      })
      if (!opciones.sinConfirmacion) await avisarCitaConfirmada(viva.reservationId)
      return { desenlace: 'CREADA', reservationId: viva.reservationId }
    }
    causa = viva.causa
  }
  return citaCanceladaConSuPago(fila, solicitud, bloque, lectura, { causa, motivo }, yaNoEspera)
}

/** ¿La cuenta de la clienta está desactivada en este negocio? Una invitada (sin cuenta) o una ficha borrada no cuentan. */
async function cuentaDesactivada(venueId: string, customerId: string | null | undefined): Promise<boolean> {
  if (!customerId) return false
  // hz:95925cb6:D13: si su ficha se juntó con otra mientras pagaba, decide la que quedó (la cita nace en ella; Codex r6 #1). En UNA
  // lectura: la ficha y la que quedó salen de la misma foto de la base, así una junta que termina en medio no la cancela (r8 #1).
  const [cuenta] = await prisma.$queryRaw<Array<{ activa: boolean }>>`
    SELECT COALESCE(q."active", c."active") AS "activa"
    FROM "Customer" c LEFT JOIN "Customer" q ON q."id" = c."juntadaConId" AND q."venueId" = c."venueId"
    WHERE c."id" = ${customerId} AND c."venueId" = ${venueId}`
  return cuenta?.activa === false
}

/** Un error del alta que es regla de negocio (horario tomado, profesionista ocupada, servicio borrado, cliente bloqueado…). */
const esReglaDeNegocio = (error: unknown) =>
  error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500 && !esConflictoPersistente(error)

/** El CAS que resuelve la cita por pagar: sólo si sigue esperando el pago y es su sesión (o todavía no tenía una instalada). */
const resolverCitaPorPagar = (tx: Prisma.TransactionClient, fila: ReservationCheckout, lectura: LecturaDelPago) =>
  tx.reservationCheckout.updateMany({
    where: {
      id: fila.id,
      venueId: fila.venueId,
      status: 'ESPERANDO_PAGO',
      OR: [{ checkoutSessionId: lectura.checkoutSessionId }, { checkoutSessionId: null }],
    },
    data: {
      status: 'CREADA',
      checkoutSessionId: lectura.checkoutSessionId,
      paymentIntentId: lectura.paymentIntentId,
      paidAt: lectura.pagadoEn,
    },
  })

async function intentarViva(
  fila: ReservationCheckout,
  solicitud: SolicitudDeCita,
  bloque: BloqueAceptado,
  lectura: LecturaDelPago,
  yaNoEspera: () => Promise<boolean>,
): Promise<{ reservationId: string } | { causa: string } | 'YA_RESUELTA'> {
  let apartado = fila.holdId
  for (;;) {
    try {
      const cita = await createReservation(fila.venueId, solicitud.data, {
        writeOrigin: 'PUBLIC',
        paymentPolicyOverride: solicitud.contexto.paymentPolicyOverride,
        cobroAceptado: solicitud.contexto.cobroAceptado,
        windowSemantics: solicitud.contexto.windowSemantics,
        ...(apartado ? { appointmentHoldId: apartado } : {}),
        identidad: { id: fila.reservationId, confirmationCode: fila.confirmationCode, cancelSecret: fila.cancelSecret },
        nacePagada: {
          monto: lectura.montoPagado,
          paymentIntentId: lectura.paymentIntentId,
          checkoutSessionId: lectura.checkoutSessionId,
          ecommerceMerchantId: fila.ecommerceMerchantId,
          pagadaEn: lectura.pagadoEn,
          aceptadaEn: fila.createdAt,
        },
        bloqueAceptado: bloque,
        apartadoDePago: { checkoutId: fila.id },
        // Corre después del candado del apartado, dentro de la transacción del alta.
        enLaMismaTransaccion: async tx => {
          if ((await resolverCitaPorPagar(tx, fila, lectura)).count === 0) throw new YaResuelta()
        },
      })
      return { reservationId: cita.id }
    } catch (error) {
      if (await yaNoEspera()) return 'YA_RESUELTA'
      if (!esReglaDeNegocio(error)) throw error
      // El apartado venció, se borró o cambió: un intento más con el cupo normal.
      if (apartado && esApartadoInvalido(error)) {
        apartado = null
        continue
      }
      return { causa: (error as Error).message }
    }
  }
}

/**
 * La cita nace CANCELLED con su pago y la devolución pedida, en UNA transacción con el CAS de la cita por pagar, el borrado de su
 * apartado y la alerta de dinero. No ocupa horario: no se valida cupo. Las ligas opcionales que ya no existen se guardan vacías (A6).
 * Después del commit la devuelve su único dueño, y la clienta recibe el correo de cancelación con el motivo.
 */
async function citaCanceladaConSuPago(
  fila: ReservationCheckout,
  solicitud: SolicitudDeCita,
  bloque: BloqueAceptado,
  lectura: LecturaDelPago,
  { causa, motivo }: { causa: string; motivo: string },
  yaNoEspera: () => Promise<boolean>,
): Promise<{ desenlace: DesenlaceDeLaCitaPagada; reservationId: string }> {
  const { venueId } = fila
  const { data } = solicitud
  const { productIds, leadProductId } = normalizeBookedProductIds({ productId: data.productId, productIds: data.productIds })
  let codigo: string
  try {
    codigo = await withSerializableRetry(
      async tx => {
        await lockAppointmentVenue(tx, venueId)
        if ((await resolverCitaPorPagar(tx, fila, lectura)).count === 0) throw new YaResuelta()
        const existe = async (id: string | null | undefined, buscar: (id: string) => Promise<unknown>) =>
          id && (await buscar(id)) ? id : null
        const productId = await existe(leadProductId, id => tx.product.findFirst({ where: { id, venueId }, select: { id: true } }))
        const assignedStaffId = await existe(bloque.assignedStaffId, id => tx.staff.findUnique({ where: { id }, select: { id: true } }))
        const customerId = await existe(data.customerId, id => tx.customer.findFirst({ where: { id, venueId }, select: { id: true } }))
        const tableId = await existe(data.tableId, id => tx.table.findFirst({ where: { id, venueId }, select: { id: true } }))
        // A6: si otra cita ya tiene el código, otro código; el id y el cancelSecret (los de la página) se conservan.
        const ocupado = await tx.reservation.findUnique({
          where: { venueId_confirmationCode: { venueId, confirmationCode: fila.confirmationCode } },
          select: { id: true },
        })
        const confirmationCode = ocupado ? generateConfirmationCode() : fila.confirmationCode
        await tx.reservation.create({
          data: {
            id: fila.reservationId,
            cancelSecret: fila.cancelSecret,
            venueId,
            confirmationCode,
            politicaDesde: fila.createdAt, // hz:2790c379:D2: su liga enseña la política que aceptó
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancelledBy: 'SYSTEM',
            cancellationReason: motivo,
            statusLog: appendStatusLog(null, 'CANCELLED', 'SYSTEM', motivo),
            channel: data.channel ?? 'DASHBOARD',
            startsAt: data.startsAt,
            endsAt: new Date(bloque.finalEndsAt),
            blockedEndsAt: new Date(bloque.blockedEndsAt),
            duration: bloque.duration,
            customerId,
            guestName: data.guestName,
            guestPhone: data.guestPhone,
            guestEmail: data.guestEmail,
            partySize: data.partySize ?? 1,
            tableId,
            productId,
            productIds,
            assignedStaffId,
            specialRequests: data.specialRequests,
            internalNotes: data.internalNotes,
            tags: data.tags ?? [],
            cobroAceptado: solicitud.contexto.cobroAceptado,
            depositAmount: lectura.montoPagado,
            depositStatus: 'PAID',
            depositPaidAt: lectura.pagadoEn,
            depositProcessorRef: lectura.paymentIntentId,
            checkoutSessionId: lectura.checkoutSessionId,
            ecommerceMerchantId: fila.ecommerceMerchantId,
            // Sin el cobro de Stripe no hay qué devolver solo: la alerta queda abierta para una persona.
            ...(lectura.paymentIntentId ? devolucionPedida() : {}),
          },
        })
        if (fila.holdId) await tx.slotHold.deleteMany({ where: { id: fila.holdId, venueId } })
        // La misma alerta que deja hoy un cobro sobre una reserva cancelada (`registrarCobroDelDeposito`).
        await tx.moneyAnomaly.upsert({
          where: {
            stripeEventId_category: { stripeEventId: llaveDeLaAlerta(lectura.checkoutSessionId), category: CATEGORIA_COBRO_EN_CANCELADA },
          },
          create: {
            category: CATEGORIA_COBRO_EN_CANCELADA,
            reservationId: fila.reservationId,
            stripeEventId: llaveDeLaAlerta(lectura.checkoutSessionId),
            expectedState: { status: 'CANCELLED', depositStatus: 'REFUNDED' },
            observedState: { status: 'CANCELLED', depositStatus: 'PAID', cancelledBy: 'SYSTEM' },
          },
          update: {},
        })
        return confirmationCode
      },
      { etiqueta: 'citaCanceladaConSuPago' },
    )
  } catch (error) {
    // A7: el CAS perdido o el INSERT que choca (P2002 del id) porque otro camino ya la resolvió.
    if (await yaNoEspera()) return { desenlace: 'YA_RESUELTA', reservationId: fila.reservationId }
    throw error
  }

  logger.error('🚨 [CITA PAGADA] El pago llegó cuando la cita ya no cabía: nace cancelada y se devuelve', {
    venueId,
    reservationId: fila.reservationId,
    checkoutSessionId: lectura.checkoutSessionId,
    causa,
  })
  void logAction({
    venueId,
    action: 'RESERVATION_PAID_AFTER_SLOT_LOST',
    entity: 'Reservation',
    entityId: fila.reservationId,
    data: {
      reservationCheckoutId: fila.id,
      depositAmount: lectura.montoPagado.toFixed(2),
      checkoutSessionId: lectura.checkoutSessionId,
      paymentIntentId: lectura.paymentIntentId,
      causa,
    },
  })
  await devolverCobroDeReservaCancelada({ reservationId: fila.reservationId, venueId, checkoutSessionId: lectura.checkoutSessionId })
  await avisarCanceladaConSuPago(venueId, data, codigo, lectura, motivo)
  return { desenlace: 'CANCELADA_CON_SU_PAGO', reservationId: fila.reservationId }
}

const pesos = (monto: Prisma.Decimal) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(monto.toNumber())

/** El correo de cancelación de hoy, con el motivo y lo que se le devuelve. Con sólo teléfono no sale nada, como hoy. Nunca lanza. */
async function avisarCanceladaConSuPago(
  venueId: string,
  data: SolicitudDeCita['data'],
  codigo: string,
  lectura: LecturaDelPago,
  motivo: string,
) {
  if (!data.guestEmail) return
  try {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } })
    if (!venue) return
    const tz = venue.timezone || 'America/Mexico_City'
    const fecha = formatInTimeZone(data.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
    await emailService.sendReservationCancelledEmail(data.guestEmail, {
      customerName: data.guestName ?? 'Cliente',
      venueName: venue.name,
      venueSlug: venue.slug,
      confirmationCode: codigo,
      dateLong: fecha.charAt(0).toUpperCase() + fecha.slice(1),
      time: formatInTimeZone(data.startsAt, tz, 'HH:mm'),
      reason: lectura.paymentIntentId
        ? `${motivo.endsWith('.') ? motivo : `${motivo}.`} Te devolvemos ${pesos(lectura.montoPagado)} a tu tarjeta.`
        : motivo,
      cancelledBy: 'SYSTEM',
    })
  } catch (error) {
    logger.warn(`[CITA PAGADA] No salió el correo de la cancelada con su pago ${codigo}`, { venueId, err: (error as Error)?.message })
  }
}
