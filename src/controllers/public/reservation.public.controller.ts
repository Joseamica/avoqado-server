import { Request, Response, NextFunction } from 'express'
import { toPublicBookingPayload } from '@/services/public/publicBookingPayload'
import { toPublicCancellationPolicy } from '@/services/public/publicCancellationPolicy'
import { depositoParaLaClienta } from '@/services/payments/cobroDelDeposito'
import * as reservationService from '../../services/dashboard/reservation.dashboard.service'
import * as availabilityService from '../../services/dashboard/reservationAvailability.service'
import { countAppointmentOccupancy, effectiveAppointmentPacing } from '../../services/dashboard/reservationAvailability.service'
import { getReservationSettings, isStaffAware, type OperatingHours } from '../../services/dashboard/reservationSettings.service'
import { mergeReservationBranding } from '../../services/dashboard/reservationBranding.service'
import { checkExternalBusyBlock } from '../../services/reservation/external-busy-block.service'
import { logAction } from '../../services/dashboard/activity-log.service'
import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { ReservationStatus } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '../../services/payments/providers/money'
import { cobroAceptadoDe, enLaCitaAceptado, type CobroAceptado } from '../../services/reservation/saldoEnLaCita'
import { resolveModifierSelections } from '../../services/reservation/resolveModifierSelections'
import { getVatRateBps } from '../../services/superadmin/platformSettings.service'
import { getProvider } from '../../services/payments/provider-registry'
import {
  resolveChargeableStripeMerchant as resolveActiveStripeMerchant,
  canVenueChargeOnline,
} from '../../services/payments/ecommerceCapability'
import { formatInTimeZone, toZonedTime } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import emailService from '../../services/email.service'
import { sendReservationConfirmationWhatsApp, formatModifiersForWhatsApp } from '../../services/whatsapp.service'
import { enqueuePush, resolveClassSessionPushTargets } from '../../services/google-calendar/outbox.service'
import { esConflictoPersistente, withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { assertCustomerCanCreateReservation } from '@/services/public/customerBookingAccess.service'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import {
  duracionDelServicio,
  normalizeBookedProductIds,
  reservationBookedProductIds,
} from '@/services/reservation/resolveAppointmentWindow'
import {
  fastFailLiveHold,
  llaveDelApartado,
  mintNormalAppointmentHold,
  mintRescheduleAppointmentHold,
  SLOT_HOLD_TTL_MS,
} from '@/services/reservation/appointmentSlotHold.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { buildReservationBookingCapabilities } from '@/services/reservation/publicReservationCapabilities'
import {
  bookingPublicUrl,
  buildReservationCheckoutReturnUrls,
  sanitizeReservationReturnUrl,
} from '@/services/reservation/reservationReturnUrl'
import { noEsDeUnaCitaPorPagar } from '@/services/reservation/apartadosDePago'
import {
  abrirCitaPorPagar,
  buscarCitaPorPagar,
  cancelarCitaPorPagar,
  ExtrasCambiaron,
  fichaPendiente,
  type CitaPorPagarDeLaLiga,
} from '@/services/reservation/citaPorPagar.service'
import { depositPayable, ligaParaPagarElAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import {
  CITA_EMPEZADA_CON_ANTICIPO,
  DEPOSIT_NEEDS_ANSWER,
  depositoSinDecidir,
  empezoConAnticipo,
  rechazarCambioSiEmpezo,
} from '@/services/reservation/preguntaDelAnticipo'
import { avisarCitaConfirmada } from '@/services/reservation/avisoDeCitaConfirmada'
import { avisarMesaEnLinea } from '@/services/reservation/avisoDeMesaEnLinea'
import { ligaDeLaReserva } from '@/services/reservation/avisosDeClase'
import { lockClassSession, sumOccupiedSeats } from '@/services/reservation/classBooking.service'
import {
  redeemCreditsForReservation,
  exigirCreditoDeLosServicios,
  requireSessionCustomerForCredits,
  titularDelPase,
  type SaldoDespuesDelCanje,
} from '@/services/reservation/creditRedemption.service'
import { porcentajeDeDevolucion } from '@/services/dashboard/creditPack.public.service'
import { enqueuePassSessionSync } from '@/services/aggregators/core/sessionSync.service'
import { soltarClaseSinLiga } from '@/services/reservation/claseSinLiga'
import { conPlazo } from '@/utils/conPlazo'
import { leerRangoDelHorario, type MotivoDeRangoInvalido } from '@/services/reservation/rangoDelHorario'
import { politicaDeCancelacionDeLaReserva } from '@/services/reservation/politicaTrasCambioDelEstudio'
import { devolucionUsable } from '@/services/reservation/devolucionUsable'
import { mesaEnLinea, recibeMesas } from '@/services/reservation/salonDeMesas'

/** Los mensajes de siempre del horario (el widget ya los conoce); «mis reservas de clase» tiene los suyos, en español. */
const MENSAJE_DE_RANGO_DEL_HORARIO: Record<MotivoDeRangoInvalido, string> = {
  FORMATO_DESDE: 'dateFrom must be YYYY-MM-DD',
  FECHA_DESDE: 'dateFrom is not a valid date',
  FORMATO_HASTA: 'dateTo must be YYYY-MM-DD',
  FECHA_HASTA: 'dateTo is not a valid date',
  HASTA_ANTES_DE_DESDE: 'dateTo must be on or after dateFrom',
}

// ==========================================
// PUBLIC RESERVATION CONTROLLER (Unauthenticated)
// For booking widget + public booking page
// ==========================================

/**
 * Whitelist of upfrontPolicy values stored on Product / ReservationSettings.
 * Anything else (legacy NULLs, typos) collapses to 'inherit' so the resolver
 * always falls back to the venue-wide type default.
 */
const UPFRONT_POLICY_VALUES = ['inherit', 'required', 'at_venue', 'optional'] as const
type UpfrontPolicy = Exclude<(typeof UPFRONT_POLICY_VALUES)[number], 'inherit'>

/**
 * Whether a class session's [startsAt, endsAt) interval lies entirely within
 * one of the operating-hours ranges for that day of week. Used by the public
 * class listing to hide sessions an admin created outside of the venue's
 * operating hours (e.g. a 6am Pilates when operatingHours starts at 9am).
 *
 * If the venue's operating hours are mis-configured we err on the side of
 * showing the session — better to expose it than silently hide.
 */
function classSessionFitsOperatingHours(startsAt: Date, endsAt: Date, operatingHours: OperatingHours, timezone: string): boolean {
  const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const
  // Convert both endpoints to venue-local wall-clock to compare against the
  // operatingHours config (which is stored as HH:MM strings in venue tz).
  const startLocal = toZonedTime(startsAt, timezone)
  const endLocal = toZonedTime(endsAt, timezone)
  const dayKey = DAY_KEYS[startLocal.getDay()]
  const day = operatingHours[dayKey]
  if (!day || !day.enabled || day.ranges.length === 0) return false
  // HH:MM helpers
  const toMinutes = (d: Date) => d.getHours() * 60 + d.getMinutes()
  const parseHHMM = (s: string) => {
    const [h, m] = s.split(':').map(Number)
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
  }
  const startMin = toMinutes(startLocal)
  // Session that crosses midnight: pin endMin to 24h so we only match against
  // ranges that span past midnight — there are none in the current schema,
  // so a midnight-crossing session is implicitly hidden.
  const endMin = startLocal.toDateString() === endLocal.toDateString() ? toMinutes(endLocal) : 24 * 60
  for (const r of day.ranges) {
    const open = parseHHMM(r.open)
    const close = parseHHMM(r.close)
    if (startMin >= open && endMin <= close) return true
  }
  return false
}

/**
 * Resolve the effective upfront-payment policy for a product.
 *
 * Per-product override always wins (if not 'inherit'). Otherwise we use the
 * venue-wide type default — Square's pattern: classes default to 'required',
 * appointments to 'at_venue'. The legacy `depositMode` field stays untouched
 * for the deposit calculator; this resolver is only for the new public
 * booking UI's payment-method picker.
 */
export function resolveUpfrontPolicy(
  product: { type?: string | null; upfrontPolicy?: string | null },
  settings: { appointmentUpfrontDefault?: string | null; classUpfrontDefault?: string | null },
): UpfrontPolicy {
  const productPolicy = product.upfrontPolicy
  if (productPolicy && productPolicy !== 'inherit' && (UPFRONT_POLICY_VALUES as readonly string[]).includes(productPolicy)) {
    return productPolicy as UpfrontPolicy
  }
  const isClass = product.type === 'CLASS'
  const fallback = isClass ? settings.classUpfrontDefault : settings.appointmentUpfrontDefault
  if (fallback && (UPFRONT_POLICY_VALUES as readonly string[]).includes(fallback) && fallback !== 'inherit') {
    return fallback as UpfrontPolicy
  }
  // Hard fallback so the resolver never returns 'inherit' to consumers.
  return isClass ? 'required' : 'at_venue'
}

/**
 * Lo que una cita cobra al reservar, por persona (hz:cf6cbc51:D1, Codex r1 #1). Cada servicio sigue SU regla y se suma el precio
 * de los que piden prepago, como los depósitos de Square («the total deposit charged is the sum of each service's deposit
 * amount»; el que no pide nada no suma). Antes decidía sólo el primer servicio: su regla y su precio, por toda la cita. Un id
 * repetido (el mismo servicio dos veces) cuenta dos veces; un servicio de precio variable (sin precio) no suma.
 */
export function prepagoDeLaCitaPorPersona(
  ids: string[],
  productos: Array<{ id: string; type?: string | null; price?: Prisma.Decimal | null; upfrontPolicy?: string | null }>,
  ajustes: { appointmentUpfrontDefault?: string | null; classUpfrontDefault?: string | null },
  /** Los extras elegidos de cada servicio (por persona), por id del servicio. */
  extrasPorServicio: Record<string, Prisma.Decimal> = {},
): Prisma.Decimal {
  const porId = new Map(productos.map(p => [p.id, p]))
  let total = new Prisma.Decimal(0)
  const conPrepago = new Set<string>()
  for (const id of ids) {
    const p = porId.get(id)
    if (!p?.price || p.type === 'CLASS' || resolveUpfrontPolicy(p, ajustes) !== 'required') continue
    total = total.plus(p.price)
    conPrepago.add(id)
  }
  // hz:fa9494ad:D4 (opción A, 8-dic): «Pago obligatorio al reservar» cobra el total de ESE servicio, con sus extras (como Acuity: el
  // pago completo es el costo total de la cita). Los extras van una vez por servicio: van ligados a él, no a cada vez que se repite.
  for (const id of conPrepago) total = total.plus(extrasPorServicio[id] ?? 0)
  return total
}

export interface CobroDeLaCita {
  /** Lo que se cobra en línea al reservar (Stripe). */
  hoy: Prisma.Decimal
  /** Lo que queda para la cita (total − hoy), sin los servicios de precio variable. */
  enLaCita: Prisma.Decimal
  total: Prisma.Decimal
  precioVariable: boolean
  /** EN_LINEA: se cobra hoy · EN_EL_LOCAL: la regla pedía cobro y no se puede en línea · SIN_COBRO: nada que cobrar. */
  forma: 'EN_LINEA' | 'EN_EL_LOCAL' | 'SIN_COBRO'
  /** Los depósitos que el alta aplica con `paymentPolicyOverride`. */
  depositos: any
}

/**
 * Lo que paga una cita hoy y en la cita, calculado UNA vez en el SERVIDOR (hz:cf6cbc51:D1, dirección A, founder 6-dic). La página
 * de reservas lo pide antes de confirmar y sólo lo enseña; el alta cobra este mismo número. Antes la página sumaba por su lado y
 * Codex r2 encontró 7 casos en que lo que enseñaba no era lo que cobraba Stripe.
 *
 * 1. Si algún servicio pide «Pago obligatorio al reservar», se cobra la suma de esos servicios × personas (como los depósitos de
 *    Square) y reemplaza al depósito general. Si esa suma no se puede cobrar en línea (sin Stripe, menos del mínimo o más del
 *    máximo por cobro), no se cobra nada hoy y TODO queda para la cita: el depósito general tampoco revive (r2 #2).
 * 2. Si no, el depósito general del negocio, sobre el primer servicio con sus extras (lo mismo que guarda el alta). Sin Stripe,
 *    todo en la cita; fuera de los límites, el mismo error de antes.
 */
export function cobroDeLaCita(e: {
  ids: string[]
  servicios: Array<{ id: string; type?: string | null; price?: Prisma.Decimal | null; upfrontPolicy?: string | null }>
  leadId: string
  personas: number
  extras: Prisma.Decimal
  ajustes: { payments?: { appointmentUpfrontDefault?: string | null; classUpfrontDefault?: string | null }; deposits?: any }
  cobroEnLinea: boolean
  limitesCentavos: { min: number; max: number }
  /** Página vieja (no manda los importes esperados): el prepago sale sólo de este servicio, como antes de D1. */
  prepagoSoloDe?: string
  /** hz:fa9494ad:D4: los extras de cada servicio, para que el prepago de un servicio obligatorio los incluya. */
  extrasPorServicio?: Record<string, Prisma.Decimal>
}): CobroDeLaCita {
  const porId = new Map(e.servicios.map(p => [p.id, p]))
  let conocidos = new Prisma.Decimal(0)
  let precioVariable = false
  for (const id of e.ids) {
    const p = porId.get(id)
    if (p?.price == null) precioVariable = true
    else conocidos = conocidos.plus(p.price)
  }
  const total = conocidos.plus(e.extras).mul(e.personas).toDecimalPlaces(2)
  // r3 #3: lo de la cita es el total menos lo de hoy YA en centavos: las dos partes siempre suman el total.
  const resultado = (forma: CobroDeLaCita['forma'], hoy: Prisma.Decimal, depositos: any): CobroDeLaCita => ({
    hoy,
    enLaCita: Prisma.Decimal.max(total.minus(hoy), 0),
    total,
    precioVariable,
    forma,
    depositos,
  })
  const sinDepositos = { ...(e.ajustes.deposits ?? {}), enabled: false, mode: 'none' }
  const cabe = (monto: Prisma.Decimal) => {
    const centavos = toStripeAmount(monto)
    return centavos >= e.limitesCentavos.min && centavos <= e.limitesCentavos.max
  }

  // Revisión de compatibilidad r3 #1: la página publicada enseña «A pagar hoy» con el PRIMER servicio; para ella el prepago sale
  // de ese servicio, como antes, y nunca abre Stripe por más de lo que enseñó. La página de D1 manda lo que vio y usa la suma.
  const prepago = prepagoDeLaCitaPorPersona(
    e.prepagoSoloDe ? [e.prepagoSoloDe] : e.ids,
    e.servicios,
    e.ajustes.payments ?? {},
    e.extrasPorServicio,
  ).mul(e.personas)
  if (prepago.gt(0)) {
    if (!e.cobroEnLinea || !cabe(prepago)) return resultado('EN_EL_LOCAL', new Prisma.Decimal(0), sinDepositos)
    return resultado('EN_LINEA', prepago, {
      ...(e.ajustes.deposits ?? {}),
      enabled: true,
      mode: 'prepaid',
      fixedAmount: prepago.toNumber(),
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: e.ajustes.deposits?.paymentWindowHrs ?? 24,
    })
  }

  const depositos = e.ajustes.deposits
  // hz:fa9494ad:D5: manda lo que el negocio eligió para el servicio (como Square: depósito para todos los servicios o sólo los
  // elegidos). Si TODOS los servicios dicen «Pagar en el local», no se cobra el depósito general; con uno que «hereda», sí, en
  // cualquier orden (Codex r1 #2: decidirlo por el primero hacía que el orden cambiara el cobro).
  const todosEnElLocal = e.ids.every(id => porId.get(id)?.upfrontPolicy === 'at_venue')
  if (depositos?.enabled && depositos.mode !== 'none' && !todosEnElLocal) {
    if (depositos.mode === 'card_hold') throw new BadRequestError('El modo card_hold aún no está soportado para reservas públicas')
    const lider = porId.get(e.leadId)?.price
    const deposito = reservationService.calculateDepositAmount(
      depositos,
      e.personas,
      lider != null ? lider.plus(e.extras).toNumber() : null,
    )
    // r4 #8: un depósito fijo mayor que la cita ($300 sobre un servicio de $250) se queda en el total: nunca se cobra de más.
    const tope = (monto: Prisma.Decimal) => (precioVariable ? monto : Prisma.Decimal.min(monto, total))
    if (deposito.required && deposito.amount && tope(deposito.amount).gt(0)) {
      if (!e.cobroEnLinea) return resultado('EN_EL_LOCAL', new Prisma.Decimal(0), sinDepositos)
      const hoy = tope(deposito.amount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      const centavos = toStripeAmount(hoy)
      // r5 #7: si el tope lo dejó debajo del mínimo de Stripe ($25 sobre un servicio de $5), la cita se paga en el local, como el
      // prepago que no cabe. Un depósito configurado así sin tope sigue rechazándose como antes.
      if (centavos < e.limitesCentavos.min && tope(deposito.amount).lt(deposito.amount))
        return resultado('EN_EL_LOCAL', new Prisma.Decimal(0), sinDepositos)
      if (centavos < e.limitesCentavos.min) throw new BadRequestError('El depósito es menor al mínimo permitido por Stripe')
      if (centavos > e.limitesCentavos.max) throw new BadRequestError('El depósito excede el máximo permitido por transacción')
      // r3 #1: el alta guarda ESTE monto fijo, no vuelve a sacar el % de un precio que la dueña pudo cambiar después de validarlo.
      return resultado('EN_LINEA', hoy, {
        ...depositos,
        fixedAmount: hoy.toNumber(),
        percentageOfTotal: null,
        requiredForPartySizeGte: null,
      })
    }
  }
  // r4 #6: «sin cobro» también se congela: el alta ya no vuelve a sacar el % de un precio que la dueña pudo cambiar en medio.
  return resultado('SIN_COBRO', new Prisma.Decimal(0), sinDepositos)
}

type LoQueSeCotiza = Omit<CobroDeLaCita, 'depositos'>

/** La forma en que la página recibe el cobro: pesos como número, nunca texto (r2 #1: «250» + «400» se pegaba como «250400»). */
function cobroParaLaPagina(c: LoQueSeCotiza) {
  const pesos = (d: Prisma.Decimal) => d.toDecimalPlaces(2).toNumber()
  return {
    aPagarHoy: pesos(c.hoy),
    aPagarEnLaCita: pesos(c.enLaCita),
    total: pesos(c.total),
    precioVariable: c.precioVariable,
    forma: c.forma,
  }
}

/**
 * hz:a71fa74a:D7: la cita que ya guardó este número de apartado, con la misma respuesta que recibió (o perdió) su primer envío. El
 * número son 24 caracteres al azar que sólo conoce esa página. Con otra hora o ya cancelada no es la misma: 409, y elige de nuevo.
 */
async function citaDeEseApartado(venueId: string, numero: string, startsAt: string | Date) {
  const cita = await prisma.reservation.findUnique({
    where: { idempotencyKey: llaveDelApartado(venueId, numero) },
    include: { creditTransactions: { where: { type: 'REDEEM' }, select: { quantity: true } } },
  })
  if (!cita) return null
  if (cita.startsAt.getTime() !== new Date(startsAt).getTime() || cita.status === 'CANCELLED' || cita.status === 'NO_SHOW') {
    throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
  }
  const aceptado = cita.cobroAceptado as unknown as CobroAceptado | null
  // hz:0e9fdf20:D1: el anticipo que después le pidió el personal no es «paga en el local».
  const debeEnElLocal = cita.depositRequestedAt ? null : cita.depositAmount
  return {
    confirmationCode: cita.confirmationCode,
    cancelSecret: cita.cancelSecret,
    startsAt: cita.startsAt,
    endsAt: cita.endsAt,
    status: cita.status,
    // Con anticipo en línea la cita lleva otra llave y no llega aquí: su `depositAmount` es lo que debe en el local.
    depositRequired: false,
    depositAmount: debeEnElLocal,
    creditRedeemed: cita.creditTransactions.length > 0,
    creditsUsed: -cita.creditTransactions.reduce((suma, t) => suma + t.quantity, 0) || 0,
    checkoutUrl: null,
    owesAtVenue: debeEnElLocal !== null,
    ...(aceptado
      ? {
          cobro: {
            aPagarHoy: Number(aceptado.hoy),
            aPagarEnLaCita: Number(aceptado.enLaCita),
            total: Number(aceptado.total),
            precioVariable: aceptado.precioVariable,
            forma: debeEnElLocal !== null ? 'EN_EL_LOCAL' : 'SIN_COBRO',
          },
        }
      : {}),
  }
}

/** Lee lo que `cobroDeLaCita` necesita. El riel de Stripe sólo se consulta si hay algo que cobrar, como antes. */
async function calcularCobroDeLaCita(
  venueId: string,
  settings: any,
  cita: {
    ids: string[]
    personas: number
    modifierSelections?: Array<{ productId: string; modifierId: string; quantity?: number }>
    prepagoSoloDe?: string
  },
) {
  // r4 #7: sólo activos y de este negocio, también en esta lectura (un servicio archivado en medio no se cotiza ni se cobra).
  const servicios = await prisma.product.findMany({
    where: { id: { in: cita.ids }, venueId, active: true },
    select: { id: true, type: true, price: true, upfrontPolicy: true },
    take: cita.ids.length,
  })
  if (servicios.length !== new Set(cita.ids).size) throw new BadRequestError('Uno o más servicios no están disponibles para reservar')
  const elegidos = cita.modifierSelections?.length ? await resolveModifierSelections(prisma, cita.ids, cita.modifierSelections) : null
  const extras = elegidos?.totalDelta ?? new Prisma.Decimal(0)
  // hz:fa9494ad:D4: lo de los extras, por servicio (un servicio obligatorio los cobra al reservar).
  const extrasPorServicio: Record<string, Prisma.Decimal> = {}
  for (const r of elegidos?.persistRows ?? [])
    extrasPorServicio[r.productId] = (extrasPorServicio[r.productId] ?? new Prisma.Decimal(0)).plus(r.price.mul(r.quantity))
  const hayQueCobrar =
    // hz:fa9494ad:D4 (Codex r1 #3): con sus extras, también un servicio obligatorio de $0 con un extra de pago busca su canal.
    prepagoDeLaCitaPorPersona(cita.ids, servicios, settings.payments ?? {}, extrasPorServicio).gt(0) ||
    (settings.deposits?.enabled === true && settings.deposits.mode !== 'none')
  const merchant = hayQueCobrar ? await resolveActiveStripeMerchant(venueId) : null
  const cobro = cobroDeLaCita({
    ids: cita.ids,
    servicios,
    leadId: cita.ids[0],
    personas: cita.personas,
    extras,
    ajustes: settings,
    cobroEnLinea: !!merchant,
    limitesCentavos: getStripeChargeBounds(),
    prepagoSoloDe: cita.prepagoSoloDe,
    extrasPorServicio,
  })
  return { cobro, merchant, encontrados: servicios, extras }
}

/** El 503 que la página publicada enseña como error sin soltar el horario: la cita no se guardó y puede volver a intentarlo. */
const ocupadoAlGuardar = () =>
  new ServiceUnavailableError('Había mucho movimiento al guardar tu cita y no se guardó. Inténtalo de nuevo.', 'APPOINTMENT_BUSY_RETRY')

/** El 409 de «lo que pagas hoy cambió», con la cotización nueva para que la página vuelva a preguntar (r2 #6; hz:ea4f509b:D7 A12). */
function importeCambiado(cobro: LoQueSeCotiza, queHacer = 'Revisa el resumen y vuelve a tocar «Reservar cita».'): ConflictError {
  return new ConflictError(
    `Lo que pagas hoy cambió: ahora son $${cobro.hoy.toDecimalPlaces(2).toFixed(2)}. ${queHacer}`,
    'APPOINTMENT_AMOUNT_CHANGED',
    { cobro: cobroParaLaPagina(cobro) },
  )
}

/**
 * La clienta confirmó viendo otro «A pagar hoy» (la dueña cambió la regla o un precio con la página abierta, r2 #6): no se guarda nada y
 * la página vuelve a preguntar. Una página vieja no lo manda y sigue como antes.
 */
function revisarLoQueVio(body: any, cobro: LoQueSeCotiza, queHacer?: string): void {
  // En centavos: precio × lugares llega con basura si la página no lo redondea (325.1 × 3 = 975.3000000000001).
  const otro = (visto: unknown, hoy: Prisma.Decimal) =>
    typeof visto === 'number' && !hoy.toDecimalPlaces(2).equals(new Prisma.Decimal(visto).toDecimalPlaces(2))
  // r3 #2: si sólo cambió lo de la cita (p. ej. el precio de un servicio que se paga en el local), también se avisa.
  if (otro(body.aPagarHoyEsperado, cobro.hoy) || otro(body.aPagarEnLaCitaEsperado, cobro.enLaCita)) throw importeCambiado(cobro, queHacer)
}

/**
 * Pagar con créditos ⇒ NO hay depósito (auditoría 4, bloqueo 2).
 *
 * Antes `willUseCredits` sólo apagaba el prepago sintético de `upfrontPolicy=required`;
 * `settings.deposits` seguía vivo, así que una cita podía canjear créditos Y abrir una sesión
 * de Stripe de depósito. Si el cliente canjeaba y abandonaba el checkout, el job de depósitos
 * cancelaba la reserva sin devolver los créditos, y la sesión de Stripe quedaba huérfana.
 * Los créditos YA son el pago: el depósito se apaga para esa reserva. Pura, probada sola.
 */
type DepositsShape = { enabled: boolean; mode: string; [k: string]: unknown }

export function resolveDepositsWhenPayingWithCredits<D extends DepositsShape | undefined>(input: {
  wantsCredits: boolean
  deposits: D
}): D {
  if (!input.wantsCredits) return input.deposits
  // El spread conserva el resto del shape del venue (ventana, %, monto) y sólo apaga el depósito.
  return { ...(input.deposits ?? {}), enabled: false, mode: 'none' } as unknown as D
}

/**
 * Fase 0.B — con qué identidad se liga una reserva pública.
 *
 * La ÚNICA fuente de identidad es `req.customerAuth`, que pone el middleware
 * `authenticateCustomerOptional` después de haber rechazado ya tokens inválidos,
 * expirados, de otro venue o de cuentas inactivas. Aquí ya no se lee el header.
 *
 * 🔴 El body NUNCA confiere identidad. Antes, con `requireAccount`, un
 * `customerId` suelto en el body —sin token— satisfacía el login
 * (`!authenticatedCustomer && !bodyCustomerId`), y un token de OTRO venue
 * quedaba truthy y también lo satisfacía. Las dos puertas se cierran aquí.
 *
 * Función pura para poder probarla sin Express (patrón del repo:
 * `computeCancelDecision`).
 */
export function resolveBookingIdentity(input: {
  customerAuth: { customerId: string; venueId: string } | null | undefined
  requireAccount: boolean
  bodyCustomerId: unknown
  /** Si true, un customerId en el body que difiera del token es 400 (el body no manda). */
  rejectBodyCustomerId?: boolean
  /**
   * Si true, la reserva quiere pagar con créditos (`creditItemBalanceId[s]`). Los créditos
   * son de CUENTA: sin sesión es 401 aunque el venue admita invitados. Se decide aquí,
   * antes de insertar nada, porque en cita el canje corre en OTRA transacción y un 401
   * tardío dejaría una reserva huérfana.
   */
  wantsCredits?: boolean
}): { ok: true; customerId: string | null } | { ok: false; code: 'CUSTOMER_AUTH_REQUIRED' | 'CUSTOMER_ID_NOT_ALLOWED' } {
  const auth = input.customerAuth ?? null
  const bodyId = typeof input.bodyCustomerId === 'string' && input.bodyCustomerId.length > 0 ? input.bodyCustomerId : null

  if (auth) {
    if (input.rejectBodyCustomerId && bodyId && bodyId !== auth.customerId) {
      return { ok: false, code: 'CUSTOMER_ID_NOT_ALLOWED' }
    }
    return { ok: true, customerId: auth.customerId }
  }

  if (input.requireAccount || input.wantsCredits) {
    return { ok: false, code: 'CUSTOMER_AUTH_REQUIRED' }
  }
  // Invitado. El bodyId se descarta a propósito: sin sesión no liga nada.
  return { ok: true, customerId: null }
}

async function resolveVenueBySlug(venueSlug: string) {
  const venue = await prisma.venue.findFirst({
    where: { slug: venueSlug, active: true },
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      type: true,
      timezone: true,
      website: true,
      phone: true,
    },
  })
  if (!venue) throw new NotFoundError('Negocio no encontrado')
  return venue
}

// `resolveActiveStripeMerchant` (aliased) + `canVenueChargeOnline` are imported from
// @/services/payments/ecommerceCapability so reservations, credit packs, the public
// venue-info endpoint and the dashboard all share one "can this venue charge?" rule.

/** Venue default used when a service carries no duration of its own. */
export const FALLBACK_SERVICE_DURATION_MIN = 60

type DurationBearingService = { id: string; duration: number | null; durationMinutes: number | null }

/**
 * Total minutes a multi-service appointment needs, and which services had no
 * duration configured.
 *
 * A service with NO duration must NEVER contribute zero minutes. It used to:
 * a 4-service booking whose priciest service had `duration = NULL` was blocked
 * on the calendar as 2h when it really took 3h, so the venue booked the next
 * client on top of it (Amaena, RES-PY45XU, 2026-07-20). Each duration-less
 * service is padded to the venue default so the window is always plausible,
 * and its id is reported so the venue can set a real duration.
 */
export function sumServiceDurations(
  services: DurationBearingService[],
  venueDefaultMin: number | null | undefined,
): { totalMinutes: number; missingDuration: string[] } {
  const fallback = venueDefaultMin ?? FALLBACK_SERVICE_DURATION_MIN
  const missingDuration: string[] = []
  const totalMinutes = services.reduce((acc, s) => {
    const own = s.duration ?? s.durationMinutes ?? null
    if (own === null) {
      missingDuration.push(s.id)
      return acc + fallback
    }
    return acc + own
  }, 0)
  return { totalMinutes, missingDuration }
}

async function previewDepositRequirement(venueId: string, body: any, settings: any) {
  if (!settings.deposits?.enabled || settings.deposits.mode === 'none') {
    return { required: false, amount: null as any }
  }

  if (settings.deposits.mode === 'card_hold') {
    throw new BadRequestError('El modo card_hold aún no está soportado para reservas públicas')
  }

  let servicePrice: number | null = null
  if (body.productId) {
    const product = await prisma.product.findFirst({
      where: { id: body.productId, venueId, active: true },
      select: { price: true },
    })
    servicePrice = product?.price ? Number(product.price) : null
  }

  return reservationService.calculateDepositAmount(settings.deposits, body.partySize ?? 1, servicePrice)
}

function getStripeChargeBounds() {
  return {
    min: Number(process.env.STRIPE_MIN_CHARGE_MXN_CENTS ?? 1000),
    max: Number(process.env.STRIPE_MAX_CHARGE_MXN_CENTS ?? 5000000),
  }
}

/** El depósito de una reservación sin cobro por servicio (una mesa) y con qué se cobra en línea: el alta y la cotización usan éste. */
async function depositoDeLaMesa(venueId: string, body: any, settings: any) {
  const { required, amount } = await previewDepositRequirement(venueId, body, settings)
  const merchant = required ? await resolveActiveStripeMerchant(venueId) : null
  // Stripe deposit bounds — only when we actually have a merchant to charge.
  if (amount && merchant) {
    const stripeAmount = toStripeAmount(amount)
    const bounds = getStripeChargeBounds()
    if (stripeAmount < bounds.min) {
      throw new BadRequestError('El deposito es menor al minimo permitido por Stripe')
    }
    if (stripeAmount > bounds.max) {
      throw new BadRequestError('El deposito excede el maximo permitido por transaccion')
    }
  }
  // `precioVariable`: lo que consuman no está en el total.
  const total = amount ?? new Prisma.Decimal(0)
  const hoy = merchant ? total : new Prisma.Decimal(0)
  const forma = total.isZero() ? 'SIN_COBRO' : merchant ? 'EN_LINEA' : 'EN_EL_LOCAL'
  const cobro: LoQueSeCotiza = { hoy, enLaCita: total.minus(hoy), total, precioVariable: true, forma }
  return { required, amount, merchant, cobro }
}

/**
 * GET /public/venues/:venueSlug/info
 *
 * Each product returned includes:
 * - `creditCost` (Phase 3) — null = follow legacy 1-credit-per-seat behavior;
 *                            number = explicit credits-per-seat for this product.
 * - `upfrontPolicy` (Phase 3) — RESOLVED policy ('required' | 'at_venue' | 'optional')
 *                                that the widget uses to decide whether to show a card
 *                                form before submitting the reservation. Already merged
 *                                with venue defaults via resolveUpfrontPolicy() so the
 *                                widget never has to reimplement the precedence logic.
 */
export async function getVenueInfo(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug } = req.params
    const venue = await resolveVenueBySlug(venueSlug)

    // Hoist settings up so we can both (a) gate public access and (b) feed
    // them into the response below — avoids a second query.
    const settings = await getReservationSettings(venue.id)

    // Hard gate — when the venue admin disabled public booking, refuse to
    // expose the catalog so the host page doesn't render a working storefront
    // that would just bounce the customer at checkout. The booking routes
    // (getAvailability/createReservation/createHold) keep rejecting.
    // hz:0e9fdf20:D1 (R4): 200 con lo mínimo y no 400: la CLIENTA de una cita que agendó el personal abre su página aquí mismo.
    if (settings.publicBooking?.enabled === false) {
      return res.json({
        name: venue.name,
        slug: venue.slug,
        phone: venue.phone,
        timezone: venue.timezone || 'America/Mexico_City',
        products: [],
        publicBooking: { enabled: false },
        canCharge: false,
      })
    }

    // Get public-safe venue info
    const venueInfo = await prisma.venue.findUnique({
      where: { id: venue.id },
      select: {
        name: true,
        slug: true,
        logo: true,
        logoFull: true, // Wide / horizontal full logo for marketing surfaces (booking page header)
        heroImageUrl: true, // Phase 7: hero photo for the public booking page
        primaryColor: true, // Phase 7: brand accent the widget consumes as --avq-accent
        reservationBranding: true, // Reservation branding overrides (merged + resolved below)
        type: true,
        address: true,
        phone: true,
        // Venue-chat mode — drives whether the booking surfaces expose a
        // "message us" affordance. RELAY = in-widget chat works; WA_ME_FALLBACK
        // = only usable if a phone exists (deep-links to wa.me); DISABLED = off.
        // The widget + host page compute `chat.canMessage` from this below.
        whatsappContactMode: true,
        products: {
          where: { active: true, type: { in: ['APPOINTMENTS_SERVICE', 'EVENT', 'CLASS'] } },
          select: {
            id: true,
            name: true,
            description: true, // Phase 7: surface short description on cards
            imageUrl: true, // Phase 7: product thumbnail
            price: true,
            duration: true,
            durationMinutes: true,
            eventCapacity: true,
            type: true,
            maxParticipants: true,
            layoutConfig: true,
            requireCreditForBooking: true,
            // New Phase 3 fields — null/inherit by default for existing products.
            creditCost: true,
            upfrontPolicy: true,
            // Category — surfaced so the booking widget can group services + render
            // category chips/headers (Booksy/Vagaro/Fresha pattern). Inactive
            // categories are filtered server-side via the where below.
            category: {
              select: { id: true, name: true, slug: true, displayOrder: true },
            },
            // Modifier groups assigned to this product (booking widget surface).
            // Mirrors Vagaro's add-on model — see venue.consumer.service.ts for the
            // sibling shape used by the dashboard consumer namespace.
            modifierGroups: {
              select: {
                displayOrder: true,
                group: {
                  select: {
                    id: true,
                    name: true,
                    description: true,
                    required: true,
                    allowMultiple: true,
                    minSelections: true,
                    maxSelections: true,
                    active: true,
                    modifiers: {
                      where: { active: true },
                      select: { id: true, name: true, price: true, durationMin: true, active: true },
                      orderBy: { name: 'asc' },
                    },
                  },
                },
              },
              orderBy: { displayOrder: 'asc' },
            },
            productStaff: {
              where: {
                venueId: venue.id,
                staffVenue: { venueId: venue.id, active: true, staff: { active: true } },
              },
              select: {
                staffVenue: {
                  select: { staff: { select: { id: true, firstName: true, lastName: true, photoUrl: true } } },
                },
              },
            },
          },
          orderBy: { name: 'asc' },
        },
      },
    })

    // Resolve upfrontPolicy per product server-side so the widget gets a
    // ready-to-use string and doesn't reimplement the precedence rules.
    const products = (venueInfo?.products ?? []).map(p => {
      const { productStaff: _productStaff, durationMinutes: _durationMinutes, ...publicProduct } = p
      return {
        ...publicProduct,
        duration: p.type === 'APPOINTMENTS_SERVICE' ? duracionDelServicio(p, settings.scheduling.defaultDurationMin) : p.duration,
        upfrontPolicy: resolveUpfrontPolicy(
          { type: p.type, upfrontPolicy: p.upfrontPolicy },
          {
            appointmentUpfrontDefault: settings.payments.appointmentUpfrontDefault,
            classUpfrontDefault: settings.payments.classUpfrontDefault,
          },
        ),
        modifierGroups: p.modifierGroups
          .filter(pg => pg.group.active)
          .map(pg => ({
            id: pg.group.id,
            name: pg.group.name,
            description: pg.group.description,
            required: pg.group.required,
            allowMultiple: pg.group.allowMultiple,
            minSelections: pg.group.minSelections,
            maxSelections: pg.group.maxSelections,
            displayOrder: pg.displayOrder,
            modifiers: pg.group.modifiers.map(m => ({
              id: m.id,
              name: m.name,
              price: Number(m.price),
              durationMin: m.durationMin,
              active: m.active,
            })),
          })),
      }
    })

    // Strip the raw reservationBranding out of the spread and expose the merged
    // `branding` (accentColor resolved from primaryColor) the widget consumes.
    const { reservationBranding, whatsappContactMode, ...venueInfoRest } = (venueInfo ?? {}) as NonNullable<typeof venueInfo> & {
      reservationBranding?: unknown
    }

    // Resolve a single `canMessage` the booking surfaces can trust: in-widget
    // chat works in RELAY mode regardless of phone; WA_ME_FALLBACK only works
    // when a phone exists to deep-link into (wa.me); DISABLED is always off.
    // Computing it here keeps the policy in one place — the widget's shadow-DOM
    // FAB and the host page's "message us" pill both read chat.canMessage rather
    // than each re-deriving the rule and risking a silent mismatch.
    const chatMode = whatsappContactMode ?? 'WA_ME_FALLBACK'
    const canMessage = chatMode === 'RELAY' || (chatMode === 'WA_ME_FALLBACK' && !!venueInfoRest.phone)

    // Can this venue actually collect money online? Drives whether the widget
    // offers reservation pre-payment and shows credit packs at all. When false,
    // the widget hides those money surfaces (free booking still works) so the
    // customer never sees a "pay"/"buy" button that would just dead-end at
    // checkout. Single source of truth: canVenueChargeOnline (Stripe Connect today).
    const [canCharge, reservationsEntitled, tableBooking] = await Promise.all([
      canVenueChargeOnline(venue.id),
      venueHasFeatureAccess(venue.id, 'RESERVATIONS'),
      mesaEnLinea(prisma, venue, settings),
    ])
    const bookingCapabilities = buildReservationBookingCapabilities({
      settings,
      reservationsEntitled,
      products: venueInfo?.products ?? [],
    })
    res.json({
      ...venueInfoRest,
      branding: mergeReservationBranding(reservationBranding, venueInfoRest.primaryColor),
      products,
      timezone: venue.timezone || 'America/Mexico_City',
      // Lista blanca: esta respuesta es ANÓNIMA. Copiar el objeto entero publicaba en
      // internet cada campo nuevo de la config — así se filtró
      // `customerApprovalNotificationRoles`. Ver `publicBookingPayload.ts`.
      publicBooking: toPublicBookingPayload(settings.publicBooking as Record<string, unknown>),
      // Lista blanca (sin cobros por no llegar ni ajustes internos). Ver `publicCancellationPolicy.ts`.
      cancellationPolicy: toPublicCancellationPolicy(settings.cancellation),
      // Venue-chat availability. `canMessage` is the single gate the booking
      // surfaces use to decide whether to render a "message us" affordance, so
      // a dead-end (no relay + no phone) never shows the customer a button that
      // only fails after they fill out the form. `mode` is exposed for clients
      // that want to branch (e.g. skip the doomed relay POST for wa.me venues).
      chat: { mode: chatMode, canMessage },
      operatingHours: settings.operatingHours,
      payments: settings.payments,
      // Whether the venue can collect money online (has a chargeable e-commerce
      // rail). Widget gate for the pre-pay step + credit-pack storefront.
      canCharge,
      // hz:dfe25992:D22: reservas de MESA en línea. `maxPartySize` es su mesa más grande, o null si sólo tiene «Máximo por horario».
      // `tableBooking: null` = su giro recibe mesas, pero no las ofrece en línea. En otro giro el campo no viene: una estética sin servicios
      // sí da horas. Quien no lo conoce, sigue como antes.
      ...(recibeMesas(venue.type) ? { tableBooking } : {}),
      // Scheduling window — exposed so the date picker caps exactly at the
      // venue's booking horizon instead of a hardcoded default. The server
      // already enforces these (enforceBookingWindow); exposing them keeps the
      // UI from offering dates the server rejects (or hiding valid ones).
      scheduling: {
        maxAdvanceDays: settings.scheduling.maxAdvanceDays,
        minNoticeMin: settings.scheduling.minNoticeMin,
        autoConfirm: settings.scheduling.autoConfirm,
      },
      ...bookingCapabilities,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * GET /public/venues/:venueSlug/availability
 *
 * Query params (single-day mode — legacy):
 * - date         YYYY-MM-DD in venue timezone (required if no dateFrom)
 * - productId    optional: scope to one product
 * - duration     optional: override slot duration in minutes
 * - partySize    optional: party-size-aware filtering
 * - type         optional: 'class' | 'appointment'
 *
 * Query params (range mode — used by /clases date-first listing):
 * - dateFrom     YYYY-MM-DD inclusive
 * - dateTo       YYYY-MM-DD inclusive (capped to dateFrom + 60d)
 * - type         must be 'class' (range mode only supports class sessions today)
 *
 * Range-mode response: `{ dateFrom, dateTo, slots: [...] }` flat sorted by startsAt.
 * Each slot includes `productId` + `productName` so the listing UI can label cards.
 */
export async function getAvailability(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug } = req.params
    const venue = await resolveVenueBySlug(venueSlug)
    const { date, dateFrom, dateTo, duration, partySize, staffId, productId, productIds, includeFull, windowSemantics, type } =
      req.query as any

    const settings = await getReservationSettings(venue.id)
    // Hard gate: when the venue admin has flipped public booking off in
    // settings, the availability endpoint returns nothing. We don't want to
    // leak the schedule (or worse, allow holds/reservations) when the venue
    // intentionally went private. This mirrors createReservation below.
    if (settings.publicBooking?.enabled === false) {
      throw new BadRequestError('Las reservaciones en línea están deshabilitadas para esta sucursal.')
    }
    const tz = venue.timezone || 'America/Mexico_City'

    // Whitelist the type filter so junk values don't trigger arbitrary code paths.
    const flowType: 'class' | 'appointment' | null = type === 'class' || type === 'appointment' ? type : null

    // ── Range mode (Phase 2 stretch — date-first class listing) ────────────
    // Activated when caller passes dateFrom (and implicitly dateTo). Restricted
    // to type=class so we don't accidentally fan out the operating-hours
    // computation across 60 days, which would be expensive and almost never
    // useful (appointments are picked one date at a time).
    if (dateFrom) {
      if (flowType !== 'class') {
        throw new BadRequestError('Range mode requires type=class')
      }
      // YYYY-MM-DD, +30 days when dateTo is missing, capped at +60 days. ONE reader shared with
      // `/customer/class-reservations`, so a class listed here is listed there with the same dates.
      const rango = leerRangoDelHorario(dateFrom, dateTo)
      if (!rango.ok) throw new BadRequestError(MENSAJE_DE_RANGO_DEL_HORARIO[rango.motivo])

      const onlinePercent = settings.scheduling?.onlineCapacityPercent ?? 100
      // Skip sessions that are too close to start to satisfy the venue's
      // minimum-notice policy. The customer can't book them anyway —
      // createReservation throws ValidationError once they try — so hiding
      // them here avoids a confusing "requiere X minutos de anticipacion"
      // toast after they've already picked a class.
      const minNoticeMin = settings.scheduling?.minNoticeMin ?? 0
      const earliestStart = minNoticeMin > 0 ? new Date(Date.now() + minNoticeMin * 60 * 1000) : null

      // Mirror the booking-window's other half: cap the window at
      // now + maxAdvanceDays so we don't surface classes the venue would
      // refuse to book "con tanta anticipacion".
      const maxAdvanceDays = settings.scheduling?.maxAdvanceDays ?? 0
      const latestStart = maxAdvanceDays > 0 ? new Date(Date.now() + maxAdvanceDays * 24 * 60 * 60 * 1000) : null
      const requestedEnd = rango.hasta
      const effectiveEnd = latestStart && latestStart < requestedEnd ? latestStart : requestedEnd

      // Single Prisma query across the whole window — no per-product fan-out.
      // We then enrich with the same enrolled/capacity computation used by
      // getClassSessionSlots() so response shape stays consistent.
      const sessionsRaw = await prisma.classSession.findMany({
        where: {
          venueId: venue.id,
          status: 'SCHEDULED',
          ...(productId ? { productId } : { product: { type: 'CLASS', active: true } }),
          startsAt: {
            gte: earliestStart && earliestStart > rango.desde ? earliestStart : rango.desde,
            lte: effectiveEnd,
          },
        },
        include: {
          product: { select: { id: true, name: true, imageUrl: true } },
          assignedStaff: { select: { firstName: true, lastName: true, photoUrl: true } },
          reservations: {
            where: { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
            select: { partySize: true, spotIds: true },
          },
        },
        orderBy: { startsAt: 'asc' },
      })

      // Hide sessions that fall outside the venue's CONFIGURED operating
      // hours. The normalizer falls back to a default schedule (09-22 Mon-Sat,
      // Sun closed) when the venue admin never touched operatingHours — we
      // don't want to apply that default silently here, because then a venue
      // that scheduled 6am Yoga without restricting hours would see those
      // sessions vanish from the public listing for no obvious reason.
      // Query the raw column to detect "user opted in to hours" vs "default".
      const rawSettings = await prisma.reservationSettings.findUnique({
        where: { venueId: venue.id },
        select: { operatingHours: true },
      })
      const operatingHoursConfigured = rawSettings?.operatingHours != null
      const operatingHours = settings.operatingHours ?? null
      const sessionsInHours =
        operatingHoursConfigured && operatingHours
          ? sessionsRaw.filter(s => classSessionFitsOperatingHours(s.startsAt, s.endsAt, operatingHours, tz))
          : sessionsRaw

      const slots = sessionsInHours.map(session => {
        const enrolled = session.reservations.reduce((sum, r) => sum + r.partySize, 0)
        const effectiveCapacity = Math.floor((session.capacity * onlinePercent) / 100)
        const remaining = Math.max(0, effectiveCapacity - enrolled)
        const takenSpotIds: string[] = []
        for (const r of session.reservations) {
          if (r.spotIds && r.spotIds.length > 0) takenSpotIds.push(...r.spotIds)
        }
        return {
          startsAt: session.startsAt,
          endsAt: session.endsAt,
          available: remaining > 0,
          classSessionId: session.id,
          capacity: effectiveCapacity,
          enrolled,
          remaining,
          takenSpotIds,
          instructor: session.assignedStaff ?? null,
          productId: session.product.id,
          productName: session.product.name,
          productImageUrl: session.product.imageUrl ?? null,
        }
      })

      return res.json({
        dateFrom,
        dateTo: rango.dateTo,
        slots,
      })
    }

    // ── Single-day mode (legacy + per-product flow) ────────────────────────
    // Validate product identity before any single-day catalog or availability
    // read, then use the same canonical lead throughout every branch.
    const canonicalProducts = normalizeBookedProductIds({ productId, productIds })
    const leadProductId = canonicalProducts.leadProductId

    // Branch 1: product-scoped CLASS availability (existing behavior preserved).
    if (leadProductId) {
      const product = await prisma.product.findFirst({
        where: { id: leadProductId, venueId: venue.id, active: true },
        select: { type: true },
      })

      if (product?.type === 'CLASS') {
        const onlinePercent = settings.scheduling?.onlineCapacityPercent ?? 100
        const classSlots = await availabilityService.getClassSessionSlots(venue.id, leadProductId, date!, onlinePercent, tz)
        return res.json({
          date,
          slots: classSlots.map(s => ({
            startsAt: s.startsAt,
            endsAt: s.endsAt,
            available: s.available,
            classSessionId: s.classSessionId,
            capacity: s.capacity,
            enrolled: s.enrolled,
            remaining: s.remaining,
            takenSpotIds: s.takenSpotIds ?? [],
            instructor: s.instructor ?? null,
          })),
        })
      }
    }

    // Branch 2: type=class without productId — aggregate sessions across all
    // CLASS products of the venue for a SINGLE date.
    if (flowType === 'class' && !leadProductId) {
      const onlinePercent = settings.scheduling?.onlineCapacityPercent ?? 100
      const classProducts = await prisma.product.findMany({
        where: { venueId: venue.id, active: true, type: 'CLASS' },
        select: { id: true, name: true },
      })
      const perProduct = await Promise.all(
        classProducts.map(async p => {
          const slots = await availabilityService.getClassSessionSlots(venue.id, p.id, date!, onlinePercent, tz)
          return slots.map(s => ({
            startsAt: s.startsAt,
            endsAt: s.endsAt,
            available: s.available,
            classSessionId: s.classSessionId,
            capacity: s.capacity,
            enrolled: s.enrolled,
            remaining: s.remaining,
            takenSpotIds: s.takenSpotIds ?? [],
            instructor: s.instructor ?? null,
            productId: p.id,
            productName: p.name,
          }))
        }),
      )
      const merged = perProduct.flat().sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())
      return res.json({ date, slots: merged })
    }

    // hz:dfe25992:D22: sin servicio, en un giro que recibe mesas, se pregunta por una MESA. Si no la recibe en línea, guardarla da 400.
    if (!leadProductId && recibeMesas(venue.type) && !(await mesaEnLinea(prisma, venue, settings))) {
      return res.json({ date, slots: [] })
    }

    // Branch 3 (default): operating-hours availability for appointments / services.
    const slots = await availabilityService.getAvailableSlots(
      venue.id,
      date!,
      {
        duration: duration !== undefined ? Number(duration) : undefined,
        partySize: partySize !== undefined ? Number(partySize) : undefined,
        staffId,
        productId: canonicalProducts.leadProductId,
        productIds: canonicalProducts.productIds,
        includeFull,
        windowSemantics,
        personasDeLaClienta: partySize !== undefined ? Number(partySize) : 1,
      },
      settings,
      tz,
    )

    res.json({
      date,
      slots: slots.map(s => ({
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        ...(s.available === false ? { available: false as const, reason: s.reason } : { available: true as const }),
      })),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations
 */
/**
 * Los saldos que de verdad se canjean, en el orden en que se canjean (D679, Codex código r2 #1): la clase canjea
 * `creditItemBalanceId`; la cita, la lista `creditItemBalanceIds` si viene (aunque vacía) y si no, `creditItemBalanceId`. La
 * identidad de la titular se decide con esta MISMA lista.
 */
function saldosQueSeCanjean(body: { classSessionId?: unknown; creditItemBalanceId?: unknown; creditItemBalanceIds?: unknown }): string[] {
  const suelto = typeof body.creditItemBalanceId === 'string' && body.creditItemBalanceId ? [body.creditItemBalanceId] : []
  if (body.classSessionId) return suelto
  return Array.isArray(body.creditItemBalanceIds)
    ? body.creditItemBalanceIds.filter((id: unknown): id is string => typeof id === 'string')
    : suelto
}

export async function createReservation(req: Request, res: Response, next: NextFunction) {
  let laQueYaQuedo: (() => ReturnType<typeof citaDeEseApartado>) | undefined
  try {
    const { venueSlug } = req.params
    const venue = await resolveVenueBySlug(venueSlug)

    const settings = await getReservationSettings(venue.id)

    // Check public booking is enabled
    if (!settings.publicBooking.enabled) {
      throw new BadRequestError('Las reservaciones en línea no están habilitadas')
    }

    // Fase 0.B — la identidad viene SÓLO de `req.customerAuth` (middleware
    // `authenticateCustomerOptional`, que ya rechazó tokens ajenos/inválidos/inactivos).
    // El body nunca confiere identidad: con sesión se liga al token; sin sesión y
    // con `requireAccount`, 401; sin sesión y sin `requireAccount`, invitado.
    // hz:cc60a312:D1 (Codex código r1 #1): la MISMA lista que se canjea. Con el campo suelto y la lista vacía, antes se apagaba el
    // anticipo sin canjear nada.
    const wantsCredits = saldosQueSeCanjean(req.body ?? {}).length > 0
    const identity = resolveBookingIdentity({
      customerAuth: (req as any).customerAuth,
      requireAccount: settings.publicBooking.requireAccount,
      bodyCustomerId: req.body?.customerId,
      rejectBodyCustomerId: true,
      wantsCredits,
    })
    if (!identity.ok) {
      if (identity.code === 'CUSTOMER_AUTH_REQUIRED') {
        throw new UnauthorizedError(
          wantsCredits && !settings.publicBooking.requireAccount
            ? 'Inicia sesión para pagar con tus créditos.'
            : 'Este negocio requiere iniciar sesión para reservar.',
          'CUSTOMER_AUTH_REQUIRED',
        )
      }
      throw new BadRequestError('No se acepta customerId en el cuerpo de la solicitud.', 'CUSTOMER_ID_NOT_ALLOWED')
    }
    // Se escribe el resultado (o se borra) para que ningún camino posterior lea un
    // customerId que no venga de la sesión.
    if (identity.customerId) {
      req.body.customerId = identity.customerId
    } else {
      delete req.body.customerId
    }

    // hz:a71fa74a:D7: se perdió la respuesta de la reserva y volvió a tocar: recibe la cita que ya quedó, sin otra cita, otro canje ni
    // otro aviso. Va antes de los controles: su propia cita ya llenó el horario y ya gastó su paquete.
    const numeroDeApartado: string | undefined = req.body.classSessionId
      ? undefined
      : req.body.holdId || req.body.holdIdSinConfirmar || undefined
    if (numeroDeApartado) {
      laQueYaQuedo = () => citaDeEseApartado(venue.id, numeroDeApartado, req.body.startsAt)
      const yaQuedo = await laQueYaQuedo()
      if (yaQuedo) return res.status(201).json(yaQuedo)
    }

    // Validate required fields based on config
    if (settings.publicBooking.requirePhone && !req.body.guestPhone) {
      throw new BadRequestError('El teléfono es requerido')
    }
    if (settings.publicBooking.requireEmail && !req.body.guestEmail) {
      throw new BadRequestError('El email es requerido')
    }

    // D679 (C1, C2) · el Ilimitado es personal: pagando con uno, la reserva (y su confirmación) va a nombre y contacto de la
    // titular, no del formulario. Antes de crear: así el correo y el WhatsApp de confirmación ya salen a ella.
    if (wantsCredits) {
      const titular = await titularDelPase(prisma, {
        venueId: venue.id,
        sessionCustomerId: identity.customerId,
        // Codex código r2 #1: los MISMOS saldos que va a canjear (clase o cita). Un Ilimitado que viene pero no se usa no cambia nada.
        balanceIds: saldosQueSeCanjean(req.body),
      })
      if (titular) Object.assign(req.body, titular)
    }

    let incomingHoldId: string | undefined = typeof req.body.holdId === 'string' && req.body.holdId.length > 0 ? req.body.holdId : undefined
    // hz:a71fa74a:D7: la página no supo si su apartado quedó. Vivo = es el suyo y se usa como cualquiera; si no, sigue sin apartado.
    if (!incomingHoldId && req.body.holdIdSinConfirmar) {
      const quedo = await prisma.slotHold.findFirst({
        where: { id: req.body.holdIdSinConfirmar, venueId: venue.id, expiresAt: { gt: new Date() } },
        select: { id: true },
      })
      incomingHoldId = quedo?.id
    }

    if (!req.body.classSessionId && req.body.staffId && settings.publicBooking.showStaffPicker !== true && !incomingHoldId) {
      throw new BadRequestError('La selección de profesionista no está habilitada para este negocio')
    }

    // ---- Multi-service appointments (Square pattern) -----------------------
    // Normalize the validated wire representation for controller preflights.
    // createReservation repeats this defense-in-depth check and remains the
    // sole authority for the product identity persisted in its transaction.
    const normalizedProducts = normalizeBookedProductIds({
      productId: req.body.productId,
      productIds: req.body.productIds,
    })
    const incomingProductIds = normalizedProducts.productIdsWasProvided ? normalizedProducts.productIds : []
    req.body.productId = normalizedProducts.leadProductId
    if (normalizedProducts.productIdsWasProvided) req.body.productIds = incomingProductIds
    if (incomingProductIds.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: incomingProductIds }, venueId: venue.id },
        select: { id: true, type: true, duration: true, durationMinutes: true },
      })
      if (products.length !== incomingProductIds.length) {
        throw new BadRequestError('Uno o más productos no pertenecen a esta sucursal')
      }
      if (products.some(p => p.type === 'CLASS')) {
        throw new BadRequestError('Los productos de tipo clase usan classSessionId, no productIds')
      }
      // Lead service = first picked. Sum durations for the appointment window.
      req.body.productId = req.body.productId ?? incomingProductIds[0]
      const { totalMinutes: summed, missingDuration } = sumServiceDurations(products, settings.scheduling?.defaultDurationMin)
      if (missingDuration.length > 0) {
        logger.warn(
          `[reservations] Venue ${venue.id} booked ${missingDuration.length} service(s) with no duration; ` +
            `each padded to the venue default. Set a real duration: ${missingDuration.join(', ')}`,
        )
      }
      if (summed > 0) {
        req.body.duration = summed
      } else if (req.body.startsAt && req.body.endsAt) {
        // Legacy products with NULL duration (admin saved them before the
        // dashboard form required it). /availability already used the venue
        // defaultDurationMin fallback to offer slots, so the picked
        // startsAt/endsAt window is the authoritative duration. Derive it
        // so the request keeps moving instead of dying on a stale Zod check.
        const diffMs = new Date(req.body.endsAt).getTime() - new Date(req.body.startsAt).getTime()
        const diffMin = Math.round(diffMs / 60000)
        if (diffMin >= 5) req.body.duration = diffMin
      }
    }

    // ---- Slot hold validation (Square countdown UX) ------------------------
    // If the widget passed a holdId, ensure it is still alive and matches the
    // booked window. We do NOT delete the hold here — that happens AFTER the
    // reservation row is written so a failed create doesn't strand the
    // customer with no recovery path.
    let leadProductType: string | null = null
    let leadRequiereCredito = false
    if (req.body.productId && !req.body.classSessionId) {
      const product = await prisma.product.findFirst({
        where: { id: req.body.productId, venueId: venue.id },
        select: { type: true, requireCreditForBooking: true },
      })
      leadProductType = product?.type ?? null
      leadRequiereCredito = product?.requireCreditForBooking === true
      if (leadProductType === 'CLASS') {
        throw new BadRequestError('classSessionId es requerido para reservar una clase')
      }
    }
    // hz:58b8415a:D2: «Requiere crédito para reservar» también en una cita de UN servicio (la clase lo exige en
    // createClassReservation; la de varios servicios es de hz:58b8415a:D1). Antes de apartar, crear la cita o abrir su liga de anticipo.
    if (leadRequiereCredito && incomingProductIds.length <= 1) {
      await exigirCreditoDeLosServicios(prisma, venue.id, [req.body.productId], saldosQueSeCanjean(req.body))
    }
    const normalAppointmentHold =
      incomingHoldId && leadProductType === 'APPOINTMENTS_SERVICE'
        ? await fastFailLiveHold({ venueId: venue.id, holdId: incomingHoldId })
        : null
    const legacyHold =
      incomingHoldId && !normalAppointmentHold
        ? await validateHoldForReservation({
            venueId: venue.id,
            holdId: incomingHoldId,
            startsAt: new Date(req.body.startsAt),
            endsAt: new Date(req.body.endsAt),
          })
        : null

    // After-create cleanup burns the hold best-effort. The canonical product
    // list is already co-committed by createReservation.
    async function finalizeReservationSideEffects() {
      if (legacyHold) {
        try {
          // hz:ea4f509b:D7 (A4): el apartado de una cita por pagar es de ella; este borrado no lo toca.
          await prisma.slotHold.deleteMany({
            where: { id: legacyHold.id, venueId: venue.id, ...noEsDeUnaCitaPorPagar },
          })
        } catch (error) {
          logger.warn(`[slot-hold] failed to delete hold ${legacyHold.id} (non-fatal): ${(error as Error).message}`)
        }
      }
    }

    // ---- Slot collision guard for APPOINTMENTS_SERVICE -------------------
    // Tableless studios (Mindform pattern) have no resource model to gate
    // concurrent reservations. The slot-hold endpoint (createHold) wraps its
    // own check in a per-venue advisory lock + transaction, which is the
    // strong serialization layer. This controller guard is the fallback for
    // callers that bypass the hold flow (direct API, expired hold cleared,
    // legacy embed). A small race window between count and insert remains
    // here; for Mindform-scale concurrency it's acceptable, and the hold
    // endpoint closes it for the standard widget path.
    //
    // Classes don't pass through here (handled by the classSessionId branch
    // below) and their per-session capacity guard already prevents overlap.
    if (!normalAppointmentHold && !legacyHold && !req.body.classSessionId && req.body.productId) {
      const product = await prisma.product.findFirst({
        where: { id: req.body.productId, venueId: venue.id },
        select: { type: true },
      })
      if (product?.type === 'APPOINTMENTS_SERVICE') {
        const pacingMax = isStaffAware(settings)
          ? (settings.scheduling?.pacingMaxPerSlot ?? null)
          : effectiveAppointmentPacing(settings.scheduling?.pacingMaxPerSlot)
        if (pacingMax !== null) {
          const { reservations, holds } = await countAppointmentOccupancy(prisma, {
            venueId: venue.id,
            startsAt: new Date(req.body.startsAt),
            endsAt: new Date(req.body.endsAt),
          })
          if (reservations + holds >= pacingMax) {
            throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
          }
        }
      }
    }

    // CLASS bookings use a dedicated code path with ClassSession capacity checks.
    // Pre-resolve whether the venue has a working Stripe merchant so the inner
    // function can record the right semantic on the reservation: PENDING+Stripe
    // checkout (will charge) vs CONFIRMED + amount-owed-at-venue (no Stripe yet).
    if (req.body.classSessionId) {
      const stripeMerchantPreflight = await resolveActiveStripeMerchant(venue.id)
      const reservation = await createClassReservation(
        venue.id,
        req.body,
        settings,
        !!stripeMerchantPreflight,
        ((req as any).customerAuth?.customerId as string | undefined) ?? null,
      )

      // When the class requires upfront cash AND the venue has Stripe configured,
      // the reservation landed in PENDING + depositStatus PENDING. Mint a Stripe
      // Checkout session so the customer can pay; the webhook flips the reservation
      // to CONFIRMED+PAID on payment success.
      //
      // When the venue does NOT have Stripe (graceful fallback), the reservation
      // already landed as CONFIRMED with depositAmount set + depositStatus null,
      // meaning "spot is held, customer owes $X at the venue". No checkout to mint.
      let checkoutUrl: string | null = null
      if (reservation.requiresUpfrontCash && reservation.upfrontAmount && stripeMerchantPreflight) {
        const stripeMerchant = stripeMerchantPreflight

        const stripeAmount = toStripeAmount(new Prisma.Decimal(reservation.upfrontAmount))
        const bounds = getStripeChargeBounds()
        if (stripeAmount < bounds.min) {
          throw new BadRequestError('El monto es menor al mínimo permitido por Stripe')
        }
        if (stripeAmount > bounds.max) {
          throw new BadRequestError('El monto excede el máximo permitido por transacción')
        }

        const _vatRateBps = await getVatRateBps()
        const applicationFeeAmount = calculateApplicationFeeWithVAT(stripeAmount, stripeMerchant.platformFeeBps, _vatRateBps)
        const provider = getProvider(stripeMerchant)
        // Default return target: the public booking site (book.avoqado.io/{slug}).
        // FRONTEND_URL points at the dashboard (dashboardv2.avoqado.io) which has
        // a legacy /book/{slug} route — landing the customer there after a Stripe
        // cancel surfaces an unfamiliar UI and was the source of reported confusion.
        const { successUrl, cancelUrl } = buildReservationCheckoutReturnUrls({
          bookingPublicUrl: bookingPublicUrl(),
          venueSlug,
          venueWebsite: venue.website,
          requestedSuccessUrl: req.body.successUrl,
          requestedCancelUrl: req.body.cancelUrl,
          reservationId: reservation.id,
          cancelSecret: reservation.cancelSecret,
        })

        try {
          // hz:0e9fdf20:D3: 10 s y no los ~4 min del SDK: la página se rinde a los 20 y diría que su lugar sí quedó.
          const session = await conPlazo(
            provider.createCheckoutSession(stripeMerchant, {
              amount: stripeAmount,
              currency: 'mxn',
              applicationFeeAmount,
              successUrl,
              cancelUrl,
              // hz:0e9fdf20:D3: 35 min, como la cita: con 30 justos, un reintento del SDK ya queda abajo del mínimo de Stripe.
              expiresAt: new Date(Date.now() + reservationService.minutosParaPagarElAnticipo({}) * 60_000),
              customerEmail: reservation.guestEmail ?? undefined,
              metadata: {
                type: 'class_reservation',
                reservationId: reservation.id,
                venueId: venue.id,
                confirmationCode: reservation.confirmationCode,
              },
              description: `Reserva ${venue.name}`,
              statementDescriptorSuffix: 'RESERVA',
              idempotencyKey: `reservation:${reservation.id}:upfront:v1`,
              paymentMethodTypes: ['card'],
            }),
            10_000,
          )

          // Pin the EcommerceMerchant alongside the session id so refunds and
          // reconciliation always route through the same connected account.
          await prisma.reservation.update({
            where: { id: reservation.id },
            data: { checkoutSessionId: session.id, ecommerceMerchantId: stripeMerchant.id },
          })
          checkoutUrl = session.url
        } catch (error) {
          // hz:0e9fdf20:D3: sin liga nadie puede pagar este lugar (si Stripe la hizo tarde, nadie recibió su dirección y vence sola). Se
          // suelta ya. Un 400 y no un 5xx: la página toma el 5xx como «quizá sí quedó» y aquí se sabe que no.
          logger.error(`❌ [CLASS BOOKING] No se pudo abrir el pago de ${reservation.confirmationCode}`, { venueId: venue.id, error })
          if (!(await soltarClaseSinLiga({ id: reservation.id, venueId: venue.id, classSessionId: req.body.classSessionId }))) throw error
          throw new BadRequestError(
            'No pudimos abrir el pago, así que tu lugar no quedó apartado. Inténtalo otra vez.',
            'CLASS_PAYMENT_UNAVAILABLE',
          )
        }
      }

      // Burn the slot hold now that the class reservation exists.
      // Best-effort (see helper).
      await finalizeReservationSideEffects()

      // Confirmation (email + WhatsApp) for non-paid classes — free / credit /
      // pay-at-venue, which land CONFIRMED here. Paid classes are PENDING with a
      // Stripe checkout pending, so their confirmation fires from the deposit
      // webhook after payment clears (same as appointments). Without this block,
      // non-paid class reservations never got a confirmation carrying the manage
      // link: this branch returns before the appointment confirmation code below.
      // Best-effort — a mail/Meta failure must never fail a committed booking.
      if (reservation.status === 'CONFIRMED') {
        const classProduct = await prisma.product
          .findFirst({ where: { id: reservation.productId ?? undefined, venueId: venue.id }, select: { name: true } })
          .catch(() => null)
        const className = classProduct?.name ?? 'Clase'
        const tz = venue.timezone || 'America/Mexico_City'
        const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
        const dateLong = dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1)
        const time = formatInTimeZone(reservation.startsAt, tz, 'HH:mm')

        if (reservation.guestEmail) {
          try {
            await emailService.sendReservationConfirmedEmail(reservation.guestEmail, {
              customerName: reservation.guestName ?? 'Cliente',
              venueName: venue.name,
              venueSlug: venue.slug,
              confirmationCode: reservation.confirmationCode,
              cancelSecret: reservation.cancelSecret,
              dateLong,
              time,
              services: [{ name: className, modifiers: [] }],
              owedAtVenueMxn: reservation.owesAtVenue && reservation.upfrontAmount ? Number(reservation.upfrontAmount) : null,
            })
          } catch (error) {
            logger.warn(`[CLASS CONFIRM EMAIL] failed for ${reservation.confirmationCode}: ${(error as Error).message}`)
          }
        }
        if (reservation.guestPhone) {
          try {
            await sendReservationConfirmationWhatsApp(reservation.guestPhone, {
              customerName: reservation.guestName ?? 'Cliente',
              venueName: venue.name,
              date: dateLong,
              time,
              // Classes don't carry add-on modifiers; keep the clean 4-param
              // template. The class name lives in the email body.
              extras: '',
              // Feeds the optional "Gestionar mi cita" WhatsApp button.
              venueSlug: venue.slug,
              cancelSecret: reservation.cancelSecret,
            })
          } catch (error) {
            logger.warn(`[CLASS CONFIRM WHATSAPP] failed for ${reservation.confirmationCode}: ${(error as Error).message}`)
          }
        }
      }

      return res.status(201).json({
        confirmationCode: reservation.confirmationCode,
        cancelSecret: reservation.cancelSecret,
        startsAt: reservation.startsAt,
        endsAt: reservation.endsAt,
        status: reservation.status,
        depositRequired: !!reservation.requiresUpfrontCash,
        depositAmount: reservation.upfrontAmount ?? null,
        creditRedeemed: reservation.creditRedeemed || false,
        creditsUsed: reservation.creditsUsed || 0,
        // Sólo con canje: el saldo del paquete DESPUÉS de canjear (leído en la misma transacción).
        ...(reservation.creditBalance ? { creditBalance: reservation.creditBalance } : {}),
        checkoutUrl,
        // owesAtVenue: true means policy was 'required' but the venue has no Stripe
        // configured. The reservation is CONFIRMED, but the customer is expected
        // to pay `depositAmount` upon arrival. Widget can show a banner.
        owesAtVenue: !!reservation.owesAtVenue,
      })
    }

    // Phase 4: enforce ReservationSettings.payments.appointmentUpfrontDefault
    // (and per-product Product.upfrontPolicy override) for APPOINTMENT bookings.
    // The legacy settings.deposits path only covers % / fixed deposits — the
    // upfront-payment policy is a separate axis. Without this block, setting
    // "Cobro por adelantado en citas: Prepago obligatorio" was silently ignored
    // and the customer could land a CONFIRMED booking with no charge.
    //
    // When the policy resolves to 'required':
    //   • venue has Stripe → inject a synthetic settings.deposits override so
    //     the existing downstream flow creates the reservation as PENDING +
    //     mints a Checkout session for the full service price.
    //   • venue lacks Stripe → mirror the class-booking fallback: confirm the
    //     booking but stamp depositAmount + a "[PAY-AT-VENUE]" note in
    //     internalNotes (staff-only) so ops can reconcile on arrival.
    let appointmentOwesAtVenue = false
    let appointmentOwesAmount = 0
    let effectiveDeposits = settings.deposits
    // Bind the deposits decision evaluated against the public payment/rail
    // preflight to this write. Core still re-reads scheduling, auto-confirm,
    // capacity, and every non-payment setting inside its transaction.
    let paymentPolicyOverride: NonNullable<reservationService.ReservationWriteContext['paymentPolicyOverride']> = {
      deposits: effectiveDeposits,
    }
    // hz:cf6cbc51:D1 (dirección A): el cobro de la cita sale de `cobroDeLaCita`, el mismo cálculo que la página pide antes de
    // confirmar. Con créditos no hay cobro (abajo).
    let cobroCita: Awaited<ReturnType<typeof calcularCobroDeLaCita>> | null = null
    // hz:ea4f509b:D7 (A12): con lo mismo se vuelve a cotizar si los extras cambian de precio antes de abrir la liga.
    const citaACobrar = {
      ids: incomingProductIds.length > 0 ? incomingProductIds : [req.body.productId],
      personas: Number(req.body.partySize ?? 1),
      modifierSelections: req.body.modifierSelections,
      // r3 #1: sin los importes que vio (página publicada, /book del DASHBOARD, app vieja) → la regla de antes.
      // Compatibilidad r1 #1: la página de D1 sin cotización manda la marca `cobroPorServicio` y sigue la suma.
      ...(typeof req.body.aPagarHoyEsperado !== 'number' && req.body.cobroPorServicio !== true
        ? { prepagoSoloDe: req.body.productId }
        : {}),
    }
    if (req.body.productId && !req.body.classSessionId && !wantsCredits) {
      cobroCita = await calcularCobroDeLaCita(venue.id, settings, citaACobrar)
      const { cobro } = cobroCita
      revisarLoQueVio(req.body, cobro)
      // r5 #8: el saldo se guarda en una columna de hasta $99,999,999.99; más que eso se rechaza ANTES de apartar el horario.
      if (cobro.total.gt('99999999.99'))
        throw new BadRequestError('El total de la cita es mayor al máximo que se puede reservar en línea ($99,999,999.99).')
      effectiveDeposits = cobro.depositos
      paymentPolicyOverride = { deposits: effectiveDeposits }
      if (cobro.forma === 'EN_EL_LOCAL') {
        appointmentOwesAtVenue = true
        appointmentOwesAmount = cobro.enLaCita.toNumber()
        logger.warn(
          `⚠️ [APPOINTMENT BOOKING] venue ${venue.id} asks for payment but it cannot be charged online (${cobroCita.merchant ? 'outside Stripe limits' : 'no Stripe merchant'}) — pay at venue (owes ${appointmentOwesAmount})`,
        )
      }
    }

    // Auditoría 4: pagar con créditos ⇒ NO hay depósito (ni prepago sintético ni
    // settings.deposits). Evita la sesión de Stripe huérfana y el caso "canjeó y abandonó
    // el checkout → el job de depósitos cancela sin devolver créditos".
    if (wantsCredits) {
      effectiveDeposits = resolveDepositsWhenPayingWithCredits({ wantsCredits, deposits: effectiveDeposits })
      paymentPolicyOverride = { deposits: effectiveDeposits }
    }

    // La cita ya trae su cobro decidido (y sus límites revisados) en `cobroCita`; lo demás (mesas, créditos) sigue por aquí.
    let stripeMerchant: Awaited<ReturnType<typeof resolveActiveStripeMerchant>> | null = null
    if (cobroCita) {
      stripeMerchant = cobroCita.cobro.forma === 'EN_LINEA' ? cobroCita.merchant : null
    } else {
      const deposito = await depositoDeLaMesa(venue.id, req.body, { ...settings, deposits: effectiveDeposits })
      // hz:0e9fdf20:D4: una mesa, como la cita. Una cita con créditos no paga nada en línea y no compara.
      if (!req.body.productId) revisarLoQueVio(req.body, deposito.cobro)
      stripeMerchant = deposito.merchant

      if (deposito.required && !stripeMerchant) {
        // No Stripe rail → we can't collect the deposit online. Don't hard-block the
        // booking (that left deposit-configured-but-Stripe-less venues unable to take
        // ANY reservation). Fall back to pay-at-venue: confirm the spot and record the
        // amount owed on arrival. The dashboard now gates the deposit toggle on an active
        // Stripe Connect channel, so this is the safety net for venues configured before
        // that gate (or via API/seed).
        appointmentOwesAtVenue = true
        appointmentOwesAmount = deposito.amount ?? appointmentOwesAmount
        effectiveDeposits = { ...(effectiveDeposits ?? {}), enabled: false, mode: 'none' }
        paymentPolicyOverride = { deposits: effectiveDeposits }
        logger.warn(
          `⚠️ [BOOKING] deposit required but venue ${venue.id} has no Stripe merchant — falling back to pay-at-venue (owes ${appointmentOwesAmount})`,
        )
      }
    }

    // hz:cf6cbc51:D2: el canje de créditos de la cita va DENTRO de la transacción del alta, como en la clase. Si no alcanza o
    // falla, la cita no se crea (antes se creaba y una compensación la cancelaba, con un instante en que recepción podía
    // editarla sin cobrar). Va ANTES de cualquier depósito/sesión de Stripe: con créditos ya no existe.
    let creditRedeemed = false
    let creditsUsed = 0
    const balanceIds = saldosQueSeCanjean(req.body)
    const canjeDeLaCita =
      balanceIds.length > 0
        ? async (tx: Prisma.TransactionClient, alta: { id: string; confirmationCode: string }) => {
            const result = await redeemCreditsForReservation(tx, {
              venueId: venue.id,
              reservationId: alta.id,
              confirmationCode: alta.confirmationCode,
              balanceIds,
              creditsPerBalance: (req.body.spotIds?.length || req.body.partySize || 1) as number,
              // Fase 0.B: el dueño de los créditos es el customer de la sesión (obligatoria).
              customerId: ((req as any).customerAuth?.customerId as string | undefined) ?? null,
              customerEmail: req.body.guestEmail,
              customerPhone: req.body.guestPhone,
              expectedProductIds:
                incomingProductIds.length > 0 ? incomingProductIds : req.body.productId ? [req.body.productId] : undefined,
            })
            creditRedeemed = result.redeemed
            creditsUsed = result.creditsUsed
          }
        : undefined

    // Lo que se guardaría de la cita: el alta de hoy y la cita por pagar (hz:ea4f509b:D7) usan lo mismo.
    const datosDeLaCita: reservationService.CreateReservationInput = {
      startsAt: req.body.startsAt,
      endsAt: req.body.endsAt,
      duration: req.body.duration,
      channel: 'WEB' as const,
      customerId: req.body.customerId,
      guestName: req.body.guestName,
      guestPhone: req.body.guestPhone,
      guestEmail: req.body.guestEmail,
      partySize: req.body.partySize,
      productId: normalizedProducts.leadProductId,
      productIds: normalizedProducts.productIdsWasProvided ? incomingProductIds : undefined,
      assignedStaffId: req.body.staffId,
      specialRequests: req.body.specialRequests,
      modifierSelections: req.body.modifierSelections,
    }
    // hz:cf6cbc51:D2 r5: con el canje dentro del alta, un saldo que recepción está ajustando puede agotar los reintentos. Ese 409
    // genérico la página lo leía como «Este horario ya no está disponible» y soltaba el horario, que sigue libre: se dice lo que
    // pasó, con código propio, y la cita no se guardó (su apartado sigue vivo).
    let reservation: Awaited<ReturnType<typeof reservationService.createReservation>>
    try {
      // hz:ea4f509b:D7: la cita con anticipo en línea sólo existe pagada. Aquí se abre su cita por pagar (apartado, fila y liga) y
      // la `Reservation` la crea el pago. Sólo si TODOS sus servicios son citas (A11), sin créditos y con cobro en línea por Stripe.
      if (
        cobroCita?.cobro.forma === 'EN_LINEA' &&
        stripeMerchant &&
        !canjeDeLaCita &&
        cobroCita.encontrados.every(servicio => servicio.type === 'APPOINTMENTS_SERVICE')
      ) {
        const abrir = async (cotizada: NonNullable<typeof cobroCita>, comercio: NonNullable<typeof stripeMerchant>) => {
          const abierta = await abrirCitaPorPagar({
            venue: { id: venue.id, slug: venue.slug, website: venue.website },
            data: datosDeLaCita,
            contexto: {
              paymentPolicyOverride: { deposits: cotizada.cobro.depositos },
              cobroAceptado: cobroAceptadoDe(cotizada.cobro) as unknown as Prisma.InputJsonValue,
              ...(req.body.windowSemantics === 'base' ? { windowSemantics: 'base' as const } : {}),
            },
            holdId: normalAppointmentHold?.id ?? null,
            customerId: req.body.customerId,
            fingerprint: null,
            merchant: comercio,
            depositAmount: cotizada.cobro.hoy,
            extrasCotizados: cotizada.extras,
            requestedSuccessUrl: req.body.successUrl,
            requestedCancelUrl: req.body.cancelUrl,
            customerEmail: req.body.guestEmail,
            description: `Reserva ${venue.name}`,
          })
          // La MISMA forma de hoy (el WIDGET publicado no nota nada). Sin correo ni WhatsApp: el aviso lo manda el pago.
          return res.status(201).json({
            confirmationCode: abierta.checkout.confirmationCode,
            cancelSecret: abierta.checkout.cancelSecret,
            startsAt: datosDeLaCita.startsAt,
            endsAt: new Date(abierta.bloque.finalEndsAt),
            status: 'PENDING',
            depositRequired: true,
            depositAmount: cotizada.cobro.hoy,
            creditRedeemed: false,
            creditsUsed: 0,
            checkoutUrl: abierta.checkoutUrl,
            owesAtVenue: false,
            cobro: cobroParaLaPagina(cotizada.cobro),
          })
        }
        try {
          return await abrir(cobroCita, stripeMerchant)
        } catch (error) {
          if (!(error instanceof ExtrasCambiaron)) throw error
          // A12: un extra cambió de precio entre la cotización y el ensayo. La página nueva manda lo que vio y sabe volver a
          // preguntar con el 409. La publicada no lo manda y lee todo 409 como «horario ocupado» (suelta el horario): a ella se le
          // vuelve a cotizar y se abre una vez más; si vuelve a cambiar, el 503 que conserva su formulario (F3).
          const recotizada = await calcularCobroDeLaCita(venue.id, settings, citaACobrar)
          const mandoLoQueVio = typeof req.body.aPagarHoyEsperado === 'number' || typeof req.body.aPagarEnLaCitaEsperado === 'number'
          if (mandoLoQueVio) throw importeCambiado(recotizada.cobro)
          if (recotizada.cobro.forma !== 'EN_LINEA' || !recotizada.merchant) throw ocupadoAlGuardar()
          try {
            return await abrir(recotizada, recotizada.merchant)
          } catch (otraVez) {
            if (otraVez instanceof ExtrasCambiaron) throw ocupadoAlGuardar()
            throw otraVez
          }
        }
      }
      reservation = await reservationService.createReservation(venue.id, datosDeLaCita, {
        writeOrigin: 'PUBLIC',
        paymentPolicyOverride,
        // hz:cf6cbc51:D1 («Guardar lo aceptado»): lo que la clienta vio y aceptó, en la misma escritura de la cita.
        ...(cobroCita ? { cobroAceptado: cobroAceptadoDe(cobroCita.cobro) as unknown as Prisma.InputJsonValue } : {}),
        ...(req.body.windowSemantics === 'base' ? { windowSemantics: req.body.windowSemantics } : {}),
        ...(normalAppointmentHold ? { appointmentHoldId: normalAppointmentHold.id } : {}),
        ...(numeroDeApartado ? { numeroDeApartado } : {}),
        ...(canjeDeLaCita ? { enLaMismaTransaccion: canjeDeLaCita } : {}),
      })
    } catch (error) {
      // 503 y no 409 (Codex D2 r6 #1): la página vieja lee todo 409 de cita como «horario ocupado» y suelta el apartado; un 503
      // lo enseña como error y deja el formulario. La página nueva lo reconoce por el código.
      if (esConflictoPersistente(error)) throw ocupadoAlGuardar()
      throw error
    }

    // Owes-at-venue fallback (policy=required + no Stripe merchant): the
    // reservation was just created CONFIRMED with no deposit. Stamp the
    // expected amount + a "[PAY-AT-VENUE]" note so ops can reconcile on arrival.
    // The note is for the business: it goes to internalNotes (dashboard/POS only),
    // never to specialRequests, which is the customer's own text and is shown back
    // to her in "Gestionar reserva" (hz:cf6cbc51:D7).
    if (appointmentOwesAtVenue && appointmentOwesAmount > 0) {
      // D1: también llega aquí sin Stripe o fuera de sus límites, no sólo «sin Stripe configurado».
      const ownerNote = `[PAY-AT-VENUE] Cliente debe $${appointmentOwesAmount} al llegar (no se pudo cobrar en línea)`
      const mergedInternalNotes = [reservation.internalNotes ?? null, ownerNote].filter(Boolean).join(' • ') || null
      const creada = reservation
      // hz:0e9fdf20:D1: si el personal ya le pidió un anticipo, ese importe no se pisa.
      reservation = await prisma.reservation
        .update({
          where: { id: creada.id, depositRequestedAt: null },
          data: {
            depositAmount: new Prisma.Decimal(appointmentOwesAmount),
            internalNotes: mergedInternalNotes,
          },
          include: {
            customer: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
            table: { select: { id: true, number: true, capacity: true } },
            product: { select: { id: true, name: true, price: true } },
            assignedStaff: { select: { id: true, firstName: true, lastName: true } },
          },
        })
        .catch(error => {
          if (error?.code === 'P2025') return creada
          throw error
        })
    }

    let checkoutUrl: string | null = null
    if (reservation.depositAmount && stripeMerchant) {
      const stripeAmount = toStripeAmount(reservation.depositAmount)
      const _vatRateBps = await getVatRateBps()
      const applicationFeeAmount = calculateApplicationFeeWithVAT(stripeAmount, stripeMerchant.platformFeeBps, _vatRateBps)
      const provider = getProvider(stripeMerchant)
      // Default return target: the public booking site (book.avoqado.io/{slug}).
      // FRONTEND_URL points at the dashboard which has only a legacy /book/{slug}
      // route — landing the customer there after a Stripe cancel surfaces an
      // unfamiliar UI. Widget can still request an allowlisted return origin.
      const { successUrl, cancelUrl } = buildReservationCheckoutReturnUrls({
        bookingPublicUrl: bookingPublicUrl(),
        venueSlug,
        venueWebsite: venue.website,
        requestedSuccessUrl: req.body.successUrl,
        requestedCancelUrl: req.body.cancelUrl,
        reservationId: reservation.id,
        cancelSecret: reservation.cancelSecret,
      })
      const session = await provider.createCheckoutSession(stripeMerchant, {
        amount: stripeAmount,
        currency: 'mxn',
        applicationFeeAmount,
        successUrl,
        cancelUrl,
        expiresAt: reservation.depositExpiresAt ?? new Date(Date.now() + 30 * 60_000),
        customerEmail: reservation.guestEmail ?? undefined,
        metadata: {
          type: 'reservation_deposit',
          reservationId: reservation.id,
          venueId: venue.id,
          confirmationCode: reservation.confirmationCode,
        },
        description: `Reserva ${venue.name}`,
        statementDescriptorSuffix: 'RESERVA',
        idempotencyKey: reservation.idempotencyKey ?? `reservation:${reservation.id}:deposit:v1`,
        paymentMethodTypes: ['card'],
      })

      // Pin the EcommerceMerchant alongside the session id so refunds and
      // reconciliation always route through the same connected account.
      // hz:cf6cbc51:D1 r5 #1: sólo si la cita SIGUE esperando su anticipo. Si el barrido la venció mientras Stripe contestaba, la
      // liga recién hecha se vence y la clienta no recibe nada que pagar. La misma llave da la misma sesión: si el barrido ya la
      // instaló, ésta también pasa. r6 #1: RECEPCIÓN pudo confirmarla a mano en ese rato; con el anticipo pendiente, sigue valiendo.
      const vencerLaLigaYRechazar = async (): Promise<never> => {
        await provider
          .expireAuthorizationCheckout(stripeMerchant, session.id)
          .catch(error =>
            logger.warn(`⚠️ [RESERVATION DEPOSIT] No se pudo vencer la liga ${session.id} de la reserva ${reservation.id}`, { error }),
          )
        throw new ConflictError(
          'Se terminó el tiempo para pagar el anticipo y se liberó el horario. Vuelve a elegir tu horario.',
          'APPOINTMENT_DEPOSIT_EXPIRED',
        )
      }
      // r8 #1: la liga vale mientras la cita siga viva (pendiente, confirmada o con su llegada registrada) y el anticipo pendiente;
      // una regla para el guardado y la relectura.
      const VIVA: ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN']
      const instalada = await prisma.reservation.updateMany({
        where: {
          id: reservation.id,
          venueId: venue.id,
          status: { in: VIVA },
          depositStatus: 'PENDING',
          OR: [{ checkoutSessionId: null }, { checkoutSessionId: session.id }],
        },
        data: { checkoutSessionId: session.id, ecommerceMerchantId: stripeMerchant.id },
      })
      if (instalada.count === 0) await vencerLaLigaYRechazar()
      reservation = await prisma.reservation.findFirstOrThrow({
        where: { id: reservation.id, venueId: venue.id },
        include: {
          customer: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
          table: { select: { id: true, number: true, capacity: true } },
          product: { select: { id: true, name: true, price: true } },
          assignedStaff: { select: { id: true, firstName: true, lastName: true } },
        },
      })
      // r6 #2 + r7 #2: si después de instalarla la cita murió (cancelada, no-show, completada) o su anticipo dejó de estar pendiente,
      // la clienta no recibe una liga para pagarla. Acepta lo mismo que el guardado.
      if (!VIVA.includes(reservation.status as ReservationStatus) || reservation.depositStatus !== 'PENDING') await vencerLaLigaYRechazar()
      checkoutUrl = session.url
    }

    // hz:dfe25992:D34: el negocio se entera de su reserva de mesa. Sin esperarlo; con depósito, el aviso sale al pagarse. Antes de
    // cualquier otra espera: su liga ya sirve, y un cambio suyo no debe formarse primero.
    void avisarMesaEnLinea(reservation.id, { tipo: 'NUEVA' })

    // Burn the slot hold now that the reservation exists. Best-effort —
    // failures are logged but do not poison the committed booking response.
    await finalizeReservationSideEffects()

    // Booking confirmation email — only fires when the reservation is already
    // CONFIRMED at this point (no-deposit flow OR pay-at-venue). For the
    // Stripe deposit path the reservation is PENDING here and the email is
    // fired by the deposit webhook after payment succeeds, to avoid sending
    // "confirmed" mail for a booking that may still be abandoned at checkout.
    // hz:cf6cbc51:D1 r7 #1: con liga de pago, el aviso lo manda el pago aunque RECEPCIÓN ya la haya confirmado mientras Stripe
    // contestaba (si no, «Reservación confirmada» salía antes de pagar, y otra vez al pagar).
    const avisarYa = reservation.status === 'CONFIRMED' && !checkoutUrl
    if (avisarYa && reservation.guestEmail) {
      try {
        const allProductIds = incomingProductIds.length > 0 ? incomingProductIds : reservation.productId ? [reservation.productId] : []
        const products =
          allProductIds.length > 0
            ? await prisma.product.findMany({
                where: { id: { in: allProductIds }, venueId: venue.id },
                select: { id: true, name: true },
              })
            : []
        // Preserve customer's pick order: products[] comes back unordered.
        const nameById = new Map(products.map(p => [p.id, p.name]))
        // Fetch picked modifiers for this reservation so the email shows the
        // full breakdown (e.g. "Manicura tradicional + Esmalte de color +$150").
        const modifierRows = await prisma.reservationModifier.findMany({
          where: { reservationId: reservation.id },
          select: { productId: true, name: true, quantity: true, price: true },
          orderBy: { createdAt: 'asc' },
        })
        const modifiersByProduct = new Map<string, Array<{ name: string; quantity: number; price: number }>>()
        for (const m of modifierRows) {
          if (!m.name) continue
          if (!modifiersByProduct.has(m.productId)) modifiersByProduct.set(m.productId, [])
          modifiersByProduct.get(m.productId)!.push({ name: m.name, quantity: m.quantity, price: Number(m.price) })
        }
        const services = allProductIds
          .map(id => {
            const name = nameById.get(id)
            if (!name) return null
            return { name, modifiers: modifiersByProduct.get(id) ?? [] }
          })
          .filter((s): s is { name: string; modifiers: Array<{ name: string; quantity: number; price: number }> } => !!s)
        const tz = venue.timezone || 'America/Mexico_City'
        const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
        // r3 #6: en una cita, lo que se debe en el local es lo del cobro (también sin `depositAmount`, p. ej. «en el local»).
        const owedAtVenueMxn = cobroCita
          ? cobroCita.cobro.enLaCita.gt(0)
            ? cobroCita.cobro.enLaCita.toDecimalPlaces(2).toNumber()
            : null
          : reservation.depositAmount
            ? Number(reservation.depositAmount)
            : null
        await emailService.sendReservationConfirmedEmail(reservation.guestEmail, {
          customerName: reservation.guestName ?? 'Cliente',
          venueName: venue.name,
          venueSlug: venue.slug,
          confirmationCode: reservation.confirmationCode,
          cancelSecret: reservation.cancelSecret,
          dateLong: dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1),
          time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
          services,
          // Pay-at-venue case stamps depositAmount + leaves status=CONFIRMED;
          // no charge has cleared today, so it shows as "owed at venue".
          owedAtVenueMxn,
        })
      } catch (error) {
        // Email failures must NEVER fail a successful booking. The customer
        // already has cancelSecret on screen — we log and move on.
        logger.warn(`[BOOKING CONFIRM EMAIL] failed for ${reservation.confirmationCode}: ${(error as Error).message}`)
      }
    }

    // WhatsApp confirmation (parallel to email). Same best-effort posture —
    // a Meta API failure must never fail a successful booking. Routes to
    // `reservation_confirmation_with_extras` template (5 params incl. picked
    // modifiers) when there are modifiers; falls back to legacy 4-param
    // template when there aren't.
    if (avisarYa && reservation.guestPhone) {
      try {
        const allProductIds = incomingProductIds.length > 0 ? incomingProductIds : reservation.productId ? [reservation.productId] : []
        const modifierRows = await prisma.reservationModifier.findMany({
          where: { reservationId: reservation.id },
          select: { name: true, quantity: true, price: true, productId: true },
          orderBy: { createdAt: 'asc' },
        })
        const tz = venue.timezone || 'America/Mexico_City'
        const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
        await sendReservationConfirmationWhatsApp(reservation.guestPhone, {
          customerName: reservation.guestName ?? 'Cliente',
          venueName: venue.name,
          date: dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1),
          time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
          extras:
            allProductIds.length > 0
              ? formatModifiersForWhatsApp(modifierRows.map(m => ({ name: m.name, quantity: m.quantity, price: Number(m.price) })))
              : '',
          // Feeds the optional "Gestionar mi cita" WhatsApp button (same
          // self-service manage link as the confirmation email).
          venueSlug: venue.slug,
          cancelSecret: reservation.cancelSecret,
        })
      } catch (error) {
        logger.warn(`[BOOKING CONFIRM WHATSAPP] failed for ${reservation.confirmationCode}: ${(error as Error).message}`)
      }
    }

    // Return only public-safe data + cancelSecret
    res.status(201).json({
      confirmationCode: reservation.confirmationCode,
      cancelSecret: reservation.cancelSecret,
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      status: reservation.status,
      // depositRequired: true means Stripe checkout was minted and the widget
      // must redirect. owesAtVenue carries depositAmount but no checkout —
      // the widget shows a "Debes $X al llegar" pill instead.
      depositRequired: !!reservation.depositAmount && !appointmentOwesAtVenue,
      depositAmount: reservation.depositAmount,
      creditRedeemed,
      creditsUsed,
      checkoutUrl,
      owesAtVenue: appointmentOwesAtVenue,
      // hz:cf6cbc51:D1: lo que pagó hoy y lo que paga en la cita, del mismo cálculo que cobró (la confirmación y el correo lo
      // enseñan tal cual). Campo nuevo y opcional: las páginas viejas lo ignoran.
      ...(cobroCita ? { cobro: cobroParaLaPagina(cobroCita.cobro) } : {}),
    })
  } catch (error) {
    // D7: el mismo envío iba al mismo tiempo y ganó el otro (chocó con el horario, el apartado o la llave): los dos reciben esa cita.
    const yaQuedo = res.headersSent ? null : await laQueYaQuedo?.().catch(() => null)
    if (yaQuedo) {
      logger.warn(`⚠️ [BOOKING] La cita ${yaQuedo.confirmationCode} ya había quedado; se contesta esa y no el error`, { error })
      return res.status(201).json(yaQuedo)
    }
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations/quote — lo que la cita paga hoy y en la cita (hz:cf6cbc51:D1, dirección A). La
 * página lo pide cada vez que cambian los servicios, los extras o las personas, y sólo lo enseña; el alta cobra lo mismo con
 * `cobroDeLaCita`. Sólo lee: no aparta ni guarda nada.
 */
export async function quoteAppointment(req: Request, res: Response, next: NextFunction) {
  try {
    const venue = await resolveVenueBySlug(req.params.venueSlug)
    const settings = await getReservationSettings(venue.id)
    if (!settings.publicBooking.enabled) throw new BadRequestError('Las reservaciones en línea no están habilitadas')
    const normalizados = normalizeBookedProductIds({ productId: req.body.productId, productIds: req.body.productIds })
    const ids = normalizados.productIdsWasProvided
      ? normalizados.productIds
      : normalizados.leadProductId
        ? [normalizados.leadProductId]
        : []
    if (ids.length === 0) {
      // hz:0e9fdf20:D4: una mesa. Sólo se sabe su depósito.
      return res.json(cobroParaLaPagina((await depositoDeLaMesa(venue.id, req.body, settings)).cobro))
    }
    // r3 #7: sólo servicios activos de este negocio que la página de reservas enseña como cita (sin clases), y ANTES de leer
    // extras: un servicio archivado o ajeno no se cotiza.
    const aLaVenta = await prisma.product.count({
      where: { id: { in: ids }, venueId: venue.id, active: true, type: { in: ['APPOINTMENTS_SERVICE', 'EVENT'] } },
    })
    if (aLaVenta !== ids.length) throw new BadRequestError('Uno o más servicios no están disponibles para reservar')
    const { cobro } = await calcularCobroDeLaCita(venue.id, settings, {
      ids,
      personas: Number(req.body.partySize ?? 1),
      modifierSelections: req.body.modifierSelections,
    })
    res.json(cobroParaLaPagina(cobro))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /public/venues/:venueSlug/reservations/:cancelSecret
 */
export async function getReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, cancelSecret } = req.params
    const leida = await leerLaLiga(venueSlug, cancelSecret)
    // hz:ea4f509b:D7 (H1): sólo lee. La cita pagada la crean el aviso de Stripe y el barrido; mientras tanto, su ficha pendiente.
    res.json(
      'reservation' in leida
        ? await respuestaDeLaReserva(leida.reservation)
        : await fichaPendiente(leida.citaPorPagar, leida.citaPorPagar.venue),
    )
  } catch (error) {
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations/:cancelSecret/deposit/checkout
 * hz:0e9fdf20:D1: la CLIENTA paga el anticipo que pidió el personal → `{ checkoutUrl }`, o `{ paid: true }` si ya estaba pagado.
 */
export async function payRequestedDeposit(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, cancelSecret } = req.params
    const venue = await resolveVenueBySlug(venueSlug)
    const reservation = await reservationService.getReservationByCancelSecret(venueSlug, cancelSecret)
    const { successUrl, cancelUrl } = buildReservationCheckoutReturnUrls({
      bookingPublicUrl: bookingPublicUrl(),
      venueSlug,
      venueWebsite: venue.website,
      requestedSuccessUrl:
        sanitizeReservationReturnUrl(req.body.successUrl, { venueWebsite: venue.website }) ??
        ligaDeLaReserva(venue.slug, reservation.cancelSecret),
      requestedCancelUrl: req.body.cancelUrl,
      reservationId: reservation.id,
    })
    res.json(await ligaParaPagarElAnticipo({ venueId: venue.id, reservationId: reservation.id, successUrl, cancelUrl }))
  } catch (error) {
    next(error)
  }
}

/**
 * Cuántas clases del paquete se le devolverían si cancela con este porcentaje. Canje por canje, con la misma regla que la
 * devolución (D679, N14): un Ilimitado regresa completo, salvo que su compra ya se haya reembolsado (Codex código r1 #7: ese saldo
 * está anulado). Lo usan la vista previa de la liga y la confirmación (hz:6ecaa6e1:D2, Codex r5 #1).
 */
async function clasesQueSeDevolverian(reservation: { id: string; venueId: string }, refundPercent: number, momento: Date) {
  const prisma = (await import('../../utils/prismaClient')).default
  const redeems = await prisma.creditTransaction.findMany({
    where: { venueId: reservation.venueId, reservationId: reservation.id, type: 'REDEEM' },
    select: {
      quantity: true,
      creditItemBalance: { select: { unlimited: true } },
      creditPackPurchase: { select: { status: true, expiresAt: true } },
    },
    take: 100,
  })
  const creditsUsed = redeems.reduce((sum, t) => sum + Math.abs(t.quantity), 0)
  // Codex r6 #2: una clase que regresaría a un paquete reembolsado o vencido no se puede usar: no se promete (lo mismo que
  // `devolucionUsable` cuenta después, al leer la cancelada).
  const usable = (t: (typeof redeems)[number]) =>
    t.creditPackPurchase.status !== 'REFUNDED' && (!t.creditPackPurchase.expiresAt || t.creditPackPurchase.expiresAt > momento)
  const segunLaPolitica = (t: (typeof redeems)[number]) =>
    t.creditItemBalance.unlimited ? Math.abs(t.quantity) : Math.floor((Math.abs(t.quantity) * refundPercent) / 100)
  const devolverian = redeems.reduce((sum, t) => (usable(t) ? sum + segunLaPolitica(t) : sum), 0)
  // hz:cc60a312:D1: lo que la política devolvería pero su paquete ya venció (no reembolsado): si cancela, lo pierde.
  const perdidasPorVencimiento = redeems.reduce(
    (sum, t) => (t.creditPackPurchase.status !== 'REFUNDED' && !usable(t) ? sum + segunLaPolitica(t) : sum),
    0,
  )
  return { redeems, creditsUsed, devolverian, perdidasPorVencimiento }
}

/**
 * Las clases que de verdad se le devolvieron y puede usar, al momento en que se canceló: lo dicen igual la liga de la cancelada y la
 * confirmación de cancelar (hz:6ecaa6e1:D2, Codex r7 #2: la confirmación contaba también una clase devuelta a un paquete vencido).
 */
async function clasesDevueltas(reservation: { id: string; venueId: string }, momento: Date) {
  const prisma = (await import('../../utils/prismaClient')).default
  const r = await prisma.creditTransaction.aggregate({
    where: { venueId: reservation.venueId, reservationId: reservation.id, ...devolucionUsable(momento) },
    _sum: { quantity: true },
  })
  return r._sum.quantity ?? 0
}

/** La respuesta del GET de la liga para una reserva que existe (la de siempre). */
async function respuestaDeLaReserva(reservation: ReservaDeLaLiga) {
  // Compute the cancellation/refund preview so the widget can show
  // "if you cancel now, you'll get N credits back" before confirming.
  const settings = await getReservationSettings(reservation.venueId)
  // hz:6ecaa6e1:D2: si el estudio movió la clase después de que ella reservó, cancelar o cambiarla no le cuesta hasta que empiece.
  // Una reserva ya cancelada enseña lo que se le devolvió: se calcula al momento en que se canceló, no hoy (Codex r2 #5).
  const momento = reservation.status === 'CANCELLED' && reservation.cancelledAt ? reservation.cancelledAt : new Date()
  const politica = politicaDeCancelacionDeLaReserva(settings.cancellation, reservation, momento)
  const cancellationPreview = computeCancellationPreview({
    startsAt: reservation.startsAt,
    cancellationPolicy: politica,
    ahora: momento,
  })

  const prisma = (await import('../../utils/prismaClient')).default
  const { redeems, creditsUsed, devolverian, perdidasPorVencimiento } = await clasesQueSeDevolverian(
    reservation,
    cancellationPreview.refundPercent,
    momento,
  )
  const creditsLostToExpiry = reservation.status === 'CANCELLED' ? 0 : perdidasPorVencimiento
  // Una reserva ya cancelada dice lo que DE VERDAD se le devolvió (sus devoluciones), no lo que la política de hoy daría: el negocio
  // pudo cambiarla después, o la cancelación se decidió un instante antes de lo que quedó guardado (hz:6ecaa6e1:D2, Codex r3 #1).
  // Al momento en que se canceló: un paquete que venció después no le quita lo que sí se le devolvió.
  const creditsRefundable = reservation.status === 'CANCELLED' ? await clasesDevueltas(reservation, momento) : devolverian
  const todoIlimitado = redeems.length > 0 && redeems.every(t => t.creditItemBalance.unlimited)

  // Fetch modifiers if any were selected on the reservation
  const modifierRows = await prisma.reservationModifier.findMany({
    where: { reservationId: reservation.id },
    select: { id: true, productId: true, name: true, quantity: true, price: true },
    orderBy: { createdAt: 'asc' },
  })

  // Resolve the FULL ordered service list. Multi-service appointments keep it
  // in productIds[] (a scalar array, not a relation), so `product` alone only
  // ever showed the lead service — its extra services vanished from the
  // manage/cancel page. Resolve here so the widget lists every service.
  const serviceIds = reservation.productIds?.length ? reservation.productIds : reservation.productId ? [reservation.productId] : []
  const serviceRows = serviceIds.length
    ? await prisma.product.findMany({
        where: { id: { in: serviceIds } },
        select: { id: true, name: true, price: true, duration: true },
      })
    : []
  const serviceById = new Map(serviceRows.map(p => [p.id, p] as const))
  const services = serviceIds
    .map(id => serviceById.get(id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map(p => ({ id: p.id, name: p.name, price: p.price != null ? Number(p.price) : null, duration: p.duration ?? null }))

  // Clase: la coach es la de la SESIÓN (la reserva de clase no lleva `assignedStaff`).
  const classSessionId = (reservation as any).classSessionId as string | null | undefined
  const claseConCoach = classSessionId
    ? await prisma.classSession.findUnique({
        where: { id: classSessionId },
        select: { assignedStaff: { select: { firstName: true, lastName: true } } },
      })
    : null
  // hz:0e9fdf20:D1: por qué el anticipo que pidió el personal no la deja cambiar (los mismos rechazos del cambio). Con una devolución,
  // tampoco lo que se pagó al reservar (hz:0e9fdf20:D4).
  const empezo = await empezoConAnticipo(
    prisma,
    { venueId: reservation.venueId, reservationId: reservation.id },
    reservation.startsAt,
    momento,
  )
  const noCambiaPorAnticipo = empezo
    ? 'ALREADY_STARTED'
    : !classSessionId
      ? null
      : reservation.refundStatus
        ? 'DEPOSIT_REFUNDED'
        : reservation.depositRequestedAt && reservation.depositStatus === 'PENDING'
          ? 'DEPOSIT_PENDING'
          : null

  return {
    confirmationCode: reservation.confirmationCode,
    status: reservation.status,
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    duration: reservation.duration,
    partySize: reservation.partySize,
    guestName: reservation.guestName,
    // hz:ea4f509b:D2: se abrió la liga de una reserva que se cambió de clase; ésta es la vigente. La página avisa «Tu reserva se cambió…».
    ...(reservation.abiertaConLigaDe ? { changedFrom: { confirmationCode: reservation.abiertaConLigaDe } } : {}),
    venue: reservation.venue
      ? {
          name: reservation.venue.name,
          slug: reservation.venue.slug,
          timezone: reservation.venue.timezone,
        }
      : null,
    product: reservation.product,
    services, // full ordered list for multi-service appointments (lead kept in `product`)
    assignedStaff: reservation.assignedStaff
      ? {
          firstName: reservation.assignedStaff.firstName,
          lastName: reservation.assignedStaff.lastName,
        }
      : null,
    table: reservation.table ? { number: reservation.table.number } : null,
    specialRequests: reservation.specialRequests,
    depositAmount: reservation.depositAmount,
    depositStatus: depositoParaLaClienta(reservation),
    // hz:ea4f509b:D2 (campo nuevo, opcional): la devolución del depósito, para decir «Devolución en proceso» y no «Pago recibido».
    refundStatus: reservation.refundStatus ?? null,
    // hz:0e9fdf20:D1 (R11, campos nuevos): el anticipo que pidió el personal y si ella lo puede pagar ahora, o por qué no.
    depositRequestedByStaff: reservation.depositRequestedAt != null,
    depositPayable: await depositPayable(reservation),
    // hz:0e9fdf20:D1 y D4 (opcional): si cancela con menos horas que éstas, el negocio decide si se queda con su depósito; 0 = sólo si no
    // asiste; `null` = cancelar se lo devuelve.
    ...(reservation.depositAmount && {
      depositForfeitHours: settings.cancellation.forfeitDeposit ? (politica.minHoursBeforeStart ?? 0) : null,
    }),
    // hz:0e9fdf20:D4 (campo nuevo): pagó, ya no va a ir y el negocio todavía no dice si se lo devuelve.
    depositPendingDecision:
      (reservation.status === 'CANCELLED' || reservation.status === 'NO_SHOW') &&
      (await depositoSinDecidir(prisma, { venueId: reservation.venueId, reservationId: reservation.id })),
    // hz:cf6cbc51:D1 (campo nuevo, opcional): lo que la clienta aceptó pagar en la cita, tal cual se guardó al reservar.
    // También en una clase: si se le devolvió lo que pagó, vuelve a deberse (hz:0e9fdf20:D4).
    aPagarEnLaCita: enLaCitaAceptado(reservation.cobroAceptado, reservation.status, reservation),
    cancellation: (() => {
      // `allowed` is the FULL decision (toggle + status + time window), not just
      // the venue toggle — so every frontend that reads it (widget, consumer app)
      // disables the cancel control exactly when the server would reject. Same
      // helper backs the POST guard below.
      const decision = computeCancelDecision({
        status: reservation.status,
        startsAt: reservation.startsAt,
        allowCustomerCancel: politica.allowCustomerCancel,
        minHoursBeforeStart: politica.minHoursBeforeStart,
        ahora: momento,
        empezoConAnticipo: empezo,
      })
      return {
        allowed: decision.allowed,
        reason: decision.reason,
        // Raw venue toggle kept separate so the UI can distinguish "venue never
        // allows online cancel" from "too late this time" → show contact info.
        allowCustomerCancel: settings.cancellation.allowCustomerCancel,
        minHoursBeforeStart: settings.cancellation.minHoursBeforeStart,
        creditsUsed,
        creditsRefundable,
        refundPercent: cancellationPreview.refundPercent,
        policyLabel: cancellationPreview.label,
        // D679: sólo cuando TODOS sus canjes son de un Ilimitado («Cancelar no te cuesta nada»).
        ...(todoIlimitado ? { unlimited: true } : {}),
        // hz:cc60a312:D1: campo opcional; el WIDGET ofrece «Cambiar horario» en vez de perderla.
        ...(creditsLostToExpiry > 0 ? { creditsLostToExpiry } : {}),
      }
    })(),
    // Reschedule eligibility — same window as cancel, plus the venue toggle.
    // Works for BOTH classes (swap session) and appointments (pick new slot).
    // `kind` tells the widget which mini-flow to run.
    reschedule: {
      allowed:
        settings.cancellation.allowCustomerReschedule &&
        (reservation.status === 'CONFIRMED' || reservation.status === 'PENDING') &&
        !noCambiaPorAnticipo &&
        isWithinWindow(reservation.startsAt, politica.minHoursBeforeStart, momento),
      // hz:0e9fdf20:D1 (campo nuevo, opcional): ese cambio ya se rechazaba; la página ya no lo ofrece.
      ...(noCambiaPorAnticipo ? { reason: noCambiaPorAnticipo } : {}),
      kind: (reservation as any).classSessionId ? 'class' : 'appointment',
      minHoursBeforeStart: settings.cancellation.minHoursBeforeStart,
      productId: (reservation as any).productId ?? null,
    },
    modifiers: modifierRows.map(m => ({
      id: m.id,
      productId: m.productId,
      name: m.name,
      quantity: m.quantity,
      price: Number(m.price),
    })),
    // Reserva de clase: lo que ve la pantalla «Listo» al volver de Stripe. Los lugares son los GUARDADOS (lo que eligió
    // la clienta), nunca re-buscados en el mapa vigente. Una cita no trae estos campos.
    ...(classSessionId
      ? {
          // hz:ea4f509b:D2: la página no ofrece, al cambiarla, la clase en la que ya está.
          classSessionId,
          className: reservation.product?.name ?? 'Clase',
          instructorName: instructorName(claseConCoach?.assignedStaff),
          spotIds: ((reservation as any).spotIds as string[] | undefined) ?? [],
        }
      : {}),
  }
}

type ReservaDeLaLiga = Awaited<ReturnType<typeof reservationService.getReservationByCancelSecret>>

/**
 * hz:ea4f509b:D7: la liga de la clienta (`cancelSecret`) abre su reserva o, si la cita con anticipo en línea todavía no nace, su cita
 * por pagar. Se busca en ese orden: si entre las dos lecturas la cita nació (CREADA), se vuelve a leer la reserva.
 */
async function leerLaLiga(
  venueSlug: string,
  cancelSecret: string,
): Promise<{ reservation: ReservaDeLaLiga } | { citaPorPagar: CitaPorPagarDeLaLiga }> {
  try {
    return { reservation: await reservationService.getReservationByCancelSecret(venueSlug, cancelSecret) }
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error
    const citaPorPagar = await buscarCitaPorPagar(venueSlug, cancelSecret)
    if (!citaPorPagar) throw error
    if (citaPorPagar.status === 'CREADA') {
      return { reservation: await reservationService.getReservationByCancelSecret(venueSlug, cancelSecret) }
    }
    return { citaPorPagar }
  }
}

function instructorName(staff: { firstName: string | null; lastName: string | null } | null | undefined): string | null {
  const nombre = [staff?.firstName, staff?.lastName]
    .map(p => p?.trim())
    .filter(Boolean)
    .join(' ')
  return nombre || null
}

function isWithinWindow(startsAt: Date, minHoursBefore: number | null, ahora: Date = new Date()): boolean {
  if (minHoursBefore == null) return true
  const hoursUntilStart = (startsAt.getTime() - ahora.getTime()) / 3_600_000
  return hoursUntilStart >= minHoursBefore
}

/**
 * Reason a self-service cancellation is blocked. `null` means cancellation IS
 * allowed. Frontends switch on this to show the right message (and the venue
 * contact when they must call instead).
 */
export type CancelBlockedReason = 'NOT_ALLOWED' | 'TOO_LATE' | 'NOT_CANCELLABLE_STATUS' | 'ALREADY_STARTED' | null

/**
 * SINGLE SOURCE OF TRUTH for "can the customer cancel this reservation right now?".
 *
 * Used by BOTH the GET reservation endpoint (to set `cancellation.allowed`, which
 * every frontend — booking widget, consumer app — reads to enable/disable the
 * cancel control) AND the POST cancel endpoint (the enforcement boundary). Routing
 * both through this helper guarantees the UI never offers a cancel the server will
 * reject, and the rule lives in exactly one place.
 *
 * Three gates, in order: the venue toggle, the reservation status, and the
 * time window. Returns the first failing reason so callers can message precisely.
 */
export function computeCancelDecision(args: {
  status: string
  startsAt: Date
  allowCustomerCancel: boolean
  minHoursBeforeStart: number | null
  /** El momento en que se decide (la llegada de la petición); por defecto, ahora. */
  ahora?: Date
  /** hz:0e9fdf20:D1 y D4: ya empezó y trae algo pagado en línea, sin devolver (`empezoConAnticipo`). */
  empezoConAnticipo?: boolean
}): { allowed: boolean; reason: CancelBlockedReason } {
  if (!args.allowCustomerCancel) return { allowed: false, reason: 'NOT_ALLOWED' }
  // Only future, still-active reservations can be cancelled by the customer.
  if (args.status !== 'CONFIRMED' && args.status !== 'PENDING') {
    return { allowed: false, reason: 'NOT_CANCELLABLE_STATUS' }
  }
  if (args.empezoConAnticipo) return { allowed: false, reason: 'ALREADY_STARTED' }
  if (!isWithinWindow(args.startsAt, args.minHoursBeforeStart, args.ahora)) {
    return { allowed: false, reason: 'TOO_LATE' }
  }
  return { allowed: true, reason: null }
}

/**
 * Shared reschedule guard for the 3 cancelSecret-scoped reschedule handlers.
 * Mirrors the cancellation window + venue toggle + status gate. Throws on any
 * failure so callers stay flat.
 */
/**
 * hz:ea4f509b:D2 (Codex r6 #5, r7): una regla del negocio (plazo, estado) rechazó la reserva que se leyó. Se relee una vez:
 *  - si mientras tanto RECEPCIÓN la cambió a otra clase, el rechazo habla de la de antes: 409 con la de hoy para que la página relea;
 *  - si ya quedó cancelada, no hay regla que pedir: sigue al servicio, que contesta lo que quedó (cancelar: «Cancelada», 200);
 *  - cualquier otro cambio (confirmada, llegó…) deja el rechazo real.
 * Codex r11 #6: con `llaveDelCambio` (reagendar), una reserva ya cambiada la decide el servicio, que reconoce el MISMO cambio (misma
 * llave y huella) antes que cualquier regla y contesta «listo»; otro cambio recibe ahí el mismo 409 con la de hoy.
 */
async function siLaReglaRechaza(
  reservation: { id: string; venueId: string; status: string },
  regla: () => void | Promise<void>,
  llaveDelCambio?: string,
): Promise<void> {
  try {
    await regla()
  } catch (rechazo) {
    const ahora = await (async () =>
      prisma.reservation.findFirst({
        where: { id: reservation.id, venueId: reservation.venueId },
        select: { status: true, changedToReservationId: true },
      }))().catch(() => null)
    if (ahora?.changedToReservationId) {
      if (llaveDelCambio) return
      throw await reservationService.reservaCambiada(reservation.venueId, reservation.id)
    }
    if (ahora?.status === 'CANCELLED') return
    throw rechazo
  }
}

/** hz:ea4f509b:D7: cambiar horario es de una reserva que existe. A medio pago no se ofrece (su ficha no trae `reschedule`). */
async function reservaParaCambiarHorario(venueSlug: string, cancelSecret: string): Promise<ReservaDeLaLiga> {
  const leida = await leerLaLiga(venueSlug, cancelSecret)
  if ('reservation' in leida) return leida.reservation
  if (leida.citaPorPagar.status === 'ESPERANDO_PAGO') throw new ConflictError('Termina tu pago o cancela para elegir otro horario.')
  throw new BadRequestError('Esta reservación ya no se puede cambiar.')
}

async function assertCanReschedule(
  reservation: { id: string; venueId: string; status: string; startsAt: Date; classTimeChangedAt?: Date | null },
  settings: Awaited<ReturnType<typeof getReservationSettings>>,
) {
  if (!settings.cancellation.allowCustomerReschedule) {
    throw new BadRequestError('Este negocio no permite cambiar horarios en línea. Contacta al negocio directamente.')
  }
  if (reservation.status !== 'CONFIRMED' && reservation.status !== 'PENDING') {
    throw new BadRequestError('Esta reservación ya no se puede cambiar.')
  }
  await rechazarCambioSiEmpezo(prisma, { venueId: reservation.venueId, reservationId: reservation.id }, reservation.startsAt)
  // hz:6ecaa6e1:D2: si el estudio movió la clase, el plazo se estira hasta que empiece.
  const { minHoursBeforeStart } = politicaDeCancelacionDeLaReserva(settings.cancellation, reservation)
  if (minHoursBeforeStart != null) {
    const hoursUntilStart = (reservation.startsAt.getTime() - Date.now()) / 3_600_000
    if (hoursUntilStart < minHoursBeforeStart) {
      throw new BadRequestError(
        `No puedes cambiar el horario con menos de ${settings.cancellation.minHoursBeforeStart} horas de anticipación.`,
      )
    }
  }
}

/**
 * GET /public/venues/:venueSlug/reservations/:cancelSecret/reschedule/availability?date=YYYY-MM-DD
 *
 * Appointment reschedule: offered slots of the SAME service for the given date,
 * excluding the reservation being moved (so adjacent/overlapping slots show).
 */
export async function getRescheduleAvailability(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, cancelSecret } = req.params
    const { date } = req.query as { date?: string }
    if (!date) throw new BadRequestError('date es requerido (YYYY-MM-DD)')

    const reservation = await reservaParaCambiarHorario(venueSlug, cancelSecret)
    const settings = await getReservationSettings(reservation.venueId)
    await assertCanReschedule(reservation, settings)
    if ((reservation as any).classSessionId) {
      throw new BadRequestError('Para clases, usa la disponibilidad de sesiones.')
    }

    const tz = reservation.venue?.timezone || 'America/Mexico_City'
    const productIds = reservationBookedProductIds(reservation)
    const slots = await availabilityService.getAvailableSlots(
      reservation.venueId,
      date,
      {
        productId: productIds[0],
        productIds,
        staffId: reservation.assignedStaffId ?? undefined,
        excludeReservationId: reservation.id,
        fixedDurationMin: reservation.duration,
        personasDeLaClienta: reservation.partySize,
      },
      settings,
      tz,
    )
    res.json({ date, slots: slots.map(s => ({ startsAt: s.startsAt, endsAt: s.endsAt, available: true })) })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations/:cancelSecret/reschedule/hold
 *
 * Body: { startsAt, endsAt? } — reserve the target slot for ~10 min before the
 * customer confirms. `endsAt` is optional legacy compatibility input; the server
 * derives the authoritative window from the reservation's persisted duration.
 */
export async function createRescheduleHold(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, cancelSecret } = req.params
    const reservation = await reservaParaCambiarHorario(venueSlug, cancelSecret)
    const settings = await getReservationSettings(reservation.venueId)
    await assertCanReschedule(reservation, settings)
    if ((reservation as any).classSessionId) {
      throw new BadRequestError('Las clases se reagendan eligiendo otra sesión; no requieren reservar el horario.')
    }

    const body = req.body as { startsAt: string; endsAt?: string }
    const startsAt = new Date(body.startsAt)
    const endsAt = body.endsAt === undefined ? undefined : new Date(body.endsAt)
    if (Number.isNaN(startsAt.getTime()) || (endsAt && Number.isNaN(endsAt.getTime()))) {
      throw new BadRequestError('Fechas inválidas')
    }
    if (endsAt && endsAt <= startsAt) {
      throw new BadRequestError('endsAt debe ser posterior a startsAt')
    }

    void pruneExpiredHolds()
    const hold = await mintRescheduleAppointmentHold({
      venueId: reservation.venueId,
      reservationId: reservation.id,
      requestedStartsAt: startsAt,
      requestedEndsAt: endsAt,
    })

    res.status(201).json({
      holdId: hold.id,
      expiresAt: hold.expiresAt,
      ttlSeconds: Math.floor(SLOT_HOLD_TTL_MS / 1000),
      ...(hold.staffId ? { staffId: hold.staffId } : {}),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations/:cancelSecret/reschedule
 *
 * Branches on reservation kind:
 *   - class (`classSessionId` present): cancel + rebook in another session of the same product (hz:ea4f509b:D2).
 *   - appointment: move to `{ startsAt, holdId }` of the same service (new).
 *
 * The cancellation window + venue toggle + status gate apply to both via
 * `assertCanReschedule`. A class change moves its credits and deposit to the new reservation; an appointment keeps them.
 */
export async function rescheduleReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, cancelSecret } = req.params
    const reservation = await reservaParaCambiarHorario(venueSlug, cancelSecret)
    const settings = await getReservationSettings(reservation.venueId)

    // ── Clase: cancelar y reservar en otra clase del mismo servicio (hz:ea4f509b:D2) ──
    if (reservation.classSessionId) {
      const { classSessionId, spotIds } = req.body as { classSessionId?: string; spotIds?: string[] }
      if (!classSessionId) {
        throw new BadRequestError('classSessionId es requerido')
      }
      const pedidos = Array.isArray(spotIds) ? spotIds : undefined
      // Dirección del founder (7-dic): el cambio se pide sobre la reserva que la página VIO. Si ya no es la de hoy, el servicio decide:
      // repetir el mismo cambio tras perder la respuesta es «listo»; cualquier otra cosa, 409 RESERVATION_CHANGED con la de hoy. Las
      // reglas del negocio (ventana, permitir cambios) sólo se piden a un cambio nuevo sobre la de hoy; una cancelada la contesta el 409.
      const vistaId = await reservationService.reservaVista(reservation, req.body?.expectedConfirmationCode)
      const llaveDelCambio = typeof req.body?.changeKey === 'string' ? req.body.changeKey : undefined
      if (vistaId === reservation.id && reservation.status !== 'CANCELLED') {
        await siLaReglaRechaza(reservation, () => assertCanReschedule(reservation, settings), llaveDelCambio)
      }
      // Codex r5 #6: la hora de la clase que la página enseñó; si la movieron, 409 CLASS_TIME_CHANGED (lo revisa el servicio).
      const horaVista = typeof req.body?.expectedStartsAt === 'string' ? new Date(req.body.expectedStartsAt) : undefined
      const nueva = await reservationService.rescheduleClassReservation({
        venueId: reservation.venueId,
        reservationId: vistaId,
        newClassSessionId: classSessionId,
        newSpotIds: pedidos,
        rescheduledBy: 'CUSTOMER',
        reason: req.body?.reason,
        startsAtEsperado: horaVista,
        llaveDelCambio,
      })
      return res.json({
        confirmationCode: nueva.confirmationCode,
        cancelSecret: nueva.cancelSecret,
        status: nueva.status,
        startsAt: nueva.startsAt,
        endsAt: nueva.endsAt,
        partySize: nueva.partySize,
        spotIds: nueva.spotIds,
      })
    }

    // ── Appointment reschedule (new) ──────────────────────────────────────
    const { startsAt: startsAtRaw, holdId } = req.body as { startsAt?: string; holdId?: string }
    // hz:dfe25992:D31: con apartado, esas mismas reglas las revisa el servicio bajo candado, cuando ya sabe si es la misma confirmación
    // repetida. Aquí, sin candado, la copia podía leer la hora de antes y salir rechazada por el plazo aunque su cambio ya había quedado.
    if (!holdId) await assertCanReschedule(reservation, settings)
    if (!startsAtRaw) {
      throw new BadRequestError('startsAt es requerido')
    }
    const newStartsAt = new Date(startsAtRaw)
    if (Number.isNaN(newStartsAt.getTime())) {
      throw new BadRequestError('startsAt inválido')
    }
    const updated = await reservationService.rescheduleAppointmentReservation({
      venueId: reservation.venueId,
      reservationId: reservation.id,
      newStartsAt,
      holdId,
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })
    return res.json(updated)
  } catch (error) {
    next(error)
  }
}

/**
 * Pure helper: given a reservation startsAt + venue cancellation policy, compute the
 * refund percent that WOULD apply if cancelled right now. Used both by the GET
 * preview and shown in the widget before the confirm step.
 */
function computeCancellationPreview(args: {
  startsAt: Date
  cancellationPolicy: {
    creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'
    creditFreeRefundHoursBefore: number
    creditLateRefundPercent: number
  }
  ahora: Date
}): { refundPercent: number; label: string } {
  // D679: la misma cuenta que la devolución (`porcentajeDeDevolucion`); la etiqueta, la de siempre.
  const { percent, tardia } = porcentajeDeDevolucion(args.cancellationPolicy, args.startsAt, args.ahora)
  const mode = args.cancellationPolicy.creditRefundMode
  return { refundPercent: percent, label: mode === 'TIME_BASED' ? (tardia ? 'TIME_BASED:late' : 'TIME_BASED:free') : mode }
}

/**
 * POST /public/venues/:venueSlug/reservations/:cancelSecret/cancel
 */
/**
 * La respuesta de cancelar cuando la reserva ya estaba cancelada: la misma forma. `creditsRefunded` son las clases que ya se le
 * devolvieron y puede usar, como dice su liga (hz:6ecaa6e1:D2): si se perdió la respuesta y la página repite, no dice «0».
 */
function respuestaDeYaCancelada(
  r: {
    confirmationCode: string
    status: string
    cancelledAt: Date | null
    depositStatus: string | null
    refundStatus?: string | null
  },
  creditsRefunded = 0,
) {
  return {
    confirmationCode: r.confirmationCode,
    status: r.status,
    cancelledAt: r.cancelledAt,
    depositStatus: depositoParaLaClienta(r),
    // hz:ea4f509b:D2 (campo nuevo, opcional): la devolución del depósito (PENDING = en proceso, SUCCEEDED, FAILED).
    refundStatus: r.refundStatus ?? null,
    creditsRefunded,
    refundPolicy: null,
  }
}

export async function cancelReservation(req: Request, res: Response, next: NextFunction) {
  try {
    const decididaEn = new Date() // hz:6ecaa6e1:D2 (Codex r3 #2): la llegada de la petición, antes de cualquier lectura
    const { venueSlug, cancelSecret } = req.params
    const leida = await leerLaLiga(venueSlug, cancelSecret)
    let creadaAqui: string | null = null
    if ('citaPorPagar' in leida) {
      // hz:ea4f509b:D7 (A10): a medio pago siempre se puede cancelar (todavía no hay cita). Si Stripe ya cobró, la cita se crea sin
      // confirmación y sigue la cancelación de siempre, con su política. Repetir contesta «Cancelada», como hoy.
      const c = leida.citaPorPagar
      const r = c.status === 'ESPERANDO_PAGO' ? await cancelarCitaPorPagar(c.id) : ({ estado: 'CANCELADA' } as const)
      if (r.estado === 'SIGUE_ABIERTA') throw new ServiceUnavailableError('Inténtalo de nuevo.')
      if (r.estado === 'CANCELADA') {
        return res.json(
          respuestaDeYaCancelada({
            confirmationCode: c.confirmationCode,
            status: 'CANCELLED',
            cancelledAt: c.status === 'ESPERANDO_PAGO' ? new Date() : c.updatedAt,
            // hz:fa9494ad:D8: la clienta la canceló a medio pago: no hubo depósito (la página no dice «expiró»). Si ya había vencido, EXPIRED.
            depositStatus: c.status === 'VENCIDA' ? 'EXPIRED' : null,
          }),
        )
      }
      if (r.creadaAqui) creadaAqui = r.reservationId
    }
    try {
      const reservation =
        'reservation' in leida ? leida.reservation : await reservationService.getReservationByCancelSecret(venueSlug, cancelSecret)
      res.json(await cancelarDesdeLaLiga(req, venueSlug, cancelSecret, reservation, decididaEn))
    } catch (error) {
      // A10: sólo el POST que creó la cita decide su aviso, antes de contestar. Si sigue viva (la política no deja cancelar, o un error
      // pasajero), sale su confirmación con el error de siempre; si quedó cancelada, el aviso lo relee y no sale nada.
      if (creadaAqui) await avisarCitaConfirmada(creadaAqui)
      throw error
    }
  } catch (error) {
    next(error)
  }
}

/** La cancelación de siempre de una reserva que existe; devuelve la respuesta. */
async function cancelarDesdeLaLiga(
  req: Request,
  venueSlug: string,
  cancelSecret: string,
  reservation: ReservaDeLaLiga,
  // hz:6ecaa6e1:D2 (Codex r2 #1, r3 #2): el plazo, la política y la devolución deciden con el MISMO momento: la llegada de la petición.
  decididaEn: Date,
) {
  // hz:ea4f509b:D2 (Codex r4 #1): se cancela la reserva que la página VIO. La página de antes de un cambio de clase (liga vieja, sin el
  // código de la de hoy) recibe 409 con la de hoy y no cancela la nueva.
  const vistaId = await reservationService.reservaVista(reservation, req.body?.expectedConfirmationCode)
  if (vistaId !== reservation.id) throw await reservationService.reservaCambiada(reservation.venueId, vistaId)
  // Codex r5 #1: si la que vio quedó cancelada porque la CAMBIARON (carrera con recepción entre las dos lecturas), no es «cancelada»:
  // 409 con la vigente, para que la página relea.
  if (reservation.changedToReservationId) throw await reservationService.reservaCambiada(reservation.venueId, reservation.id)
  // hz:cf6cbc51:D1 (founder, 7-dic: «como Stripe»): cancelar desde la liga es idempotente. Si la respuesta de su cancelación se
  // perdió y la página la repite (o la canceló el negocio), se contesta «Cancelada» con lo que ya quedó, sin volver a cancelar,
  // devolver clases ni mandar otro correo. Una reserva cancelada ya no está «fuera de plazo»: se salta la decisión de plazo y va al
  // servicio, que contesta «ya cancelada» con lo que hay (la devolución del depósito la termina su dueño, hz:ea4f509b:D2).
  if (reservation.status !== 'CANCELLED') {
    // Enforcement boundary — SAME helper that powers `cancellation.allowed` in the
    // GET response, so the UI never offers a cancel we reject here (and vice versa).
    const settings = await getReservationSettings(reservation.venueId)
    const politica = politicaDeCancelacionDeLaReserva(settings.cancellation, reservation, decididaEn) // hz:6ecaa6e1:D2
    const decision = computeCancelDecision({
      status: reservation.status,
      startsAt: reservation.startsAt,
      allowCustomerCancel: politica.allowCustomerCancel,
      minHoursBeforeStart: politica.minHoursBeforeStart,
      ahora: decididaEn,
      empezoConAnticipo: await empezoConAnticipo(
        prisma,
        { venueId: reservation.venueId, reservationId: reservation.id },
        reservation.startsAt,
        decididaEn,
      ),
    })
    await siLaReglaRechaza(reservation, () => {
      if (decision.allowed) return
      const minHours = settings.cancellation.minHoursBeforeStart
      throw new BadRequestError(
        decision.reason === 'TOO_LATE' && minHours != null
          ? `No se puede cancelar con menos de ${minHours} horas de anticipación. Contacta al negocio directamente.`
          : decision.reason === 'NOT_CANCELLABLE_STATUS'
            ? 'Esta reservación ya no se puede cancelar en línea. Contacta al negocio directamente.'
            : decision.reason === 'ALREADY_STARTED'
              ? CITA_EMPEZADA_CON_ANTICIPO
              : 'La cancelación en línea no está permitida. Contacta al negocio directamente.',
        decision.reason === 'ALREADY_STARTED' ? DEPOSIT_NEEDS_ANSWER : undefined,
      )
    })
    // hz:6ecaa6e1:D2 (Codex r5 #1): se cancela con lo que la página prometió. Si mientras la clienta tenía el diálogo abierto empezó
    // la clase o cruzó un plazo y ahora se devolverían menos clases, no se cancela: 409 con la cifra de hoy, para que la página relea.
    const prometidas = req.body?.expectedCreditsRefunded
    if (typeof prometidas === 'number' && prometidas > 0) {
      const { refundPercent } = computeCancellationPreview({
        startsAt: reservation.startsAt,
        cancellationPolicy: politica,
        ahora: decididaEn,
      })
      const { devolverian } = await clasesQueSeDevolverian(reservation, refundPercent, decididaEn)
      if (devolverian < prometidas) {
        throw new ConflictError(
          devolverian === 0
            ? 'Ya no se devuelven clases si cancelas ahora. Revisa y vuelve a intentarlo.'
            : `Si cancelas ahora, te devolvemos ${devolverian} clase${devolverian === 1 ? '' : 's'}, no ${prometidas}. Revisa y vuelve a intentarlo.`,
          'REFUND_CHANGED',
          { creditsRefundable: devolverian },
        )
      }
    }
  }

  let cancelled: Awaited<ReturnType<typeof reservationService.cancelReservation>>
  try {
    cancelled = await reservationService.cancelReservation(reservation.venueId, reservation.id, 'CUSTOMER', req.body?.reason, {
      decididaEn,
    })
  } catch (err) {
    // Dos cancelaciones a la vez (la página repitió la suya con la primera todavía en camino): la que pierde la carrera contesta
    // lo que quedó en vez de «ya fue modificada por otro proceso».
    const ahora = await reservationService.getReservationByCancelSecret(venueSlug, cancelSecret).catch(() => null)
    // hz:ea4f509b:D2: si la que se intentó cancelar ya no es la vigente (RECEPCIÓN la cambió de clase en ese momento), no es
    // «Cancelada»: la nueva sigue activa. 409 con la vigente, para que la página relea.
    if (ahora && (ahora.id !== reservation.id || ahora.changedToReservationId)) {
      throw await reservationService.reservaCambiada(reservation.venueId, reservation.id)
    }
    if (ahora?.status === 'CANCELLED') {
      return respuestaDeYaCancelada(ahora, await clasesDevueltas(ahora, ahora.cancelledAt ?? decididaEn))
    }
    throw err
  }
  // La canceló otro a la vez (el servicio contesta «listo» con lo que quedó): sin otro correo.
  if (cancelled.yaEstabaCancelada) {
    return respuestaDeYaCancelada(cancelled, await clasesDevueltas(reservation, cancelled.cancelledAt ?? decididaEn))
  }

  void avisarMesaEnLinea(reservation.id, { tipo: 'CANCELADA' })

  // Fire the cancellation email best-effort. Customer already has the API
  // response confirming the cancel succeeded — a mail failure shouldn't
  // change that contract.
  if (reservation.guestEmail) {
    try {
      const tz = reservation.venue.timezone || 'America/Mexico_City'
      const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
      await emailService.sendReservationCancelledEmail(reservation.guestEmail, {
        customerName: reservation.guestName ?? 'Cliente',
        venueName: reservation.venue.name,
        venueSlug: reservation.venue.slug,
        confirmationCode: reservation.confirmationCode,
        dateLong: dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1),
        time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
        reason: typeof req.body?.reason === 'string' ? req.body.reason : null,
        cancelledBy: 'CUSTOMER',
      })
    } catch (mailError) {
      logger.warn(`[CANCEL EMAIL] failed for ${reservation.confirmationCode}: ${(mailError as Error).message}`)
    }
  }

  return {
    confirmationCode: cancelled.confirmationCode,
    status: cancelled.status,
    cancelledAt: cancelled.cancelledAt,
    depositStatus: cancelled.depositStatus,
    refundStatus: cancelled.refundStatus ?? null,
    // Lo que puede usar, contado como en la liga de la cancelada (Codex r7 #2), no cada movimiento de la devolución.
    creditsRefunded: (cancelled as any).creditsRefunded ? await clasesDevueltas(reservation, cancelled.cancelledAt ?? decididaEn) : 0,
    refundPolicy: (cancelled as any).policyApplied ?? null,
  }
}

// ==========================================
// CLASS Reservation — Serializable transaction with capacity check
// ==========================================

/**
 * Fase 0.B — a qué Customer se liga una reserva de clase: SÓLO al de la sesión.
 *
 * Antes se ligaba siempre al Customer que coincidía por email/teléfono del body, aunque
 * hubiera sesión (una alumna con sesión que tecleara el email de otra quedaba ligada a la
 * otra). Y el invitado tampoco liga por contacto (auditoría 2, P1 #1): email/teléfono
 * vienen del body y el body nunca confiere identidad. La reserva invitada queda con
 * `customerId=null`, igual que la cita invitada; el portal la recupera por
 * `guestEmail`/`guestPhone` del Customer verificado (customerPortal contactFilter).
 * Pura, para probarla sola.
 */
export function resolveClassCustomerBinding(input: { sessionCustomerId: string | null | undefined }): {
  customerId: string | null
  source: 'SESSION' | 'NONE'
} {
  if (input.sessionCustomerId) return { customerId: input.sessionCustomerId, source: 'SESSION' }
  return { customerId: null, source: 'NONE' }
}

// El canje de créditos de una reserva vive en un solo lugar (D679); se re-exporta con su nombre de siempre.
export { requireSessionCustomerForCredits, redeemCreditsForReservation }

/** Exportada para las pruebas de integración (hz:fa9494ad:D1). */
export async function createClassReservation(
  venueId: string,
  body: {
    classSessionId: string
    /** La hora de la clase que enseñó la página (ISO); si ya no es la de la clase, 409 CLASS_TIME_CHANGED. */
    expectedStartsAt?: string
    guestName: string
    guestPhone: string
    guestEmail?: string
    partySize?: number
    spotIds?: string[]
    specialRequests?: string
    creditItemBalanceId?: string
    /** Lo que el CLIENTE leyó que paga hoy por todos sus lugares; si ya es otro, 409 APPOINTMENT_AMOUNT_CHANGED. */
    aPagarHoyEsperado?: number
  },
  moduleConfig: any,
  hasStripeMerchant: boolean,
  /** Fase 0.B: customerId de la sesión (req.customerAuth), o null si es invitado. */
  sessionCustomerId: string | null = null,
) {
  const requestedSpotIds = body.spotIds ?? []
  // If spotIds provided, partySize = number of spots selected
  const requestedPartySize = requestedSpotIds.length > 0 ? requestedSpotIds.length : (body.partySize ?? 1)
  const onlinePercent = moduleConfig?.scheduling?.onlineCapacityPercent ?? 100
  const autoConfirm = moduleConfig?.scheduling?.autoConfirm ?? true
  const initialStatus: ReservationStatus = autoConfirm ? 'CONFIRMED' : 'PENDING'

  const reservada = await withSerializableRetry(
    async tx => {
      // Fase 1: el gate va primero, dentro de la MISMA tx que aparta el lugar. Las clases
      // tienen su propia transacción (lock de la sesión) y no pasan por `createReservation`,
      // así que el gate del servicio de citas no las cubre.
      await assertCustomerCanCreateReservation(tx, { customerId: sessionCustomerId, venueId })
      // hz:575c6f3a:D1 (Codex código r3 #2): también con la aprobación de clientas apagada, una ficha eliminada no reserva.
      if (sessionCustomerId) await exigirClienteVivo(tx, venueId, sessionCustomerId)

      // Lock the ClassSession row and verify it exists + belongs to venue
      const session = await lockClassSession(tx, venueId, body.classSessionId)

      if (session.status !== 'SCHEDULED') {
        throw new BadRequestError('Esta sesión de clase ya no acepta reservaciones')
      }

      // hz:79185340:D6 (Codex código r2 H3): la hora que vio la clienta, bajo el candado de la clase y antes de apartar o canjear, como
      // al cambiar de clase. Este camino no reconoce envíos repetidos (no hay llave), así que no hay nada que reconocer antes.
      if (body.expectedStartsAt && session.startsAt.getTime() !== new Date(body.expectedStartsAt).getTime()) {
        throw new ConflictError('La clase cambió de hora: revisa el horario y vuelve a intentarlo.', 'CLASS_TIME_CHANGED')
      }

      // External calendar busy-block check (Google Calendar et al.).
      // Class reservations bypass `reservationService.createReservation`, so the
      // check has to be re-applied here. Class sessions are venue-master only
      // (no per-instructor staff field on the booking), so staffId stays null.
      const externalBlock = await checkExternalBusyBlock(tx, {
        venueId,
        staffId: null,
        startsAt: session.startsAt,
        endsAt: session.endsAt,
      })
      if (externalBlock) {
        throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
      }

      // Enforce admin booking-window policy (maxAdvanceDays / minNoticeMin).
      // ValidationError -> 422.
      reservationService.enforceBookingWindow(session.startsAt, moduleConfig?.scheduling)

      // Verify the product is CLASS and active
      const product = await tx.product.findFirst({
        where: { id: session.productId, venueId },
        select: { type: true, active: true, layoutConfig: true, requireCreditForBooking: true, price: true, upfrontPolicy: true },
      })
      if (!product || product.type !== 'CLASS') {
        throw new BadRequestError('El producto asociado no es una clase válida')
      }
      if (!product.active) {
        throw new BadRequestError('Este servicio ya no está disponible')
      }

      // Block booking if product requires credit and none provided
      if (product.requireCreditForBooking && !body.creditItemBalanceId) {
        throw new BadRequestError(
          'Este servicio requiere un crédito para reservar. Compra un paquete de créditos primero.',
          'CREDIT_REQUIRED_FOR_BOOKING',
        )
      }

      // Resolve effective upfront-payment policy (per-product override or venue default).
      // When 'required' and the customer is paying cash (no creditItemBalanceId), we
      // create the reservation in PENDING + depositStatus PENDING — the wrapper will
      // then create a Stripe Checkout session and the webhook flips it to CONFIRMED
      // when payment succeeds. Without this enforcement the widget could (and did)
      // skip payment entirely and land a CONFIRMED reservation for free.
      const effectiveUpfrontPolicy = resolveUpfrontPolicy(
        { type: product.type, upfrontPolicy: product.upfrontPolicy },
        {
          appointmentUpfrontDefault: moduleConfig?.payments?.appointmentUpfrontDefault,
          classUpfrontDefault: moduleConfig?.payments?.classUpfrontDefault,
        },
      )
      const willUseCredits = !!body.creditItemBalanceId
      const cashPrice = Number(product.price ?? 0)
      const policyDemandsUpfrontCash = effectiveUpfrontPolicy === 'required' && !willUseCredits && cashPrice > 0
      // Only mint a Stripe checkout when the venue actually has a working merchant.
      // Otherwise fall back to "pay at venue" semantics (CONFIRMED + amount owed).
      // This keeps venues that haven't onboarded Stripe yet from breaking when the
      // policy resolves to 'required' — the most honest behavior is "your spot is
      // held, you owe $X at the venue" rather than 400'ing the customer.
      const requiresUpfrontCash = policyDemandsUpfrontCash && hasStripeMerchant
      const total = new Prisma.Decimal(cashPrice).mul(requestedPartySize)
      const laClaseCompleta = { total, hoy: total, enLaCita: new Prisma.Decimal(0), precioVariable: false }
      const owesAtVenue = policyDemandsUpfrontCash && !hasStripeMerchant
      if (owesAtVenue) {
        logger.warn(
          `⚠️ [CLASS BOOKING] upfrontPolicy=required but venue ${venueId} has no Stripe merchant — falling back to pay-at-venue (owes ${cashPrice * requestedPartySize})`,
        )
      }

      // Sum enrolled from active reservations (under the ClassSession lock + SERIALIZABLE)
      const enrolled = await sumOccupiedSeats(tx, body.classSessionId)
      const effectiveCapacity = Math.floor((session.capacity * onlinePercent) / 100)

      if (enrolled + requestedPartySize > effectiveCapacity) {
        const available = Math.max(0, effectiveCapacity - enrolled)
        throw new ConflictError(
          `No hay suficientes lugares disponibles. Disponibles: ${effectiveCapacity - enrolled}, solicitados: ${requestedPartySize}`,
          'CLASS_FULL',
          { available },
        )
      }

      // Validate spotIds against product layout (if layout exists and spots were selected)
      if (requestedSpotIds.length > 0 && product.layoutConfig) {
        const layout = product.layoutConfig as { spots?: { id: string; enabled: boolean }[] }
        const validSpotIds = new Set((layout.spots ?? []).filter(s => s.enabled).map(s => s.id))

        for (const spotId of requestedSpotIds) {
          if (!validSpotIds.has(spotId)) {
            throw new BadRequestError(`Lugar "${spotId}" no es válido`)
          }
        }

        // Check that requested spots are not already taken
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
          throw new ConflictError(`Los lugares ${takenIds.join(', ')} ya están reservados`, 'SPOTS_TAKEN', {
            takenSpotIds: [...new Set(takenIds)],
          })
        }
      }

      // hz:fa9494ad:D1: un monto que Stripe no puede cobrar se rechaza ANTES de apartar el lugar, con el mismo mensaje de siempre, y
      // DESPUÉS de los demás rechazos (clase llena, lugar tomado: Codex r1 #2), para que la página siga recargando el horario. Antes se
      // revisaba después de guardar la reserva y cada intento dejaba un lugar tomado sin liga ni vencimiento.
      if (requiresUpfrontCash) {
        const centavos = toStripeAmount(new Prisma.Decimal(cashPrice * requestedPartySize))
        const limites = getStripeChargeBounds()
        if (centavos < limites.min) throw new BadRequestError('El monto es menor al mínimo permitido por Stripe')
        if (centavos > limites.max) throw new BadRequestError('El monto excede el máximo permitido por transacción')
        // hz:0e9fdf20:D4: como la cita: si el precio cambió con la página abierta, se le avisa y no se aparta nada.
        revisarLoQueVio(body, { ...laClaseCompleta, forma: 'EN_LINEA' }, 'Revisa el importe y vuelve a confirmar tu reserva.')
      }

      const confirmationCode = reservationService.generateConfirmationCode()

      // Ensure uniqueness
      const existing = await tx.reservation.findUnique({
        where: { venueId_confirmationCode: { venueId, confirmationCode } },
        select: { id: true },
      })
      const finalCode = existing ? reservationService.generateConfirmationCode() : confirmationCode

      // Fase 0.B: la reserva se liga SÓLO al Customer de la sesión. Antes aquí había un
      // auto-link por email/teléfono del body (query raw sobre "Customer" con phonesMatch);
      // se retiró porque el body no confiere identidad — ver resolveClassCustomerBinding.
      // El portal sigue mostrando la reserva invitada por guestEmail/guestPhone.
      const binding = resolveClassCustomerBinding({ sessionCustomerId })
      const matchedCustomer = binding.customerId ? { id: binding.customerId } : null

      // Three states for the reservation row:
      // 1. requiresUpfrontCash (policy=required + venue has Stripe): PENDING +
      //    depositStatus=PENDING + amount set. Webhook will flip to CONFIRMED+PAID
      //    after Stripe checkout succeeds.
      // 2. owesAtVenue (policy=required + venue lacks Stripe): CONFIRMED + amount
      //    set + depositStatus stays NULL. Encodes "spot held, customer owes $X
      //    at the venue" — staff/dashboard can read this combination to know the
      //    customer needs to pay on arrival.
      // 3. else (policy=at_venue/optional, or credits paid): standard CONFIRMED.
      const effectiveStatus: ReservationStatus = requiresUpfrontCash ? 'PENDING' : initialStatus
      const upfrontAmount = requiresUpfrontCash || owesAtVenue ? cashPrice * requestedPartySize : null
      const ownerAtVenueNote = owesAtVenue
        ? `[PAY-AT-VENUE] Cliente debe $${cashPrice * requestedPartySize} al llegar (no se pudo cobrar en línea)`
        : null

      const reservation = await tx.reservation.create({
        data: {
          venueId,
          confirmationCode: finalCode,
          classSessionId: body.classSessionId,
          productId: session.productId,
          startsAt: session.startsAt,
          endsAt: session.endsAt,
          // Una CLASE no lleva buffer post-servicio (es de citas): el bloque de
          // agenda coincide con la sesión.
          blockedEndsAt: session.endsAt,
          duration: session.duration,
          status: effectiveStatus,
          channel: 'WEB',
          customerId: matchedCustomer?.id ?? null,
          guestName: body.guestName,
          guestPhone: body.guestPhone,
          guestEmail: body.guestEmail ?? null,
          partySize: requestedPartySize,
          spotIds: requestedSpotIds,
          // La nota es del negocio (notas internas); la clienta sólo ve su propio texto (hz:cf6cbc51:D7).
          specialRequests: body.specialRequests ?? null,
          internalNotes: ownerAtVenueNote,
          depositAmount: upfrontAmount,
          depositStatus: requiresUpfrontCash ? 'PENDING' : null,
          // hz:0e9fdf20:D4: la clase se paga completa. `upfrontAmount` no sirve: también se llena con «paga en el estudio».
          ...(requiresUpfrontCash && {
            cobroAceptado: cobroAceptadoDe(laClaseCompleta) as unknown as Prisma.InputJsonValue,
          }),
          confirmedAt: requiresUpfrontCash ? null : autoConfirm ? new Date() : null,
          statusLog: [
            {
              status: effectiveStatus,
              at: new Date().toISOString(),
              by: null,
              ...(owesAtVenue ? { note: 'pay-at-venue', amountOwed: cashPrice * requestedPartySize } : {}),
            },
          ],
        },
      })

      // ---- Credit redemption (if creditItemBalanceId provided) ----
      // Charges N credits where N = requestedPartySize (one credit per seat).
      let creditRedeemed = false
      let creditsUsed = 0
      let creditBalance: SaldoDespuesDelCanje | undefined
      if (body.creditItemBalanceId) {
        // Fase 0.B: los créditos son SÓLO del customer de la sesión; sin sesión → 401. Mismo canje que la cita (D679).
        const canje = await redeemCreditsForReservation(tx, {
          venueId,
          reservationId: reservation.id,
          confirmationCode: reservation.confirmationCode,
          balanceIds: [body.creditItemBalanceId],
          creditsPerBalance: requestedPartySize,
          customerId: sessionCustomerId,
          expectedProductIds: [session.productId],
          contexto: 'CLASE',
        })
        creditBalance = canje.balances?.[0]

        creditRedeemed = true
        creditsUsed = requestedPartySize
        logger.info(
          `✅ [CREDIT REDEEM] ${requestedPartySize} credit(s) redeemed for reservation ${reservation.confirmationCode} | balance=${body.creditItemBalanceId}`,
        )
      }

      logger.info(
        `✅ [CLASS BOOKING] Created ${reservation.confirmationCode} | venue=${venueId} session=${body.classSessionId} party=${requestedPartySize} enrolled=${enrolled}→${enrolled + requestedPartySize}/${effectiveCapacity}${creditRedeemed ? ` (${creditsUsed} credit${creditsUsed > 1 ? 's' : ''})` : ''}`,
      )

      // ---- Google Calendar push outbox (Phase 2 — spec §14.2) ----
      // One event per class, not per attendee. Enqueue UPDATE_ROSTER (debounced
      // 30s) so the worker coalesces multiple attendee mutations into a single
      // events.patch on the class's pushed event. No per-reservation CREATE.
      const classSession = await tx.classSession.findUnique({
        where: { id: body.classSessionId },
        select: { assignedStaffId: true },
      })
      if (classSession) {
        const classTargets = await resolveClassSessionPushTargets(tx, {
          venueId,
          assignedStaffId: classSession.assignedStaffId ?? null,
        })
        if (classTargets.length > 0) {
          await enqueuePush(tx, {
            source: { kind: 'class', classSessionId: body.classSessionId },
            venueId,
            operation: 'UPDATE_ROSTER',
            targetConnectionIds: classTargets.map(t => t.id),
            debounceUntil: new Date(Date.now() + 30_000),
          })
          // Debounced — sweeper publishes after window. No immediate RMQ push.
        }
      }
      await enqueuePassSessionSync(tx, venueId, body.classSessionId)

      return { ...reservation, creditRedeemed, creditsUsed, creditBalance, requiresUpfrontCash, owesAtVenue, upfrontAmount }
    },
    { reintentarInterbloqueo: true, etiqueta: 'createClassReservation' },
  )

  // Igual que una cita en línea: sin persona del negocio, porque la hizo la clienta (hz:dfe25992:D15).
  logAction({
    staffId: null,
    venueId,
    action: 'RESERVATION_CREATED',
    entity: 'Reservation',
    entityId: reservada.id,
    data: { status: reservada.status, confirmationCode: reservada.confirmationCode },
  })
  return reservada
}

// ==========================================
// SLOT HOLD ENDPOINTS (Square countdown UX)
// ==========================================

/** TTL for a fresh slot hold. Square uses 10 minutes; we mirror that so the
 *  customer has enough time to fill the form without holding inventory hostage
 *  if they abandon. The widget reads expiresAt from the response and renders
 *  "Cita reservada durante 9:56" against it. */
/** Lazy cleanup threshold — sweep holds older than this past their expiry.
 *  Cheap, runs from the same path as availability so we don't need a cron. */
const SLOT_HOLD_GC_BUFFER_MS = 60 * 60 * 1000

/** Best-effort sweep of long-expired holds. Called from any path that scans
 *  holds anyway (createHold, getAvailability) so the table can't grow without
 *  bound. We swallow errors — the actual hold-validation queries already
 *  filter by expiresAt > NOW() so a backlog of dead rows just costs a bit
 *  of disk, never breaks correctness. */
async function pruneExpiredHolds(): Promise<void> {
  try {
    await prisma.slotHold.deleteMany({
      where: { expiresAt: { lt: new Date(Date.now() - SLOT_HOLD_GC_BUFFER_MS) } },
    })
  } catch (error) {
    logger.warn(`[slot-hold] cleanup failed (non-fatal): ${(error as Error).message}`)
  }
}

/**
 * POST /public/venues/:venueSlug/reservations/hold
 *
 * Body: { startsAt, endsAt, productId?, productIds?, classSessionId?, partySize? }
 *
 * Creates a SlotHold row with TTL=10min and returns its id+expiresAt so the
 * widget can pass both into createReservation. Normal appointment holds use the
 * atomic Release A mint/consume protocol; legacy class and generic holds retain
 * their existing validation and post-commit cleanup until client coordination.
 *
 * Validations:
 *   - venue exists + has public booking enabled
 *   - startsAt < endsAt + endsAt within ~24h of startsAt (sanity)
 *   - productIds (if present) all belong to venue + non-CLASS
 *   - classSessionId (if present) belongs to venue
 */
export async function createHold(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug } = req.params
    const venue = await resolveVenueBySlug(venueSlug)

    const settings = await getReservationSettings(venue.id)
    if (!settings.publicBooking.enabled) {
      throw new BadRequestError('Las reservaciones en línea no están habilitadas')
    }

    const body = req.body as {
      startsAt: string
      endsAt: string
      productId?: string
      productIds?: string | string[]
      classSessionId?: string
      partySize?: number
      fingerprint?: string
      staffId?: string
      modifierSelections?: { productId: string; modifierId: string; quantity?: number }[]
      windowSemantics?: 'base'
      holdId?: string
    }

    const startsAt = new Date(body.startsAt)
    const endsAt = new Date(body.endsAt)
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      throw new BadRequestError('Fechas inválidas')
    }
    if (endsAt <= startsAt) {
      throw new BadRequestError('endsAt debe ser posterior a startsAt')
    }
    if (endsAt.getTime() - startsAt.getTime() > 24 * 60 * 60 * 1000) {
      throw new BadRequestError('Ventana de reserva excede 24 horas')
    }
    if (startsAt.getTime() < Date.now() - 5 * 60 * 1000) {
      throw new BadRequestError('No se puede reservar un horario en el pasado')
    }

    // Before productId was accepted by this schema, class holds could carry a
    // shared-client scalar that validation stripped. Preserve that behavior:
    // only an explicit productIds field opts a class hold into list validation.
    const scalarProductId = body.classSessionId && body.productIds === undefined ? undefined : body.productId
    const { productIds } = normalizeBookedProductIds({ productId: scalarProductId, productIds: body.productIds })
    if (!body.classSessionId && productIds.length === 0) {
      throw new BadRequestError('Selecciona un producto de cita o una sesión de clase')
    }
    const isAppointmentHold = !body.classSessionId && productIds.length > 0
    if (!isAppointmentHold && productIds.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: productIds }, venueId: venue.id },
        select: { id: true, type: true },
      })
      if (products.length !== productIds.length) {
        throw new BadRequestError('Uno o más productos no pertenecen a esta sucursal')
      }
      if (products.some(p => p.type === 'CLASS')) {
        throw new BadRequestError('Los productos de tipo clase requieren classSessionId, no productIds')
      }
    }

    if (body.classSessionId) {
      const session = await prisma.classSession.findFirst({
        where: { id: body.classSessionId, venueId: venue.id },
        select: { id: true },
      })
      if (!session) {
        throw new NotFoundError('La sesión de clase no existe en esta sucursal')
      }
    }

    // 🔴 Fase 1 — un hold aparta 10 minutos de capacidad REAL: si esta persona no puede
    // reservar, tampoco puede bloquearle el lugar a quien sí. La ruta antes ni autenticaba;
    // se le montó `authenticateCustomerOptional` para que exista identidad que gatear.
    //
    // El gate NO se ejecuta aquí: viaja a la transacción que mintea (abajo). Hacerlo aquí,
    // en una transacción corta aparte, dejaba una ventana entre "puede" y "aparta" en la que
    // cabía un rechazo — y el rechazado se quedaba con el lugar. (Auditoría Codex #3.)
    const holdCustomerId = ((req as any).customerAuth?.customerId as string | undefined) ?? null

    // Lazy GC — cheap, runs once per hold creation.
    void pruneExpiredHolds()

    // For APPOINTMENTS_SERVICE holds we MUST serialize concurrent creates
    // for the same venue — otherwise two tabs both pass an unguarded count
    // and both succeed, leaving two phantom holds that block every later
    // reservation until they expire (~10 min). pg_advisory_xact_lock is
    // a cheap session-scoped lock released at transaction commit; collisions
    // wait microseconds. The lock key is venue-wide rather than per-slot
    // because Mindform-scale concurrency is low and per-slot keys complicate
    // overlap reasoning (two distinct slots can still overlap). Bumping
    // contention later is a one-line change.
    let hold: { id: string; expiresAt: Date; staffId?: string | null }
    if (isAppointmentHold) {
      hold = await mintNormalAppointmentHold({
        venueId: venue.id,
        startsAt,
        endsAt,
        productIds,
        partySize: body.partySize ?? 1,
        fingerprint: body.fingerprint ?? null,
        staffId: body.staffId,
        modifierSelections: body.modifierSelections,
        windowSemantics: body.windowSemantics,
        customerId: holdCustomerId,
        id: body.holdId,
      })
    } else {
      // Class holds — wrap in a transaction so the
      // external busy-block check runs against the same snapshot the create
      // commits with.
      const expiresAt = new Date(Date.now() + SLOT_HOLD_TTL_MS)
      hold = await withDeadlockRetry(
        async tx => {
          // Fase 1: el gate, primero y dentro de ESTA transacción — igual que en la rama de
          // cita. Orden de locks: Customer → sesión de clase, el mismo en todos los caminos.
          await assertCustomerCanCreateReservation(tx, { customerId: holdCustomerId, venueId: venue.id })

          const externalBlock = await checkExternalBusyBlock(tx, {
            venueId: venue.id,
            staffId: null,
            startsAt,
            endsAt,
          })
          if (externalBlock) {
            throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
          }
          return tx.slotHold.create({
            data: {
              venueId: venue.id,
              startsAt,
              endsAt,
              productIds,
              classSessionId: body.classSessionId ?? null,
              partySize: Math.max(1, body.partySize ?? 1),
              expiresAt,
              fingerprint: body.fingerprint ?? null,
            },
            select: { id: true, expiresAt: true },
          })
        },
        { etiqueta: 'createHold' },
      )
    }

    res.status(201).json({
      holdId: hold.id,
      expiresAt: hold.expiresAt,
      ttlSeconds: Math.floor(SLOT_HOLD_TTL_MS / 1000),
      ...('staffId' in hold && hold.staffId ? { staffId: hold.staffId } : {}),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /public/venues/:venueSlug/reservations/hold/:holdId
 *
 * Releases a hold the customer no longer needs (e.g. they navigated back from
 * the form to pick a different slot). Idempotent — missing hold returns 204
 * so the widget can call this on every back-nav without worrying about state.
 */
export async function cancelHold(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, holdId } = req.params
    const venue = await resolveVenueBySlug(venueSlug)

    // hz:ea4f509b:D7 (A4): soltar no libera el apartado de una cita por pagar (vence con su liga). Se decide bajo el candado del
    // apartado: si el alta guardó su cita por pagar mientras esto esperaba, la siguiente sentencia ya la ve (READ COMMITTED).
    // F4: con plazos amplios; con los de Prisma (2 s por una conexión), una base ocupada contestaba 500 a la página.
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "SlotHold" WHERE id = ${holdId} AND "venueId" = ${venue.id} FOR UPDATE`
        await tx.slotHold.deleteMany({
          where: { id: holdId, venueId: venue.id, ...noEsDeUnaCitaPorPagar },
        })
      },
      { maxWait: 10_000, timeout: 15_000 },
    )
    res.status(204).end()
  } catch (error) {
    next(error)
  }
}

/**
 * Validate a hold passed on createReservation. Returns the hold row if it is
 * valid and matches the booking, otherwise throws. The current caller deletes
 * it best-effort after the reservation has been written (so a failed create
 * doesn't strand the customer with no fallback); validation and deletion are
 * not atomic until the Release A protocol.
 *
 * Returns null when no holdId was passed — bookings without holds keep
 * working exactly as they did pre-hold-mechanism.
 */
export async function validateHoldForReservation(args: {
  venueId: string
  holdId: string | undefined | null
  startsAt: Date
  endsAt: Date
}): Promise<{ id: string } | null> {
  if (!args.holdId) return null
  const hold = await prisma.slotHold.findFirst({
    where: {
      id: args.holdId,
      venueId: args.venueId,
      expiresAt: { gt: new Date() },
      // hz:ea4f509b:D7 (A4): el apartado de una cita por pagar no sirve para otra alta.
      ...noEsDeUnaCitaPorPagar,
    },
    select: { id: true, startsAt: true, endsAt: true },
  })
  if (!hold) {
    throw new ConflictError('Tu reserva temporal expiró. Selecciona el horario de nuevo.')
  }
  // Sanity: the hold must cover the same slot the customer is now booking.
  if (hold.startsAt.getTime() !== args.startsAt.getTime() || hold.endsAt.getTime() !== args.endsAt.getTime()) {
    throw new BadRequestError('La reserva temporal no corresponde al horario seleccionado')
  }
  return { id: hold.id }
}
