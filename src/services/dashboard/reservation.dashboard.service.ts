import crypto from 'crypto'
import { vencerLigasAlCancelar } from '@/services/reservation/vencerLigasAlCancelar'
import { avisarClaseCancelada } from '@/services/reservation/avisosDeClase'
import { avisarMesaEnLinea } from '@/services/reservation/avisoDeMesaEnLinea'
import { anticipoEnLaFicha } from '@/services/reservation/anticipoDelPersonal.service'
import {
  CITA_EMPEZADA_CON_ANTICIPO,
  DEPOSIT_NEEDS_ANSWER,
  depositoSinDecidir,
  empezoConAnticipo,
  enPesos,
  loPidioElPersonal,
  revisarRespuesta,
  textoPrimeroDi,
} from '@/services/reservation/preguntaDelAnticipo'
import {
  decidirDeposito,
  decisionAlCancelar,
  revisarHoraVista,
  trasDecidir,
  type DecisionDelDeposito,
} from '@/services/reservation/decisionDelDeposito'
import { cuentaPrevista, topeDelAnticipo } from '@/services/reservation/cuentaDeLaLlegada'
import { buscarCitaIgual, MENSAJE_CITA_DUPLICADA, POSSIBLE_DUPLICATE_RESERVATION } from '@/services/reservation/citaIgual'
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { CITA_YA_ATENDIDA, pasarCuentaAQuienAtendio, personaFijaDeLaCita } from '@/services/reservation/quienAtendio'
import {
  ALIVE_ORDER_EXCLUDED_STATUSES,
  cuentaSinCobrarDeLaReserva,
  cuentaUnidaDeLaLlegada,
} from '@/services/reservation/createOrderFromReservation'
import { laPagoSuPaquete } from '@/services/reservation/loYaPagadoDeLaReserva'
import { CHOQUE_DE_ESPECIALISTA, MENSAJE_CHOQUE_DE_ESPECIALISTA } from '@/services/reservation/choqueDeEspecialista'
import { Prisma, ReservationStatus, ReservationChannel, type Reservation } from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { loVistoCambio } from '@/services/shared/loVistoCambio'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { fichaVigenteEnTx } from '@/services/customer/fichaVigente'
import prisma from '../../utils/prismaClient'
import { conPlazo } from '@/utils/conPlazo'
import logger from '../../config/logger'
import { telefonoTapado } from '../../observability/contactosTapados'
import { logAction } from './activity-log.service'
import { getReservationSettings, isStaffAware, type ReservationConfig } from './reservationSettings.service'
import { countAppointmentOccupancy, effectiveAppointmentPacing, maximoALaVez } from './reservationAvailability.service'
import { sendReservationRescheduleWhatsApp } from '../whatsapp.service'
import emailService from '../email.service'
import { devolverDepositoPedido } from '../payments/devolucionDelDeposito'
import { checkExternalBusyBlock } from '../reservation/external-busy-block.service'
import { resolveModifierSelections, type ResolvedModifierRow } from '@/services/reservation/resolveModifierSelections'
import { cuandoAcepto, politicaConQueReservo } from '@/services/reservation/politicaConQueReservo'
import { politicaDeCancelacionDeLaReserva } from '@/services/reservation/politicaTrasCambioDelEstudio'
import {
  buildSyncKey,
  collapseSupersededOps,
  enqueuePush,
  resolveClassSessionPushTargets,
  resolveReservationPushTargets,
} from '@/services/google-calendar/outbox.service'
import { enqueuePassSessionSync } from '@/services/aggregators/core/sessionSync.service'
import { cancelPassBookingFromVenue } from '@/services/aggregators/core/venueCancellation'
import { publishPushNotification } from '@/communication/rabbitmq/gcal-push-consumer'
import { quedaHecho } from '@/utils/quedaHecho'
import { withSerializableRetry } from '@/utils/serializableRetry'
import {
  applyBufferToEndsAt,
  assertLegacyAppointmentDurationFloor,
  appointmentWindowChanged,
  resolveBufferAfterMin,
  MAX_BOOKED_PRODUCTS,
  normalizeBookedProductIds,
  reservationBookedProductIds,
  resolveAppointmentWindow,
} from '@/services/reservation/resolveAppointmentWindow'
import { EVENTO_NO_SE_RESERVA_EN_LINEA, rechazarMoverUnEvento } from '@/services/reservation/publicReservationCapabilities'
import {
  assertLegacyStaffEligible,
  assertOrganizationStaffAvailability,
  assertStaffEligible,
  assertStaffEligibleForPersistedProducts,
  lockAppointmentVenue,
  resolveStaffAssignment,
  shouldAutoAssign,
} from './appointmentStaffAssignment.service'
import { enforceBookingWindow } from '@/services/reservation/bookingWindow.service'
import { exigirClaseAbierta } from '@/services/reservation/fechasEspeciales.service'
import { utcTs } from '@/utils/sqlDates'
import {
  exigirHorarioDelNegocio,
  llaveDelApartado,
  lockAndValidateNormalAppointmentHold,
  lockAndValidateRescheduleAppointmentHold,
  lockReservationForReschedule,
  lockTaggedRescheduleSiblings,
  recibeGrupoALas,
} from '@/services/reservation/appointmentSlotHold.service'
import { choqueConApartadoDePago } from '@/services/reservation/apartadosDePago'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { resolveServicesMany, type ServiceResolvable } from '@/services/reservation/reservation-services.resolver'
import { assertCustomerCanCreateReservation } from '@/services/public/customerBookingAccess.service'
import { fechaHoraDelNegocio, horaQueNoExiste } from '@/utils/fechaHoraDelNegocio'
import { pasesDeLaReserva, redeemCreditsForReservation, revisarPase, zonaDelNegocio } from '@/services/reservation/creditRedemption.service'
import {
  esDeMesa,
  duraSuMesa,
  leerSalon,
  mesaEnLinea,
  mesaLibre,
  minutosDeMesa,
  quedaLugar,
  recibeMesas,
  salonAlCambiar,
  sinMesa,
} from '@/services/reservation/salonDeMesas'
import {
  cupoConMapa,
  exigirLugaresDistintos,
  exigirLugaresLibres,
  huellaDelCambio,
  lockClassSession,
  lugaresDelMapa,
  lugaresNoDisponibles,
  sumOccupiedSeats,
} from '@/services/reservation/classBooking.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import { type Audiencia, errorIlimitado } from '@/services/credits/ilimitado'
import { recalcularVigenciaDeReservas } from '@/services/credits/vigenciaDesdePrimeraClase'
import { phonesMatch } from '@/utils/phone'
import { lockOrdersOfReservation } from '@/services/shared/tableOrderLock'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import { publishOrderWaiterAssignment } from '@/services/tpv/table.tpv.service'

export { enforceBookingWindow } from '@/services/reservation/bookingWindow.service'
// creditPack.public.service is imported lazily inside cancelReservation/markNoShow.

// ==========================================
// RESERVATION SERVICE — Core CRUD + State Machine
// ==========================================

// ---- State Machine ----

// PENDING → NO_SHOW is allowed: the auto-no-show worker (and dashboard staff) need
// to be able to mark a reservation as no-show even when it never advanced past
// PENDING — e.g. autoConfirm=false venues where staff never confirmed, or deposit-
// required reservations where the customer never paid. In both cases the customer
// didn't arrive, which is the business definition of "no-show". The no-show fee
// path in the job (depositStatus='PAID'-gated) prevents accidental fee capture
// on unpaid PENDING reservations.
const VALID_TRANSITIONS: Record<ReservationStatus, ReservationStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED', 'NO_SHOW'],
  CONFIRMED: ['CHECKED_IN', 'CANCELLED', 'NO_SHOW'],
  CHECKED_IN: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
}

function validateTransition(current: ReservationStatus, target: ReservationStatus): void {
  const allowed = VALID_TRANSITIONS[current]
  if (!allowed || !allowed.includes(target)) {
    // El texto no se toca: las apps ya instaladas lo leen. El código es para que el panel lo diga en llano.
    throw new BadRequestError(
      `No se puede cambiar de ${current} a ${target}. Transiciones validas: ${allowed?.join(', ') || 'ninguna'}`,
      'RESERVATION_INVALID_TRANSITION',
      { status: current },
    )
  }
}

// ---- Confirmation Code ----

const CODE_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // No 0/O/1/I confusion

export function generateConfirmationCode(): string {
  const bytes = crypto.randomBytes(6)
  let code = ''
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARSET[bytes[i] % CODE_CHARSET.length]
  }
  return `RES-${code}`
}

// ---- Status Log ----

type StatusLogEntry = {
  status: ReservationStatus
  at: string
  by: string | null
  reason?: string
}

export function appendStatusLog(
  currentLog: Prisma.JsonValue | null,
  status: ReservationStatus,
  by: string | null,
  reason?: string,
): StatusLogEntry[] {
  const entries = Array.isArray(currentLog) ? (currentLog as StatusLogEntry[]) : []
  return [
    ...entries,
    {
      status,
      at: new Date().toISOString(),
      by,
      ...(reason ? { reason } : {}),
    },
  ]
}

// ---- Deposit Calculation ----

interface DepositConfig {
  enabled: boolean
  mode: 'none' | 'card_hold' | 'deposit' | 'prepaid'
  percentageOfTotal: number | null
  fixedAmount: number | null
  requiredForPartySizeGte: number | null
}

/**
 * Minutos que tiene la clienta para pagar el anticipo en línea: `paymentWindowHrs` (en MINUTOS, a pesar del nombre), entre 35 y
 * 1,440. Piso de 35 min (hz:cf6cbc51:D1 r3 #4): la liga de Stripe vence a esta misma hora y Stripe la rechaza si vence a menos de
 * 30 min de crearla; los 5 de más cubren el guardado y la petición. La ventana de 30 a 34 min del negocio queda en 35. Una regla para
 * la cita con anticipo y la cita por pagar (hz:ea4f509b:D7).
 */
export function minutosParaPagarElAnticipo(deposits: { paymentWindowHrs?: number | null }): number {
  return Math.min(Math.max(deposits.paymentWindowHrs ?? 30, 35), 1440)
}

export function calculateDepositAmount(
  config: DepositConfig,
  partySize: number,
  servicePrice?: number | null,
): { required: boolean; amount: Prisma.Decimal | null } {
  if (!config.enabled || config.mode === 'none') {
    return { required: false, amount: null }
  }

  // Check party size threshold
  if (config.requiredForPartySizeGte && partySize < config.requiredForPartySizeGte) {
    return { required: false, amount: null }
  }

  if (config.fixedAmount) {
    return { required: true, amount: new Prisma.Decimal(config.fixedAmount) }
  }

  if (config.percentageOfTotal && servicePrice) {
    // hz:cf6cbc51:D1 r3 #3: en Decimal y a centavos (mitad hacia arriba, como la columna Decimal(10,2)). Con `Number`, 50 % de
    // $100.05 daba 50.02499… y lo de hoy + lo de la cita sumaban un centavo distinto del total.
    const amount = new Prisma.Decimal(servicePrice).mul(config.percentageOfTotal).div(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    return { required: true, amount }
  }

  return { required: false, amount: null }
}

interface ValidatedResources {
  product: { id: string; price: Prisma.Decimal | null; eventCapacity: number | null; type?: string } | null
  products: { id: string; price: Prisma.Decimal | null; eventCapacity: number | null; type?: string }[]
}

async function validateResourceOwnership(
  tx: Prisma.TransactionClient,
  venueId: string,
  resources: {
    tableId?: string | null
    productId?: string | null
    bookedProductIds?: string[]
    leadProductId?: string
    productIdsWasProvided?: boolean
  },
): Promise<ValidatedResources> {
  if (resources.tableId) {
    const table = await tx.table.findFirst({
      where: { id: resources.tableId, venueId },
      select: { id: true, isTabSlot: true },
    })
    if (!table) {
      throw new BadRequestError('La mesa seleccionada no pertenece a este negocio')
    }
    if (table.isTabSlot) throw new BadRequestError('Un lugar de barra no se reserva: elige una mesa', 'TAB_SLOT_NOT_ALLOWED')
  }

  let products: ValidatedResources['products'] = []
  let product: ValidatedResources['product'] = null
  const bookedProductIds = resources.bookedProductIds ?? []
  const leadProductId = resources.leadProductId ?? resources.productId ?? undefined
  if (resources.productIdsWasProvided && bookedProductIds.length > 0) {
    products = await tx.product.findMany({
      where: { id: { in: bookedProductIds }, venueId },
      select: { id: true, price: true, eventCapacity: true, type: true },
    })
    if (products.length !== bookedProductIds.length) {
      throw new BadRequestError('Uno o más servicios seleccionados no pertenecen a este negocio')
    }
    if (products.some(selected => selected.type === 'CLASS')) {
      throw new BadRequestError('Los productos de tipo clase usan classSessionId, no productIds')
    }
    const byId = new Map(products.map(selected => [selected.id, selected]))
    product = leadProductId ? (byId.get(leadProductId) ?? null) : null
  } else if (leadProductId) {
    product = await tx.product.findFirst({
      where: { id: leadProductId, venueId },
      select: { id: true, price: true, eventCapacity: true, type: true },
    })
    if (!product) {
      throw new BadRequestError('El servicio seleccionado no pertenece a este negocio')
    }
    products = [product]
  }

  return { product, products }
}

async function validateLegacyStaffMembership(
  tx: Prisma.TransactionClient,
  venueId: string,
  staffId: string,
): Promise<{ organizationId: string }> {
  const staffVenue = await tx.staffVenue.findFirst({
    where: { staffId, venueId, active: true, staff: { active: true } },
    select: { venue: { select: { organizationId: true } } },
  })
  if (!staffVenue) {
    throw new BadRequestError('El miembro del equipo seleccionado no pertenece a este negocio')
  }
  return { organizationId: staffVenue.venue.organizationId }
}

// ---- Core Service Methods ----

/**
 * Overlap predicate shared by every booking lock (table, staff and product-capacity
 * checks in create, update and reschedule). One definition, so the seven `FOR UPDATE`
 * queries cannot drift from each other — and so it can be tested against real rows.
 *
 * The binds go through `utcTs`: bound bare, a Date reaches Postgres as `timestamptz` and the
 * `timestamp` columns get converted with the session zone before comparing, so the existing
 * booking looked six hours later than it was — the same slot never conflicted, and a slot six
 * hours away did.
 */
export const reservationOverlapSql = (startsAt: Date, blockedEndsAt: Date): Prisma.Sql =>
  Prisma.sql`"startsAt" < ${utcTs(blockedEndsAt)} AND "blockedEndsAt" > ${utcTs(startsAt)}`

type ProductoConCupo = { id: string; type?: string; eventCapacity: number | null }

const productosConCupo = (tx: Prisma.TransactionClient, venueId: string, ids: string[]): Promise<ProductoConCupo[]> =>
  tx.product.findMany({
    where: { id: { in: ids }, venueId, eventCapacity: { gt: 0 } },
    select: { id: true, type: true, eventCapacity: true },
    take: MAX_BOOKED_PRODUCTS,
  })

/**
 * Las personas de la reserva caben en el cupo en línea de cada uno de sus eventos, contando también las que lo traen junto a una cita.
 * Cuentan las que coinciden a la vez: dos que van una después de la otra ocupan un solo lugar.
 */
async function exigirCupoDeEventos(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    productos: ProductoConCupo[]
    startsAt: Date
    blockedEndsAt: Date
    personas: number
    settings: ReservationConfig
    excludeReservationId?: string
  },
): Promise<void> {
  for (const { id, type, eventCapacity } of a.productos) {
    if (!eventCapacity || type === 'APPOINTMENTS_SERVICE') continue
    const cupo = Math.floor((eventCapacity * a.settings.scheduling.onlineCapacityPercent) / 100)
    const otras = await tx.$queryRaw<{ partySize: number; startsAt: Date; blockedEndsAt: Date }[]>`
      SELECT "partySize", "startsAt", "blockedEndsAt"
      FROM "Reservation"
      WHERE "venueId" = ${a.venueId}
        AND ("productId" = ${id} OR ${id} = ANY("productIds"))
        AND id <> ${a.excludeReservationId ?? ''}
        AND ${reservationOverlapSql(a.startsAt, a.blockedEndsAt)}
        AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
      FOR UPDATE
    `
    const ocupados = maximoALaVez(otras.map(r => ({ desde: r.startsAt, hasta: r.blockedEndsAt, lugares: r.partySize ?? 1 })))
    if (ocupados + a.personas > cupo) {
      throw new ConflictError('No hay espacio disponible para este servicio en el horario seleccionado')
    }
  }
}

export interface RatoDeMesa {
  /** Al editar: el rato es el de esa reserva, y ella misma no cuenta. Lo demás se ignora. */
  reservationId?: string
  startsAt?: Date
  /** Sin ella, lo que el negocio aparta por omisión. */
  duration?: number
  productId?: string
}

/**
 * hz:dfe25992:D27: las mesas que otra reserva necesita en ese rato, con la misma regla con la que crear y editar las rechazan, y las
 * reservas de mesa que todavía no la tienen puesta (las que entran en línea): también van a necesitar una. «De mesa» es la que no es de una
 * cita o clase que el negocio ofrece hoy, como en el cupo en línea (hz:dfe25992:D22).
 */
export async function mesasReservadas(
  venueId: string,
  rato: RatoDeMesa,
): Promise<{ tableIds: string[]; sinMesa: { reservas: number; personas: number } }> {
  let startsAt = rato.startsAt
  let blockedEndsAt: Date
  if (rato.reservationId) {
    const reserva = await prisma.reservation.findFirst({
      where: { id: rato.reservationId, venueId },
      select: { startsAt: true, blockedEndsAt: true },
    })
    if (!reserva) throw new NotFoundError('Reservación no encontrada')
    ;({ startsAt, blockedEndsAt } = reserva)
  } else {
    if (!startsAt) throw new BadRequestError('La fecha de inicio es requerida')
    const minutos = rato.duration ?? (await getReservationSettings(venueId)).scheduling.defaultDurationMin
    const buffer = rato.productId ? await resolveBufferAfterMin(prisma, { venueId, productIds: [rato.productId] }) : 0
    blockedEndsAt = applyBufferToEndsAt(new Date(startsAt.getTime() + minutos * 60_000), buffer)
  }
  const porMesa = await prisma.$queryRaw<{ tableId: string | null; reservas: number; personas: number }[]>`
    SELECT "tableId", COUNT(*)::int AS reservas, SUM("partySize")::int AS personas FROM "Reservation" r
    WHERE "venueId" = ${venueId}
      AND ("tableId" IS NOT NULL
        OR ("classSessionId" IS NULL AND NOT EXISTS (
          SELECT 1 FROM "Product" p
          WHERE p."venueId" = r."venueId" AND p.active AND p.type IN ('APPOINTMENTS_SERVICE', 'CLASS')
            AND (p.id = r."productId" OR p.id = ANY(r."productIds")))))
      AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
      AND ${reservationOverlapSql(startsAt, blockedEndsAt)}
      AND id <> ${rato.reservationId ?? ''}
    GROUP BY "tableId"
  `
  const sin = porMesa.find(m => m.tableId === null)
  return {
    tableIds: porMesa.flatMap(m => m.tableId ?? []),
    sinMesa: { reservas: sin?.reservas ?? 0, personas: sin?.personas ?? 0 },
  }
}

export interface CreateReservationInput {
  startsAt: Date
  endsAt: Date
  duration: number
  channel?: ReservationChannel
  customerId?: string
  guestName?: string
  guestPhone?: string
  guestEmail?: string
  partySize?: number
  tableId?: string
  productId?: string
  productIds?: string | string[]
  assignedStaffId?: string
  specialRequests?: string
  internalNotes?: string
  tags?: string[]
  modifierSelections?: { productId: string; modifierId: string; quantity?: number }[]
}

export type WriteOrigin = 'PUBLIC' | 'CONSUMER' | 'DASHBOARD' | 'MCP'

/** D687: el widget y la app de clientes le hablan a quien compró el Ilimitado («Tu…»); DASHBOARD, POS y MCP, al personal. */
const audienciaDelIlimitado = (writeOrigin: WriteOrigin): Audiencia =>
  writeOrigin === 'PUBLIC' || writeOrigin === 'CONSUMER' ? 'CLIENTA' : 'PERSONAL'

export interface ReservationWriteContext {
  writeOrigin: WriteOrigin
  allowOverCapacity?: boolean
  /**
   * hz:fa9494ad:D9: el POS nuevo pide revisar si ya hay una cita activa de la misma persona, a la misma hora y con los mismos
   * servicios (409 POSSIBLE_DUPLICATE_RESERVATION). Sin la bandera, nada cambia (panel, POS viejo, iOS, MCP, página, kiosco).
   */
  checkDuplicates?: boolean
  /** hz:fa9494ad:D9: «Crear otra»: la persona ya vio la cita que existe y quiere otra igual. */
  allowDuplicate?: boolean
  windowSemantics?: 'base'
  /** Tenant/live-preflighted candidate token; all identity and authorization is repeated under row lock. */
  appointmentHoldId?: string
  /** hz:a71fa74a:D7: el número de apartado que mandó la página, haya quedado o no. La cita lo guarda y el mismo envío no crea otra. */
  numeroDeApartado?: string
  /**
   * Trusted server-derived bridge for the public payment preflight. It may
   * replace deposits only; scheduling and every other policy remain bound to
   * the settings row read in the current transaction attempt.
   */
  paymentPolicyOverride?: {
    deposits: ReservationConfig['deposits']
  }
  /** hz:cf6cbc51:D1: lo que la clienta aceptó (`cobroAceptadoDe`); sólo lo escribe el alta pública, en la misma escritura. */
  cobroAceptado?: Prisma.InputJsonValue
  /**
   * Fase 1: salta el gate de aprobación de clientes (y, desde hz:dfe25992:D22, el tope de mesas). ÚNICO uso legítimo hoy: el Live Demo
   * (`liveDemo.service.ts`), que etiqueta su reserva simulada como `PUBLIC` aunque no haya
   * ningún cliente detrás — sin esta excepción, un venue de demo con el switch prendido
   * rompería la demo con un 401 "inicia sesión". Es explícito y greppable a propósito:
   * la alternativa (mirar el slug del venue) es justo lo que prohíbe la regla de no
   * hardcodear clientes.
   */
  skipCustomerApprovalGate?: boolean
  /**
   * Corre DENTRO de la transacción del alta, con la reserva recién creada (hz:cf6cbc51:D2): la cita de la página canjea aquí
   * sus créditos, como ya lo hace la clase. Si falla, la cita no se crea, y no existe un instante con la cita guardada y sin
   * cobrar que recepción pudiera editar. Puede correr más de una vez si la transacción se reintenta.
   */
  enLaMismaTransaccion?: (tx: Prisma.TransactionClient, reserva: Reservation, extras: ResolvedModifierRow[]) => Promise<void>
  /** hz:ea4f509b:D7: la cita nace con la identidad que ya tiene la página (la de su cita por pagar). */
  identidad?: { id: string; confirmationCode: string; cancelSecret: string }
  /**
   * hz:ea4f509b:D7: la cita se inserta ya CONFIRMED con su anticipo PAID. La ventana (aviso mínimo, días máximos) no se vuelve a
   * revisar: se decidió en el ensayo, cuando la clienta aceptó. Tampoco se calcula depósito: es lo que pagó.
   */
  nacePagada?: {
    monto: Prisma.Decimal
    paymentIntentId: string | null
    checkoutSessionId: string
    ecommerceMerchantId: string
    pagadaEn: Date
    /** Cuándo aceptó, antes de pagar: con ésa conserva su política de cancelación (hz:2790c379:D2). */
    aceptadaEn: Date
  }
  /**
   * hz:ea4f509b:D7: lo que el ensayo dejó (horario final, bloque con preparación, duración, profesionista y extras con su precio) se
   * usa tal cual: un extra desactivado o con otro precio mientras la clienta paga no cambia la cita que compró. La profesionista se
   * valida (que haga el servicio y esté libre) sin selector público ni reasignación (A5).
   */
  bloqueAceptado?: BloqueAceptado
  /** hz:ea4f509b:D7 (A4): esta alta es la finalización de ESA cita por pagar; sólo ella consume su apartado de pago. */
  apartadoDePago?: { checkoutId: string }
}

/** hz:ea4f509b:D7: el bloque que guardó el ensayo, en JSON (`ReservationCheckout.bloqueAceptado`). */
export interface BloqueAceptado {
  finalEndsAt: string
  blockedEndsAt: string
  duration: number
  assignedStaffId: string | null
  extras: Array<{ productId: string; modifierId: string; name: string; quantity: number; price: string }>
}

/**
 * Enforce booking-window settings (`maxAdvanceDays`, `minNoticeMin`) from
 * ReservationSettings. Throws ValidationError (422) when the requested start
 * falls outside the allowed window. Null/undefined values short-circuit so
 * unconfigured policies stay permissive.
 *
 * Math is timezone-agnostic: both `now` and `startsAt` are UTC instants, and
 * "X days from now" / "X minutes from now" are absolute offsets, so we don't
 * need the venue timezone here — only date-of-day comparisons would.
 */
export async function createReservation(
  venueId: string,
  data: CreateReservationInput,
  context: ReservationWriteContext,
  createdById?: string,
) {
  const {
    productIds: bookedProductIds,
    leadProductId,
    productIdsWasProvided,
  } = normalizeBookedProductIds({ productId: data.productId, productIds: data.productIds })

  // Defense-in-depth: validate time invariants at service level
  if (data.endsAt <= data.startsAt) {
    throw new BadRequestError('La fecha de fin debe ser posterior a la fecha de inicio')
  }
  if (context.windowSemantics !== 'base' && (!Number.isInteger(data.duration) || data.duration < 1 || data.duration > 480)) {
    throw new BadRequestError('La duración debe estar entre 1 y 480 minutos')
  }

  const confirmationCode = context.identidad?.confirmationCode ?? generateConfirmationCode()
  const { bloqueAceptado: bloque, nacePagada } = context
  const requestedPartySize = data.partySize ?? 1
  const depositIdempotencyKey = `reservation:${crypto.randomUUID()}:deposit:v1`

  const reservation = await withSerializableRetry(
    async tx => {
      // hz:95925cb6:D13 (Codex r7 #1): si la ficha se juntó con otra, la cita se revisa y se guarda en la que quedó (aprobación,
      // cita repetida). Se resuelve aquí, dentro de la transacción que aparta el lugar.
      const customerId = data.customerId ? (await fichaVigenteEnTx(tx, venueId, data.customerId)).id : data.customerId
      // 🔴 Fase 1 — el gate va PRIMERO, dentro de la MISMA transacción serializable que va a
      // apartar el lugar. Fuera de ella no sirve: "leo APPROVED → la dueña rechaza → inserto"
      // commitea igual, porque Postgres puede serializarlo como "la reserva ocurrió antes del
      // rechazo". Sólo se gatean los orígenes de cliente; el staff (DASHBOARD/MCP) decide por
      // su cuenta y el Live Demo se exceptúa explícitamente.
      if ((context.writeOrigin === 'PUBLIC' || context.writeOrigin === 'CONSUMER') && !context.skipCustomerApprovalGate) {
        await assertCustomerCanCreateReservation(tx, { customerId, venueId })
      }
      if (customerId) await exigirClienteVivo(tx, venueId, customerId)

      const persistedSettings = await getReservationSettings(venueId, tx)
      const settings: ReservationConfig =
        context.writeOrigin === 'PUBLIC' && context.paymentPolicyOverride
          ? { ...persistedSettings, deposits: context.paymentPolicyOverride.deposits }
          : persistedSettings

      // WALK_IN está EXENTO: la persona ya está parada en el mostrador — exigirle
      // "N minutos de anticipación" (o rechazar que empezó hace unos minutos)
      // hacía imposible registrar walk-ins con aviso mínimo configurado.
      // D110: la ventana (aviso mínimo y máximo de días) es regla de las reservas EN LÍNEA, como en Square; el personal
      // (panel o MCP) agenda cuando el negocio lo decide.
      const esDelCliente = context.writeOrigin === 'PUBLIC' || context.writeOrigin === 'CONSUMER'
      if (data.channel !== 'WALK_IN' && esDelCliente && !nacePagada) {
        enforceBookingWindow(data.startsAt, settings.scheduling)
      }

      const autoConfirm = settings.scheduling.autoConfirm
      const { product, products } = await validateResourceOwnership(tx, venueId, {
        tableId: data.tableId,
        bookedProductIds,
        leadProductId,
        productIdsWasProvided,
      })
      if (esDelCliente && products.some(selected => selected.type === 'EVENT')) {
        throw new BadRequestError(EVENTO_NO_SE_RESERVA_EN_LINEA)
      }
      const isAppointment =
        bookedProductIds.length > 0 &&
        products.length === bookedProductIds.length &&
        products.every(selected => selected.type === 'APPOINTMENTS_SERVICE')
      if (context.appointmentHoldId && !isAppointment) {
        throw new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.')
      }
      // hz:390a177e:D1: lo que la página vende por rato: una cita.
      const deLaPagina = context.writeOrigin === 'PUBLIC' && products.some(selected => selected.type === 'APPOINTMENTS_SERVICE')

      // hz:fa9494ad:D9: ANTES de los rechazos de agenda (cupo, profesionista ocupada): con la misma cita ya creada, lo primero que
      // ve RECEPCIÓN es su folio, no «el horario está lleno» (Codex p1 #1).
      // Codex r3 #2: también el tipo viejo `SERVICE`, que el POS sigue ofreciendo; nunca las clases.
      // hz:b0318b41:D1: y una mesa sin servicio.
      const esDeServicio =
        products.length === bookedProductIds.length &&
        products.every(selected => selected.type === 'APPOINTMENTS_SERVICE' || selected.type === 'SERVICE')
      if (context.checkDuplicates && !context.allowDuplicate && esDeServicio) {
        const existing = await buscarCitaIgual(tx, venueId, {
          startsAt: data.startsAt,
          productIds: bookedProductIds,
          customerId,
          guestPhone: data.guestPhone,
        })
        if (existing) throw new ConflictError(MENSAJE_CITA_DUPLICADA, POSSIBLE_DUPLICATE_RESERVATION, { existing })
      }

      let modifierRows: ResolvedModifierRow[]
      let modifierDelta: Prisma.Decimal
      let finalEndsAt: Date
      let finalDuration: number
      // Fin del BLOQUE DE AGENDA (`endsAt` + buffer del servicio). `finalEndsAt`
      // sigue siendo la hora del cliente; esta es la que aparta calendario.
      let blockedEndsAt: Date

      if (bloque) {
        modifierRows = bloque.extras.map(extra => ({ ...extra, price: new Prisma.Decimal(extra.price) }))
        modifierDelta = modifierRows.reduce((total, extra) => total.add(extra.price.mul(extra.quantity)), new Prisma.Decimal(0))
        finalEndsAt = new Date(bloque.finalEndsAt)
        finalDuration = bloque.duration
        blockedEndsAt = new Date(bloque.blockedEndsAt)
      } else if (context.windowSemantics === 'base' || deLaPagina) {
        // hz:390a177e:D1: dura lo que hoy dice el catálogo, con sus extras una vez. Si el negocio lo cambió con la página abierta, no se
        // guarda otra cosa que la que ella vio: 409, y la página trae el catálogo nuevo (founder, 26-dic).
        const sinBase = context.windowSemantics !== 'base'
        const resolvedWindow = await resolveAppointmentWindow(tx, {
          venueId,
          productIds: bookedProductIds,
          startsAt: data.startsAt,
          baseEndsAt: data.endsAt,
          traeExtras: sinBase,
          modifierSelections: data.modifierSelections ?? [],
          settings,
        })
        if (sinBase && data.duration !== resolvedWindow.finalDurationMin) {
          throw appointmentWindowChanged(resolvedWindow.canonicalBaseDurationMin, data.startsAt)
        }
        modifierRows = resolvedWindow.modifierRows
        modifierDelta = resolvedWindow.modifierPriceDelta
        finalEndsAt = resolvedWindow.finalEndsAt
        finalDuration = resolvedWindow.finalDurationMin
        blockedEndsAt = resolvedWindow.blockedEndsAt
      } else {
        const rawIntervalDurationMin = (data.endsAt.getTime() - data.startsAt.getTime()) / 60_000
        // Con un producto, el esquema público lo deja para aquí: lo que no es cita ni evento sigue comparándose así.
        if (context.writeOrigin === 'PUBLIC' && Math.abs(Math.round(rawIntervalDurationMin) - data.duration) > 1) {
          throw new BadRequestError('La duración no coincide con el rango de fechas')
        }
        if (isAppointment && isStaffAware(settings)) {
          await assertLegacyAppointmentDurationFloor(tx, {
            venueId,
            productIds: bookedProductIds,
            rawDurationMin: Math.min(data.duration, rawIntervalDurationMin),
            settings,
          })
        }

        const modifiers = await resolveModifierSelections(tx, bookedProductIds, data.modifierSelections ?? [])
        modifierRows = modifiers.persistRows
        modifierDelta = modifiers.totalDelta

        finalDuration = data.duration + modifiers.totalDurationDelta
        if (!Number.isInteger(finalDuration) || finalDuration < 1 || finalDuration > 1_440) {
          throw new BadRequestError('La duración final debe estar entre 1 y 1440 minutos')
        }

        // INVARIANTE: el bloque guardado NUNCA puede ser más corto que la `duration` que se guarda junto a él (Amaena, 2026-08-05; misma
        // familia que RES-PY45XU). La ventana sólo se ESTIRA: si recepción apartó a propósito más calendario del que dura el servicio, se
        // respeta.
        const rawEndsAtWithModifiers =
          modifiers.totalDurationDelta === 0 ? data.endsAt : new Date(data.endsAt.getTime() + modifiers.totalDurationDelta * 60_000)
        const minimumEndsAt = new Date(data.startsAt.getTime() + finalDuration * 60_000)
        finalEndsAt = minimumEndsAt > rawEndsAtWithModifiers ? minimumEndsAt : rawEndsAtWithModifiers
        blockedEndsAt = applyBufferToEndsAt(finalEndsAt, await resolveBufferAfterMin(tx, { venueId, productIds: bookedProductIds }))
      }

      let effectiveAssignedStaffId = bloque ? bloque.assignedStaffId : (data.assignedStaffId ?? null)
      let overCapacity = false
      const selfServiceStaffSelection = context.writeOrigin === 'PUBLIC' || context.writeOrigin === 'CONSUMER'
      let consumedAppointmentHoldId: string | null = null

      // hz:dfe25992:D22: una reserva de MESA en línea entra sólo si queda lugar. No se topan: el personal (panel, POS o MCP), que puede
      // sentar de más; la cita que nace ya pagada, que tiene su lugar desde que la clienta aceptó aunque el DUEÑO haya apagado el servicio
      // mientras pagaba; ni la reserva simulada del Live Demo.
      const noSeTopa = nacePagada || context.skipCustomerApprovalGate
      const negocio =
        esDelCliente && !noSeTopa
          ? await tx.venue.findUnique({ where: { id: venueId }, select: { id: true, type: true, timezone: true } })
          : null
      const deMesa = !!negocio && recibeMesas(negocio.type) && (await esDeMesa(tx, venueId, bookedProductIds))
      // hz:7adb287b:D1: el fin que se guarda, con sus extras, cabe en el horario de hoy. Lo apartado ya se revisó y se le respeta. Desde
      // hz:nube0000:na2e9b25 también la app y la liga vieja: sin servicio, el fin que mandaron. La mesa tiene su propia cuenta, abajo.
      if ((negocio || (deLaPagina && !nacePagada)) && !deMesa && !context.appointmentHoldId) {
        const endsAt = bookedProductIds.length === 0 ? data.endsAt : finalEndsAt
        await exigirHorarioDelNegocio(tx, { venueId, startsAt: data.startsAt, endsAt, settings })
      }
      if (negocio && deMesa) {
        await lockAppointmentVenue(tx, venueId)
        if (!(await mesaEnLinea(tx, negocio, settings))) {
          throw new BadRequestError(
            'Este negocio no recibe reservas de mesa en línea por ahora. Llámale para reservar.',
            'SIN_RESERVA_DE_MESA',
          )
        }
        // Cuánto tendrá su mesa lo dice el SERVIDOR, no la página que la pide; y a una hora en que no se recibe a nadie, o que pasó mientras
        // llenaba sus datos, tampoco se guarda.
        const limpieza = blockedEndsAt.getTime() - finalEndsAt.getTime()
        const { pacingMaxPerSlot, tableDurationMin: minutos } = settings.scheduling
        finalDuration = minutosDeMesa(minutos, requestedPartySize)
        finalEndsAt = new Date(data.startsAt.getTime() + finalDuration * 60_000)
        blockedEndsAt = new Date(finalEndsAt.getTime() + limpieza)
        const yaPaso = data.startsAt.getTime() < Date.now()
        if (yaPaso || !recibeGrupoALas(data.startsAt, finalDuration, settings, negocio.timezone)) throw sinMesa()
        const salon = await leerSalon(tx, { venueId, timezone: negocio.timezone, fecha: data.startsAt, enLinea: { minutos } })
        const nueva = { inicio: data.startsAt.getTime(), fin: blockedEndsAt.getTime(), personas: requestedPartySize }
        if (!quedaLugar(salon, pacingMaxPerSlot, nueva)) throw sinMesa()
      }

      // hz:390a177e:D1: una cita ya pagada a la que el negocio le volvió producto un servicio ocupa su lugar igual: el mismo candado y el
      // mismo cupo, sobre el rato que se guarda.
      if (!isAppointment && deLaPagina) {
        await lockAppointmentVenue(tx, venueId)
        const limite = isStaffAware(settings)
          ? (settings.scheduling.pacingMaxPerSlot ?? Infinity)
          : effectiveAppointmentPacing(settings.scheduling.pacingMaxPerSlot)
        const { reservations, holds } = await countAppointmentOccupancy(tx, {
          venueId,
          startsAt: data.startsAt,
          endsAt: finalEndsAt,
          blockedEndsAt,
        })
        if (reservations + holds >= limite) {
          throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
        }
      }

      if (isAppointment) {
        // The final appointment window is read-only-resolved above. From this
        // point onward every authorizing conflict/count/write is serialized by
        // the same venue-scoped advisory lock and post-lock clock.
        await lockAppointmentVenue(tx, venueId)
        const staffAware = isStaffAware(settings)
        // Con el bloque aceptado, la profesionista del apartado tiene que ser la del bloque.
        const requestedStaffWasProvided = bloque !== undefined || data.assignedStaffId !== undefined
        const lockedHold = context.appointmentHoldId
          ? await lockAndValidateNormalAppointmentHold(tx, {
              venueId,
              holdId: context.appointmentHoldId,
              startsAt: data.startsAt,
              rawEndsAt: deLaPagina ? finalEndsAt : data.endsAt,
              finalEndsAt,
              productIds: bookedProductIds,
              requestedStaffId: bloque ? (bloque.assignedStaffId ?? undefined) : data.assignedStaffId,
              requestedStaffWasProvided,
              windowSemantics: context.windowSemantics,
              ...(context.apartadoDePago && { apartadoDePago: { checkoutId: context.apartadoDePago.checkoutId, blockedEndsAt } }),
            })
          : null
        const checkedAt = lockedHold?.checkedAt ?? new Date()
        if (lockedHold) {
          consumedAppointmentHoldId = lockedHold.id
          if (!bloque) effectiveAssignedStaffId = requestedStaffWasProvided ? (data.assignedStaffId ?? null) : lockedHold.staffId
        }

        if (
          !bloque &&
          selfServiceStaffSelection &&
          effectiveAssignedStaffId &&
          settings.publicBooking.showStaffPicker !== true &&
          !lockedHold
        ) {
          throw new BadRequestError('La selección de profesionista no está habilitada para este negocio')
        }

        if (bloque) {
          // A5: la profesionista del bloque se valida tal cual (hace el servicio aceptado y está libre); no se reasigna. Ya está pagada:
          // sólo su servicio tiene que caber. Una clase o un evento que entró en su preparación mientras pagaba no se la cancela.
          if (effectiveAssignedStaffId && (staffAware || (lockedHold?.staffId ?? null) !== null)) {
            await assertStaffEligibleForPersistedProducts(tx, {
              venueId,
              staffId: effectiveAssignedStaffId,
              productIds: bookedProductIds,
              startsAt: data.startsAt,
              endsAt: finalEndsAt,
              checkedAt,
              settings,
              excludeHoldId: lockedHold?.id,
            })
          } else if (effectiveAssignedStaffId) {
            const membership = await validateLegacyStaffMembership(tx, venueId, effectiveAssignedStaffId)
            await assertOrganizationStaffAvailability(tx, {
              organizationId: membership.organizationId,
              staffId: effectiveAssignedStaffId,
              startsAt: data.startsAt,
              endsAt: finalEndsAt,
              checkedAt,
              excludeHoldId: lockedHold?.id,
            })
          }
        } else if (lockedHold && (staffAware || lockedHold.staffId !== null)) {
          if (!effectiveAssignedStaffId) {
            throw new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.')
          }
          await assertStaffEligible(tx, {
            venueId,
            staffId: effectiveAssignedStaffId,
            productIds: bookedProductIds,
            startsAt: data.startsAt,
            endsAt: finalEndsAt,
            blockedEndsAt,
            checkedAt,
            settings,
            excludeHoldId: lockedHold.id,
          })
        } else if (!lockedHold && staffAware && (effectiveAssignedStaffId || shouldAutoAssign(true, settings))) {
          effectiveAssignedStaffId = await resolveStaffAssignment(tx, {
            venueId,
            productIds: bookedProductIds,
            startsAt: data.startsAt,
            endsAt: finalEndsAt,
            blockedEndsAt,
            checkedAt,
            settings,
            requestedStaffId: effectiveAssignedStaffId ?? undefined,
            excludeHoldId: context.numeroDeApartado,
          })
        } else if (!lockedHold && effectiveAssignedStaffId) {
          const membership = await validateLegacyStaffMembership(tx, venueId, effectiveAssignedStaffId)
          await assertOrganizationStaffAvailability(tx, {
            organizationId: membership.organizationId,
            staffId: effectiveAssignedStaffId,
            startsAt: data.startsAt,
            endsAt: finalEndsAt,
            blockedEndsAt,
            checkedAt,
            excludeHoldId: context.numeroDeApartado,
          })
        }

        const globalLimit = staffAware
          ? (settings.scheduling.pacingMaxPerSlot ?? null)
          : context.writeOrigin === 'DASHBOARD'
            ? null
            : effectiveAppointmentPacing(settings.scheduling.pacingMaxPerSlot)

        if (!lockedHold && globalLimit !== null) {
          const { reservations, holds } = await countAppointmentOccupancy(tx, {
            venueId,
            startsAt: data.startsAt,
            endsAt: finalEndsAt,
            ...(esDelCliente && { blockedEndsAt }),
            // hz:bea1acdf:D1: el suyo pudo guardarse justo antes que esta cita (`numeroDeApartado`): no le quita el lugar a ella misma.
            excludeHoldId: context.numeroDeApartado,
            checkedAt,
          })
          const occupancy = reservations + holds
          if (occupancy >= globalLimit) {
            if (staffAware && context.writeOrigin === 'DASHBOARD') {
              if (!context.allowOverCapacity) {
                throw new ConflictError('El horario está lleno. Confirma si deseas sobre-agendar.', 'OVER_CAPACITY_CONFIRMATION_REQUIRED', {
                  preview: { startsAt: data.startsAt, endsAt: finalEndsAt, occupancy, limit: globalLimit },
                })
              }
              overCapacity = true
            } else {
              throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
            }
          }
        }
      } else if (effectiveAssignedStaffId) {
        if (selfServiceStaffSelection && settings.publicBooking.showStaffPicker !== true) {
          throw new BadRequestError('La selección de profesionista no está habilitada para este negocio')
        }
        const checkedAt = new Date()
        const membership = await validateLegacyStaffMembership(tx, venueId, effectiveAssignedStaffId)
        await assertOrganizationStaffAvailability(tx, {
          organizationId: membership.organizationId,
          staffId: effectiveAssignedStaffId,
          startsAt: data.startsAt,
          endsAt: finalEndsAt,
          blockedEndsAt,
          checkedAt,
        })
      }

      // Calculate deposit with validated product price (if configured as percentage)
      let depositAmount: Prisma.Decimal | null = null
      let depositStatus: string | null = null
      let depositExpiresAt: Date | null = null
      if (nacePagada) {
        depositAmount = nacePagada.monto
        depositStatus = 'PAID'
      } else if (settings.deposits && esDelCliente) {
        // hz:0adff0ce:D6: el depósito es de las reservas EN LÍNEA, como la ventana de arriba. A la cita del personal (panel, POS o
        // MCP) nadie le manda la liga: nacía pendiente y el barrido la cancelaba sola al vencer el plazo.
        const deposit = calculateDepositAmount(
          settings.deposits,
          requestedPartySize,
          product?.price ? Number(new Prisma.Decimal(product.price).add(modifierDelta)) : null,
        )
        if (deposit.required && deposit.amount) {
          depositAmount = deposit.amount
          depositStatus = 'PENDING'
          depositExpiresAt = new Date(Date.now() + minutosParaPagarElAnticipo(settings.deposits) * 60_000)
        }
      }
      const initialStatus: ReservationStatus = nacePagada ? 'CONFIRMED' : depositAmount ? 'PENDING' : autoConfirm ? 'CONFIRMED' : 'PENDING'

      // Layer 0: External calendar busy-block check (Google Calendar et al.).
      // Runs BEFORE table/staff overlap checks so a Google event blocking the
      // venue or staff member rejects the request with a clear domain-specific
      // error instead of the generic "horario ya reservado" message.
      const externalBlock = await checkExternalBusyBlock(tx, {
        venueId,
        staffId: effectiveAssignedStaffId,
        startsAt: data.startsAt,
        endsAt: bloque ? finalEndsAt : blockedEndsAt, // la ya pagada, como arriba
      })
      if (externalBlock) {
        throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
      }

      // Layer 1: Check table overlap (FOR UPDATE NOWAIT)
      if (data.tableId) {
        const tableConflicts = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Reservation"
        WHERE "venueId" = ${venueId}
        AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
        AND ${reservationOverlapSql(data.startsAt, blockedEndsAt)}
        AND "tableId" = ${data.tableId}
        FOR UPDATE NOWAIT
      `
        if (tableConflicts.length > 0) {
          throw new ConflictError('Este horario ya está reservado para esta mesa')
        }
      }

      // Layer 1b: Check staff overlap
      if (effectiveAssignedStaffId) {
        const staffConflicts = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Reservation"
        WHERE "venueId" = ${venueId}
        AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
        AND ${reservationOverlapSql(data.startsAt, blockedEndsAt)}
        AND "assignedStaffId" = ${effectiveAssignedStaffId}
        FOR UPDATE NOWAIT
      `
        // hz:ea4f509b:D7: el apartado de una cita por pagar ocupa a la profesionista como la cita pendiente que hoy existiría.
        const conApartadoDePago = await choqueConApartadoDePago(tx, {
          venueId,
          staffId: effectiveAssignedStaffId,
          startsAt: data.startsAt,
          blockedEndsAt,
          excluirHoldId: consumedAppointmentHoldId,
          excluirCitaPorPagarId: context.apartadoDePago?.checkoutId,
          ahora: new Date(),
        })
        if (staffConflicts.length > 0 || conApartadoDePago) {
          throw new ConflictError(MENSAJE_CHOQUE_DE_ESPECIALISTA, CHOQUE_DE_ESPECIALISTA)
        }
      }

      // Layer 3: cupo del evento.
      if (!isAppointment) {
        await exigirCupoDeEventos(tx, {
          venueId,
          productos: products.filter(selected => selected.id === leadProductId),
          startsAt: data.startsAt,
          blockedEndsAt,
          personas: requestedPartySize,
          settings,
        })
      }

      // Ensure confirmation code is unique within venue
      let finalCode = confirmationCode
      const existing = await tx.reservation.findUnique({
        where: { venueId_confirmationCode: { venueId, confirmationCode: finalCode } },
        select: { id: true },
      })
      if (existing) {
        finalCode = generateConfirmationCode() // Retry once
      }

      const statusLog = appendStatusLog(null, initialStatus, createdById ?? null)

      const reservation = await tx.reservation.create({
        data: {
          ...(context.identidad && { id: context.identidad.id, cancelSecret: context.identidad.cancelSecret }),
          venueId,
          confirmationCode: finalCode,
          status: initialStatus,
          channel: data.channel ?? 'DASHBOARD',
          startsAt: data.startsAt,
          endsAt: finalEndsAt,
          blockedEndsAt,
          duration: finalDuration,
          customerId,
          guestName: data.guestName,
          guestPhone: data.guestPhone,
          guestEmail: data.guestEmail,
          partySize: requestedPartySize,
          tableId: data.tableId,
          productId: leadProductId,
          productIds: productIdsWasProvided ? bookedProductIds : [],
          assignedStaffId: effectiveAssignedStaffId,
          depositAmount,
          depositStatus: depositStatus as any,
          depositExpiresAt,
          // hz:0f02ba7c:D5: el número de la página gana, también con anticipo: con él la reconoce su segundo envío.
          idempotencyKey: context.numeroDeApartado
            ? llaveDelApartado(venueId, context.numeroDeApartado)
            : depositAmount && !nacePagada
              ? depositIdempotencyKey
              : undefined,
          ...(nacePagada && {
            politicaDesde: nacePagada.aceptadaEn,
            depositPaidAt: nacePagada.pagadaEn,
            depositProcessorRef: nacePagada.paymentIntentId,
            checkoutSessionId: nacePagada.checkoutSessionId,
            ecommerceMerchantId: nacePagada.ecommerceMerchantId,
          }),
          ...(context.writeOrigin === 'PUBLIC' && context.cobroAceptado !== undefined && { cobroAceptado: context.cobroAceptado }),
          createdById,
          confirmedAt: initialStatus === 'CONFIRMED' ? new Date() : null,
          specialRequests: data.specialRequests,
          internalNotes: data.internalNotes,
          tags: data.tags ?? [],
          statusLog,
        },
        include: {
          customer: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
          table: { select: { id: true, number: true, capacity: true } },
          product: { select: { id: true, name: true, price: true } },
          assignedStaff: { select: { id: true, firstName: true, lastName: true } },
        },
      })

      if (modifierRows.length > 0) {
        await tx.reservationModifier.createMany({
          data: modifierRows.map(r => ({
            reservationId: reservation.id,
            productId: r.productId,
            modifierId: r.modifierId,
            name: r.name,
            quantity: r.quantity,
            price: r.price,
          })),
        })
      }

      // ---- Google Calendar push outbox (Phase 2) ----
      // Co-commit one outbox row per target connection so the push is atomic
      // with the reservation INSERT. Class reservations don't flow through this
      // path — they're created in `createClassReservation` (public controller)
      // which handles roster-update push semantics (spec §14.2).
      const targets = await resolveReservationPushTargets(tx, {
        venueId,
        assignedStaffId: reservation.assignedStaffId ?? null,
      })
      const pushRowIds =
        targets.length > 0
          ? await enqueuePush(tx, {
              source: { kind: 'reservation', reservationId: reservation.id },
              venueId,
              operation: 'CREATE',
              targetConnectionIds: targets.map(t => t.id),
            })
          : []

      if (consumedAppointmentHoldId) {
        await tx.slotHold.deleteMany({ where: { id: consumedAppointmentHoldId, venueId } })
      } else if (context.numeroDeApartado) {
        // hz:a71fa74a:D7: su apartado llegó mientras se guardaba la cita; con ella ya no aparta nada.
        await tx.slotHold.deleteMany({
          where: { id: context.numeroDeApartado, venueId, heldForReservationId: null, reservationCheckout: null },
        })
      }

      if (context.enLaMismaTransaccion) await context.enLaMismaTransaccion(tx, reservation, modifierRows)
      await quedaHecho(tx, 'create_reservation')

      return { reservation, pushRowIds, overCapacity }
    },
    { reintentarInterbloqueo: true, etiqueta: 'createReservation' },
  )

  logger.info(
    `✅ [RESERVATION] Created ${reservation.reservation.confirmationCode} | venue=${venueId} status=${reservation.reservation.status} table=${data.tableId ?? 'none'} staff=${reservation.reservation.assignedStaffId ?? 'none'}`,
  )

  // Fire-and-forget RMQ publish AFTER the transaction commits. Sweeper is the
  // retry path if RMQ is down; we never block the request on this.
  if (reservation.pushRowIds.length > 0) {
    publishPushNotification(reservation.pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after createReservation (sweeper will retry)', {
        err,
        rowIds: reservation.pushRowIds,
        reservationId: reservation.reservation.id,
      }),
    )
  }

  logAction({
    staffId: createdById,
    venueId,
    action: 'RESERVATION_CREATED',
    entity: 'Reservation',
    entityId: reservation.reservation.id,
    data: { status: reservation.reservation.status, confirmationCode: reservation.reservation.confirmationCode },
  })

  return reservation.overCapacity ? { ...reservation.reservation, overCapacity: true as const } : reservation.reservation
}

// ---- List / Get ----

export interface ReservationFilters {
  status?: ReservationStatus | ReservationStatus[]
  dateFrom?: Date
  dateTo?: Date
  tableId?: string
  staffId?: string
  productId?: string
  // Channel accepts single value or array (multi-select)
  channel?: ReservationChannel | ReservationChannel[]
  search?: string // name, phone, confirmation code
}

export const RESERVATION_INCLUDE = {
  customer: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
  table: { select: { id: true, number: true, capacity: true } },
  // `layoutConfig` es el acomodo del salón (tapetes / reformers / bicis) que se
  // arma en Ajustes del servicio. Va aquí porque `Reservation.spotIds` guarda
  // IDs sueltos: sin el layout nadie puede traducir "3" a "Tapete 3".
  product: { select: { id: true, name: true, price: true, layoutConfig: true } },
  assignedStaff: { select: { id: true, firstName: true, lastName: true } },
  // 🔴 En una CLASE el instructor vive en la sesión, no en la reserva: medido,
  // 44 de 44 sesiones traen `assignedStaffId` y 0 de 9 reservas de clase lo
  // traen. Sin esto el kiosco y el POS no tienen forma de decir con quién es la
  // clase — se perdía en silencio.
  classSession: {
    select: {
      id: true,
      capacity: true,
      assignedStaff: { select: { id: true, firstName: true, lastName: true } },
      product: { select: { id: true, name: true } },
    },
  },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  // Asistencia verificada (16-nov-2026): quién marcó la llegada a mano (o desde la lista de una app vieja). Campo nuevo y
  // opcional: las apps que no lo conocen lo ignoran.
  checkedInBy: { select: { id: true, firstName: true, lastName: true } },
  // Picked modifiers — surfaced so the dashboard reservation detail / TPV
  // shows the full breakdown and the cashier charges the correct total.
  modifiers: {
    select: { id: true, productId: true, name: true, quantity: true, price: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  },
} as const

interface ReservationService {
  id: string
  name: string
  price: Prisma.Decimal | null
  duration: number | null
}

/**
 * Resolve the full ORDERED list of booked services for a reservation.
 *
 * `productIds` is a scalar text[], NOT a relation, so Prisma cannot `include`
 * it. Without this the reservation views only ever surfaced the lead `product`,
 * so a booking like "Baby Boomer + Manicure/Pedicure/Spa" looked like a single
 * service and its 2nd service silently disappeared from the UI. We fetch the
 * products here and attach them as `services`, preserving booking order.
 */
export async function attachServices<T extends ServiceResolvable>(reservation: T) {
  const [withServices] = await attachServicesMany([reservation])
  return withServices
}

/**
 * Batched `attachServices` for lists (calendar, etc.) — ONE product query per
 * page. The resolution itself lives in the shared resolver so the dashboard
 * and Google Calendar don't have divergent definitions of "the services of a
 * reservation".
 */
async function attachServicesMany<T extends ServiceResolvable>(reservations: T[]): Promise<(T & { services: ReservationService[] })[]> {
  return resolveServicesMany(reservations)
}

export async function getReservations(venueId: string, filters: ReservationFilters, page = 1, pageSize = 50) {
  const where: Prisma.ReservationWhereInput = { venueId }

  if (filters.status) {
    where.status = Array.isArray(filters.status) ? { in: filters.status } : filters.status
  }
  if (filters.dateFrom || filters.dateTo) {
    where.startsAt = {}
    if (filters.dateFrom) where.startsAt.gte = filters.dateFrom
    if (filters.dateTo) where.startsAt.lte = filters.dateTo
  }
  if (filters.tableId) where.tableId = filters.tableId
  if (filters.staffId) where.assignedStaffId = filters.staffId
  if (filters.productId) where.productId = filters.productId
  if (filters.channel) {
    where.channel = Array.isArray(filters.channel) ? { in: filters.channel } : filters.channel
  }
  if (filters.search) {
    where.OR = [
      { guestName: { contains: filters.search, mode: 'insensitive' } },
      { guestPhone: { contains: filters.search } },
      { confirmationCode: { contains: filters.search, mode: 'insensitive' } },
      { customer: { firstName: { contains: filters.search, mode: 'insensitive' } } },
      { customer: { lastName: { contains: filters.search, mode: 'insensitive' } } },
      { customer: { phone: { contains: filters.search } } },
    ]
  }

  const skip = (page - 1) * pageSize

  const [data, total] = await prisma.$transaction([
    prisma.reservation.findMany({
      where,
      include: RESERVATION_INCLUDE,
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      skip,
      take: pageSize,
    }),
    prisma.reservation.count({ where }),
  ])

  return {
    // Same treatment the detail and calendar views get: a multi-service
    // appointment must list EVERY service here too. Without this the list only
    // ever showed the lead service, so staff could not tell what was actually
    // booked without opening each row.
    data: await attachServicesMany(data),
    meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
  }
}

/** «Ana», «Gómez» → «Ana G.» (la misma regla corta de la lista del kiosco); sin apellido, sólo el nombre. */
function shortStaffName(first: string, last: string): string {
  const f = first.trim()
  const l = last.trim()
  return l ? `${f} ${l[0].toUpperCase()}.` : f
}

/**
 * D6 (16-nov): el historial dice QUIÉN, no su id. Cada entrada de una persona lleva `byName` («Ana P.»); `by` no cambia (lo leen
 * las apps). «service:…» (kiosco, procesos) y un id que ya no existe se quedan sin nombre: el panel los rotula o los omite.
 * Una sola lectura acotada (el historial de UNA reserva).
 */
async function conNombresEnElHistorial<T extends { statusLog: Prisma.JsonValue }>(r: T): Promise<T> {
  const log = Array.isArray(r.statusLog) ? r.statusLog : []
  const autorDe = (e: Prisma.JsonValue) =>
    e && typeof e === 'object' && !Array.isArray(e) && typeof e.by === 'string' && !e.by.startsWith('service:') ? e.by : null
  const ids = [...new Set(log.map(autorDe).filter((x): x is string => x !== null))].slice(0, 50)
  if (ids.length === 0) return r
  const personas = await prisma.staff.findMany({
    where: { id: { in: ids } },
    select: { id: true, firstName: true, lastName: true },
    take: 50,
  })
  const nombre = new Map(personas.map(p => [p.id, shortStaffName(p.firstName, p.lastName)]))
  const statusLog = log.map(e => {
    const id = autorDe(e)
    return id && nombre.has(id) ? { ...(e as Prisma.JsonObject), byName: nombre.get(id)! } : e
  })
  return { ...r, statusLog }
}

export async function getReservationById(venueId: string, reservationId: string) {
  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    // D4: la corrección de un «No asistió». Pendiente abierto = `pending.length > 0 && resolvedAt == null`.
    include: {
      ...RESERVATION_INCLUDE,
      noShowCorrection: { select: { pending: true, resolvedAt: true, source: true, createdAt: true, actorStaffId: true } },
    },
  })
  if (!reservation) throw new NotFoundError('Reservación no encontrada')
  const conServicios = await conNombresEnElHistorial(await attachServices(reservation))
  // hz:0e9fdf20:D8: cada servicio con el precio que le va a cobrar la llegada, no el de hoy.
  const precios = (await cuentaPrevista(prisma, { venueId, reservationId }))?.precios
  // hz:97e5caff:D1: la ficha dice si su cuenta sigue sin cobrar, también después de completarla.
  const unpaidOrder = await cuentaSinCobrarDeLaReserva(prisma, { reservationId, venueId })
  const withServices = {
    ...conServicios,
    services: conServicios.services.map(s => ({ ...s, price: precios?.get(s.id) ?? s.price })),
    unpaidOrder,
    // hz:15ec4b14:D22 (aditivo): su paquete ya pagó la cuenta que se abrió al llegar. Si arriba debía, no se dicen las dos cosas a la vez.
    paidWithPack: !unpaidOrder && (await laPagoSuPaquete(prisma, venueId, reservationId)),
    // hz:db4e970e:D1: ya llegó, ¿todavía se corrige quién la atendió?
    staffLocked: CITA_YA_ATENDIDA.includes(reservation.status) ? await personaFijaDeLaCita(prisma, { venueId, reservationId }) : null,
    ...(await anticipoEnLaFicha(reservation)),
  }
  if (!withServices.noShowCorrection) return { ...withServices, noShowCorrection: null }
  // La corrección no tiene relación con Staff: UNA lectura acotada (el detalle es de una sola reserva). El kiosco no tiene autor.
  const { actorStaffId, ...correction } = withServices.noShowCorrection
  const actor = actorStaffId
    ? await prisma.staff.findUnique({ where: { id: actorStaffId }, select: { firstName: true, lastName: true } })
    : null
  return { ...withServices, noShowCorrection: { ...correction, actorName: actor ? shortStaffName(actor.firstName, actor.lastName) : null } }
}

export async function getReservationByCancelSecret(venueId: string, cancelSecret: string) {
  const include = {
    table: { select: { id: true, number: true } },
    product: { select: { id: true, name: true, price: true } },
    assignedStaff: { select: { id: true, firstName: true, lastName: true } },
    venue: { select: { name: true, slug: true, timezone: true } },
    modifiers: {
      select: { id: true, productId: true, name: true, quantity: true, price: true, createdAt: true },
      orderBy: { createdAt: 'asc' as const },
    },
  }
  const abierta = await prisma.reservation.findFirst({
    where: { cancelSecret, venue: { slug: venueId } }, // venueId here is actually venueSlug for public routes
    include,
  })
  if (!abierta) throw new NotFoundError('Reservación no encontrada')
  // hz:ea4f509b:D2: la liga de una reserva que se cambió de clase abre la reserva VIGENTE (la vieja quedó cancelada apuntándole, y la
  // nueva pudo cambiarse otra vez). Así la liga del correo viejo y la página de reservas ya publicada siguen en su reserva de hoy.
  let reservation = abierta
  if (abierta.changedToReservationId) {
    const cadena = await cadenaDeCambios(prisma, abierta.venueId, abierta.id)
    reservation =
      (await prisma.reservation.findFirst({ where: { id: cadena[cadena.length - 1], venueId: abierta.venueId }, include })) ?? abierta
  }
  return Object.assign(reservation, {
    /** Código de la reserva cuya liga se abrió, si fue una que se cambió de clase; null si es la liga de esta misma. */
    abiertaConLigaDe: abierta.changedToReservationId ? abierta.confirmationCode : null,
    /** La reserva dueña de la liga (la que vio quien la abrió con una página sin `expectedConfirmationCode`). */
    idDeLaLiga: abierta.id,
  })
}

/**
 * hz:ea4f509b:D2: la cadena de cambios de clase que sale de una reserva, en orden: [ella, la que la reemplazó, …, la de hoy]. Una sola
 * consulta y sin tope práctico (Codex r4 #7): cada cambio apunta a una reserva recién creada, así que no hay ciclos; el límite de 1,000
 * sólo protege de un dato roto.
 */
async function cadenaDeCambios(db: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string, desdeId: string): Promise<string[]> {
  const filas = await db.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE cadena AS (
      SELECT id, "changedToReservationId", 0 AS n FROM "Reservation" WHERE id = ${desdeId} AND "venueId" = ${venueId}
      UNION ALL
      SELECT r.id, r."changedToReservationId", c.n + 1
      FROM "Reservation" r JOIN cadena c ON r.id = c."changedToReservationId"
      WHERE r."venueId" = ${venueId} AND c.n < 1000
    )
    SELECT id FROM cadena ORDER BY n`
  return filas.length > 0 ? filas.map(f => f.id) : [desdeId]
}

/**
 * hz:ea4f509b:D2 (dirección del founder, 7-dic: «avisar que cambió», como el `version` de Square): la reserva que alguien VIO ya no es la
 * de hoy (se cambió de clase o se canceló). Se contesta 409 con la de hoy para que la pantalla la vuelva a leer; no se toca nada.
 */
export async function reservaCambiada(venueId: string, vistaId: string, db: Prisma.TransactionClient = prisma): Promise<ConflictError> {
  const cadena = await cadenaDeCambios(db, venueId, vistaId)
  const hoy = await db.reservation.findFirst({
    where: { id: cadena[cadena.length - 1], venueId },
    select: {
      id: true,
      confirmationCode: true,
      status: true,
      startsAt: true,
      product: { select: { name: true } },
      venue: { select: { timezone: true } },
    },
  })
  if (!hoy) return new ConflictError('La reserva cambió. Revisa y vuelve a intentarlo.', 'RESERVATION_CHANGED')
  const className = hoy.product?.name ?? null
  const cuando = formatInTimeZone(hoy.startsAt, hoy.venue?.timezone || 'America/Mexico_City', "EEE d 'de' MMM, HH:mm", { locale: esLocale })
  const ahora =
    hoy.status === 'CANCELLED'
      ? 'La reserva cambió: ahora está cancelada.'
      : `La reserva cambió: ahora es ${className ?? 'otra clase'} ${cuando} (${hoy.confirmationCode}). Revisa y vuelve a intentarlo.`
  return new ConflictError(ahora, 'RESERVATION_CHANGED', {
    reservationId: hoy.id,
    confirmationCode: hoy.confirmationCode,
    status: hoy.status,
    startsAt: hoy.startsAt,
    className,
  })
}

/**
 * hz:ea4f509b:D2: la reserva que vio quien abrió una liga. La página manda el código que tenía en pantalla (`expectedConfirmationCode`);
 * una página vieja no lo manda y cuenta la reserva dueña de la liga, nunca la vigente: así una pantalla que enseña la clase de las 9 no
 * cancela ni cambia la de las 10 que puso RECEPCIÓN. Un código que no es de la cadena de esa liga no se usa: 409 con la de hoy.
 */
export async function reservaVista(liga: { venueId: string; idDeLaLiga: string }, codigoVisto: unknown): Promise<string> {
  if (typeof codigoVisto !== 'string' || codigoVisto.length === 0) return liga.idDeLaLiga
  const cadena = await cadenaDeCambios(prisma, liga.venueId, liga.idDeLaLiga)
  const vista = await prisma.reservation.findFirst({
    where: { venueId: liga.venueId, confirmationCode: codigoVisto, id: { in: cadena } },
    select: { id: true },
  })
  if (!vista) throw await reservaCambiada(liga.venueId, liga.idDeLaLiga)
  return vista.id
}

// ---- Stats ----

export async function getReservationStats(venueId: string, dateFrom: Date, dateTo: Date) {
  // hz:ea4f509b:D2: un cambio de clase deja el folio de antes ligado al nuevo (`changedToReservationId`); sólo cuenta el vigente,
  // así una alumna movida dentro del mismo día cuenta una vez (y no baja la «Tasa No Show»).
  const where = { venueId, startsAt: { gte: dateFrom, lte: dateTo }, changedToReservationId: null }
  const [total, byStatus, byChannel] = await prisma.$transaction([
    prisma.reservation.count({ where }),
    prisma.reservation.groupBy({
      by: ['status'],
      _count: { _all: true },
      orderBy: { status: 'asc' },
      where,
    }),
    prisma.reservation.groupBy({
      by: ['channel'],
      _count: { _all: true },
      orderBy: { channel: 'asc' },
      where,
    }),
  ])

  const statusMap = Object.fromEntries(byStatus.map(s => [s.status, (s._count as any)?._all ?? 0]))
  const channelMap = Object.fromEntries(byChannel.map(c => [c.channel, (c._count as any)?._all ?? 0]))
  const noShowRate = total > 0 ? ((statusMap['NO_SHOW'] ?? 0) / total) * 100 : 0

  return { total, byStatus: statusMap, byChannel: channelMap, noShowRate: Math.round(noShowRate * 10) / 10 }
}

// ---- State Transition Methods ----

export const PASS_ARRIVAL_PENDING = 'PASS_ARRIVAL_PENDING'

async function transitionReservation(
  venueId: string,
  reservationId: string,
  // La llegada (CHECKED_IN) nunca pasa por aquí: la escriben el check-in y «Sí llegó», que dejan la marca del sello
  // (hz:ca384958:D4; `tests/unit/architecture/llegadaMarcaElSello.test.ts`).
  targetStatus: Exclude<ReservationStatus, 'CHECKED_IN'>,
  by: string | null,
  reason?: string,
  extraData?: Partial<Prisma.ReservationUpdateInput>,
  /** Corre en la MISMA transacción que el cambio de estado: si falla, la reserva no cambia y se puede reintentar. */
  enLaMismaTransaccion?: (
    tx: Prisma.TransactionClient,
    updated: Pick<
      Prisma.ReservationGetPayload<object>,
      | 'id'
      | 'venueId'
      | 'createdAt'
      | 'politicaDesde'
      | 'startsAt'
      | 'depositStatus'
      | 'depositProcessorRef'
      | 'depositRequestedAt'
      | 'checkoutSessionId'
      | 'refundStatus'
      | 'classTimeChangedAt'
      | 'classSessionId'
      | 'channel'
      | 'createdById'
      | 'confirmedAt'
    >,
  ) => Promise<void>,
  /** La hora con la que se decidió: el cierre automático de faltas calculó con ella la tolerancia; una persona la veía en su pantalla. */
  startsAtVisto?: Date,
  /** Corre antes de escribir y con la cita tomada: si truena, no cambia nada. */
  antesDeEscribir?: (tx: Prisma.TransactionClient, tomada: { startsAt: Date } | undefined) => Promise<unknown>,
  /** ¿Dijo qué se hace con lo que ya pagó? Sólo cambia lo que se le contesta si la cita ya es a otra hora. */
  decideSuDinero = false,
) {
  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
  })
  if (!reservation) throw new NotFoundError('Reservación no encontrada')
  // hz:ea4f509b:D2 (Codex r4 #1): quien la ve todavía enseña la reserva de antes de un cambio de clase.
  if (reservation.changedToReservationId) throw await reservaCambiada(venueId, reservationId)

  validateTransition(reservation.status, targetStatus)

  const statusLog = appendStatusLog(reservation.statusLog, targetStatus, by, reason)

  const timestampField: Record<string, string> = {
    CONFIRMED: 'confirmedAt',
    COMPLETED: 'completedAt',
    CANCELLED: 'cancelledAt',
    NO_SHOW: 'noShowAt',
  }

  const updateData: Prisma.ReservationUpdateInput = {
    status: targetStatus,
    statusLog,
    ...(timestampField[targetStatus] ? { [timestampField[targetStatus]]: new Date() } : {}),
    ...extraData,
  }

  // Wrap update + outbox enqueue in a single transaction so the gcal push row
  // commits atomically with the status change. Without this, a crash between
  // updateMany and enqueuePush would leave the reservation cancelled but
  // Google still showing the event.
  const { updated, pushRowIds } = await prisma.$transaction(async tx => {
    // Conector de pases: el no-show AUTOMÁTICO no cierra una reserva cuyo socio ya marcó su llegada en el agregador y aún
    // puede confirmarse (si no, el check-in posterior da 409 y la visita no se cobra). Bajo el MISMO candado de fila que toma
    // la ingesta de visitas (`visit.service.ts` ingestCheckin): o la visita ya existe y se ve aquí, o la ingesta espera.
    if (targetStatus === 'NO_SHOW' && by === 'SYSTEM') {
      const filas = await tx.$queryRaw<{ id: string; startsAt: Date }[]>`
        SELECT id, "startsAt" FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`
      // hz:ea4f509b:D2 (Codex r1 #8, r2 #3): si reagendaron la CITA entre la lista del cierre automático y este candado (la misma
      // reserva, otra hora), la tolerancia se calculó con la hora vieja: no se marca y el siguiente tick la evalúa con la nueva. Una
      // clase nunca cambia de hora: cambiarla de clase cancela la vieja y la transición ya no aplica.
      const inicio = filas?.[0]?.startsAt
      const cambio = startsAtVisto ? inicio?.getTime() !== startsAtVisto.getTime() : !!inicio && inicio.getTime() > Date.now()
      if (inicio && cambio) {
        throw new ConflictError('La reserva cambió de horario: todavía no le toca «No se presentó».', 'NO_SHOW_NOT_DUE')
      }
      const llegadaPorConfirmar = await tx.aggregatorVisit.count({
        where: { reservationId, status: 'PENDING', deadlineAt: { gt: new Date() } },
      })
      if (llegadaPorConfirmar > 0) {
        throw new ConflictError('El socio del pase ya marcó su llegada; se espera la confirmación del estudio', PASS_ARRIVAL_PENDING)
      }
      // hz:0e9fdf20:D1: lo pudo pagar después de la lista del cierre automático.
      if (await depositoSinDecidir(tx, { venueId, reservationId }))
        throw new ConflictError('Trae un pago por adelantado: primero di qué pasó en la caja', DEPOSIT_NEEDS_ANSWER)
    }
    // Lo del cierre automático ya se revisó arriba.
    const horaDeQuienDecide = by === 'SYSTEM' ? undefined : startsAtVisto
    if (antesDeEscribir || horaDeQuienDecide) {
      const filas = await tx.$queryRaw<{ startsAt: Date }[]>`
        SELECT "startsAt" FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
      if (filas?.[0]) revisarHoraVista(filas[0], horaDeQuienDecide, decideSuDinero)
      await antesDeEscribir?.(tx, filas?.[0])
    }
    // RACE GUARD: only update if the row is still in the source status we just read.
    // Two concurrent cancel requests would both pass validateTransition above (since
    // they both saw `CONFIRMED`), then both run the unguarded `update`, both succeed,
    // both fire downstream side-effects (refund, notifications). The conditional
    // updateMany makes exactly one of them succeed (rowsAffected=1) and the rest get
    // rowsAffected=0 → we throw the same error the validator would.
    const guarded = await tx.reservation.updateMany({
      where: { id: reservationId, status: reservation.status },
      data: updateData as any, // updateMany accepts the same scalar fields as update
    })
    if (guarded.count === 0) {
      throw new BadRequestError('La reservación ya fue modificada por otro proceso. Recarga e intenta de nuevo.')
    }

    const updated = await tx.reservation.findUniqueOrThrow({
      where: { id: reservationId },
      include: RESERVATION_INCLUDE,
    })

    await enLaMismaTransaccion?.(tx, updated)

    // ---- Google Calendar push outbox (Phase 2) ----
    // Only CANCELLED transitions need a gcal push from this code path. Other
    // state changes (CONFIRMED, CHECKED_IN, COMPLETED, NO_SHOW) don't mutate
    // the calendar event — the event was created at CREATE time and is
    // updated via `updateReservation` when time/staff change.
    let pushRowIds: string[] = []
    if (targetStatus === 'CANCELLED') {
      if (updated.classSessionId) {
        // Attendee cancel: bump the class's roster event, don't emit per-attendee CANCEL.
        const classSession = await tx.classSession.findUnique({
          where: { id: updated.classSessionId },
          select: { assignedStaffId: true },
        })
        if (classSession) {
          const classTargets = await resolveClassSessionPushTargets(tx, {
            venueId,
            assignedStaffId: classSession.assignedStaffId ?? null,
          })
          if (classTargets.length > 0) {
            await enqueuePush(tx, {
              source: { kind: 'class', classSessionId: updated.classSessionId },
              venueId,
              operation: 'UPDATE_ROSTER',
              targetConnectionIds: classTargets.map(t => t.id),
              debounceUntil: new Date(Date.now() + 30_000),
            })
            // Roster rows are intentionally debounced — sweeper picks them up.
          }
        }
        await cancelPassBookingFromVenue(tx, reservationId)
        await enqueuePassSessionSync(tx, venueId, updated.classSessionId)
      } else {
        const targets = await resolveReservationPushTargets(tx, {
          venueId,
          assignedStaffId: updated.assignedStaffId ?? null,
        })
        if (targets.length > 0) {
          // Collapse any earlier PENDING CREATE/UPDATE rows for this syncKey
          // BEFORE enqueuing the CANCEL so the worker sees a clean state.
          const now = new Date()
          for (const target of targets) {
            const syncKey = buildSyncKey({
              kind: 'reservation',
              reservationId: updated.id,
              connectionId: target.id,
            })
            await collapseSupersededOps(tx, syncKey, now)
          }
          pushRowIds = await enqueuePush(tx, {
            source: { kind: 'reservation', reservationId: updated.id },
            venueId,
            operation: 'CANCEL',
            targetConnectionIds: targets.map(t => t.id),
          })
        }
      }
    }

    return { updated, pushRowIds }
  })

  if (pushRowIds.length > 0) {
    publishPushNotification(pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after transitionReservation (sweeper will retry)', {
        err,
        rowIds: pushRowIds,
        reservationId,
      }),
    )
  }

  logger.info(`✅ [RESERVATION] ${reservation.confirmationCode} transitioned ${reservation.status} → ${targetStatus} by=${by ?? 'system'}`)

  const STATUS_TO_ACTION: Partial<Record<ReservationStatus, string>> = {
    CONFIRMED: 'RESERVATION_CONFIRMED',
    CHECKED_IN: 'RESERVATION_CHECKED_IN',
    COMPLETED: 'RESERVATION_COMPLETED',
    NO_SHOW: 'RESERVATION_NO_SHOW',
    CANCELLED: 'RESERVATION_CANCELLED',
  }
  const logActionName = STATUS_TO_ACTION[targetStatus]
  if (logActionName) {
    // `by` can be a real Staff ID OR a sentinel string ('SYSTEM' for the
    // auto-no-show job, 'CUSTOMER' for self-service cancel). Only pass it
    // through as staffId when it looks like an actual ID — otherwise the
    // ActivityLog_staffId_fkey would fail. logAction normalizes these too,
    // but keeping the intent explicit here makes the audit trail readable.
    const isRealStaff = !!by && by !== 'SYSTEM' && by !== 'CUSTOMER' && by !== 'PUBLIC' && by !== 'WEBHOOK'
    logAction({
      staffId: isRealStaff ? by : undefined,
      venueId,
      action: logActionName,
      entity: 'Reservation',
      entityId: updated.id,
      data: {
        status: updated.status,
        confirmationCode: updated.confirmationCode,
        ...(!isRealStaff && by ? { actor: by } : {}),
      },
    })
  }

  return updated
}

export async function confirmReservation(venueId: string, reservationId: string, confirmedById: string) {
  return transitionReservation(venueId, reservationId, 'CONFIRMED', confirmedById)
}

// Fase 0.C: `checkInReservation` se movió a src/services/reservation/checkIn.service.ts —
// comando PURO en tx (CAS + statusLog + ActivityLog, idempotente, PENDING|CONFIRMED → CHECKED_IN,
// sin orden) y wrapper `checkInReservationAndOpenOrder` (COUNTER: abre la orden fuera de la tx,
// respuesta plana con orderId/orderCreated/orderError). Antes aquí: sólo CONFIRMED, no idempotente,
// y el fallo de la orden se tragaba sin rastro.

export async function completeReservation(venueId: string, reservationId: string, completedBy: string) {
  const completada = await transitionReservation(venueId, reservationId, 'COMPLETED', completedBy)
  // hz:97e5caff:D1: ya quedó completada. Si leer su cuenta falla, va sin el campo («no se sabe»), nunca null («no debe nada»).
  try {
    return { ...completada, unpaidOrder: await cuentaSinCobrarDeLaReserva(prisma, { reservationId, venueId }) }
  } catch (error) {
    logger.error('[RESERVATION] Se completó, pero no se pudo leer si su cuenta sigue sin cobrar', { venueId, reservationId, error })
    return completada
  }
}

/** La devolución de la clase de un «No asistió» empieza con esto; «Sí llegó» (`undoNoShow.service.ts`) la busca por aquí. */
export const NO_SHOW_REFUND_REASON_PREFIX = 'No-show refund'

/**
 * «No vino» sobre una que ya está en «No asistió» (hz:0e9fdf20:D1): la contesta tal cual, sin mover su hora. Sobre su dinero sólo decide
 * si viene dicho y nadie había decidido (hz:0e9fdf20:D4). `null`: no está en «No asistió»; 409 si ya contestaron otra cosa o cambió de hora.
 */
async function contestarNoVino(venueId: string, reservationId: string, decision?: 'REFUND' | 'KEEP', startsAtVisto?: Date) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
    const cita = await tx.reservation.findFirst({ where: { id: reservationId, venueId, status: 'NO_SHOW' }, include: RESERVATION_INCLUDE })
    const decidido =
      cita && decision && (await decidirDeposito(tx, { venueId, reservationId, decision, soloSinDecidir: true, startsAtVisto }))
    // Decidida ahora, o la misma respuesta otra vez: no choca con nadie.
    if (decidido && decidido.resultado !== 'NO_APLICA')
      return { cita: Object.assign(cita, decidido.cita), aplicada: decidido.resultado === 'APLICADA' }
    await revisarRespuesta(tx, { venueId, reservationId }, 'NO_SHOW')
    return cita && { cita, aplicada: false }
  })
}

/** Lo que una persona decidió ya quedó guardado: se hace, y la respuesta dice cómo quedó. */
async function hacerLoDecidido<T extends Reservation>(
  cita: T,
  decision: DecisionDelDeposito,
  staffId: string,
  avisar: boolean,
  procedencia?: Record<string, string>,
): Promise<T> {
  await trasDecidir({ cita, decision, staffId, avisar, procedencia })
  // Si no se puede releer, la copia ya trae lo decidido.
  const deposito = await prisma.reservation
    .findFirst({ where: { id: cita.id, venueId: cita.venueId }, select: LECTURA_DEL_DEPOSITO })
    .catch(() => null)
  return Object.assign(cita, deposito)
}

export async function markNoShow(
  venueId: string,
  reservationId: string,
  markedBy: string,
  opts: {
    /** La hora con la que se decidió marcarla. Si la cita ya es a otra, 409 y no cambia nada. */
    startsAtVisto?: Date
    answersDepositQuestion?: boolean
    /** Qué se hace con lo que ya pagó. Sin decirlo, queda sin decidir (hz:0e9fdf20:D4). */
    deposit?: 'REFUND' | 'KEEP'
    /** Para la Bitácora de lo decidido: desde dónde se pidió, igual que al cancelar. */
    procedencia?: Record<string, string>
  } = {},
) {
  const { deposit, procedencia } = opts
  const creditPackService = await import('./creditPack.public.service')
  let updated: Awaited<ReturnType<typeof transitionReservation>>
  let aplicada = false
  try {
    updated = await transitionReservation(
      venueId,
      reservationId,
      'NO_SHOW',
      markedBy,
      undefined,
      undefined,
      // Junto con el estado: si algo de esto falla, la cita sigue como estaba y se repite.
      async (tx, marcada) => {
        // hz:2790c379:D5: la clase del paquete, si el negocio la devuelve. Iba después: un fallo dejaba la falta puesta y la clase perdida.
        if (politicaConQueReservo(await getReservationSettings(venueId, tx, true), marcada).creditNoShowRefund) {
          await creditPackService.refundCreditsForReservation(
            {
              venueId,
              reservationId: marcada.id,
              startsAt: marcada.startsAt,
              // ALWAYS so noShow refund is full when the toggle is on
              policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
              reasonPrefix: NO_SHOW_REFUND_REASON_PREFIX,
            },
            tx,
          )
        }
        if (!deposit) return
        // Sólo lo que la ficha pregunta (`noShowOptions`): lo de quien pagó todo sigue ahí, con «Devolver» aparte.
        const decidido = await decidirDeposito(tx, { venueId, reservationId, decision: deposit, soloSinDecidir: true })
        Object.assign(marcada, decidido.cita)
        aplicada = decidido.resultado === 'APLICADA'
      },
      opts.startsAtVisto,
      opts.answersDepositQuestion ? tx => revisarRespuesta(tx, { venueId, reservationId }, 'NO_SHOW') : undefined,
      !!deposit,
    )
  } catch (error) {
    // Ya estaba en «No asistió», o contestaron otra cosa antes (409).
    const yaEstaba =
      (opts.answersDepositQuestion || deposit) && (await contestarNoVino(venueId, reservationId, deposit, opts.startsAtVisto))
    if (!yaEstaba) throw error
    return deposit && yaEstaba.aplicada ? hacerLoDecidido(yaEstaba.cita, deposit, markedBy, true, procedencia) : yaEstaba.cita
  }

  // hz:0e9fdf20:D1: la liga que pidió el personal ya no se paga. El depósito en línea sigue como estaba.
  if (updated.depositRequestedAt) vencerLigasAlCancelar([updated])

  // hz:0e9fdf20:D4: lo que ya pagó no se retiene solo, ni con «Perder depósito al cancelar» prendido: lo decide una persona (`deposit`).

  return deposit && aplicada ? hacerLoDecidido(updated, deposit, markedBy, true, procedencia) : updated
}

export async function cancelReservation(
  venueId: string,
  reservationId: string,
  cancelledBy: string, // Staff ID, "CUSTOMER", or "SYSTEM"
  reason?: string,
  // hz:6ecaa6e1:D2 (Codex r2 #1): el momento en que se admitió la cancelación (la liga lo manda); con él se decide si la clase movida
  // por el estudio todavía no empezaba. Así una cancelación aceptada antes del inicio no pierde lo prometido si se escribe después.
  // `deposit` (hz:0e9fdf20:D4): lo que contestó quien canceló sobre el dinero que el CLIENTE ya pagó. `startsAtVisto`: la hora que veía al
  // cancelar; si la cita ya es a otra, 409 y no cambia nada. `procedencia`: para su bitácora.
  // `clasesVistas` (hz:39ee10e9:D9): cuántas clases del paquete se dijo que regresan; si ya son otras, no se cancela.
  opciones: {
    decididaEn?: Date
    deposit?: DecisionDelDeposito
    startsAtVisto?: Date
    procedencia?: Record<string, string>
    clasesVistas?: number
  } = {},
) {
  const decididaEn = opciones.decididaEn ?? new Date()
  // La clase del paquete se devuelve en la MISMA transacción que la cancelación (D13, 2-nov-2026): si falla, la reserva sigue
  // viva y se puede reintentar. Antes iba después: un fallo la dejaba cancelada, sin su clase y sin forma de repetirlo.
  let refundResult: { creditsRefunded: number; policyApplied: string } = {
    creditsRefunded: 0,
    policyApplied: 'no-credits-used',
  }
  const creditPackService = await import('./creditPack.public.service')
  let updated: Awaited<ReturnType<typeof transitionReservation>>
  /** Lo que decidió una persona y quedó escrito. */
  let decidida: DecisionDelDeposito | undefined
  try {
    updated = await transitionReservation(
      venueId,
      reservationId,
      'CANCELLED',
      cancelledBy,
      reason,
      {
        cancelledBy,
        cancellationReason: reason,
      },
      async (tx, cancelada) => {
        const suya = politicaConQueReservo(await getReservationSettings(venueId, tx, true), cancelada) // hz:2790c379:D2
        // hz:6ecaa6e1:D2: si el estudio movió la clase después de que ella reservó, cancelar no le cuesta (créditos y depósito).
        const politica = politicaDeCancelacionDeLaReserva(suya, cancelada, decididaEn)
        refundResult = await creditPackService.refundCreditsForReservation(
          {
            venueId,
            reservationId: cancelada.id,
            startsAt: cancelada.startsAt,
            // Codex r4 #1: el plazo se mide con el MISMO instante con que la liga admitió la cancelación, no con el reloj de la
            // escritura: si no, una cancelación aceptada antes del corte se escribía después y perdía lo prometido.
            ahora: decididaEn,
            policy: politicaDeSusClases(politica, cancelada, cancelledBy, decididaEn),
            reasonPrefix: cancelledBy === 'CUSTOMER' ? 'Customer cancellation' : 'Staff cancellation',
          },
          tx,
        )
        if (opciones.clasesVistas !== undefined && opciones.clasesVistas !== refundResult.creditsRefunded) throw loVistoCambio()
        // hz:ea4f509b:D2 (dirección A, 7-dic): lo del depósito ya pagado se decide AQUÍ, con la cancelación. Si se devuelve, la
        // devolución la hace un solo dueño (`devolucionDelDeposito.ts`): el intento de abajo y, si no llega, el reintento.
        // hz:0e9fdf20:D4: si hay algo que preguntar y nadie lo contestó, se cancela igual y su dinero queda sin decidir.
        const decision =
          cancelada.depositStatus === 'PAID' && !cancelada.refundStatus
            ? decisionAlCancelar(cancelada, politica, decididaEn, opciones.deposit)
            : null
        if (decision) {
          const { cita, resultado } = await decidirDeposito(tx, { venueId, reservationId: cancelada.id, decision })
          // La respuesta sale de esta copia: si la lectura final falla, ya dice lo decidido y no «Pago recibido» (Codex r8 A#7).
          Object.assign(cancelada, cita)
          if (opciones.deposit && resultado === 'APLICADA') decidida = decision
        }
        // hz:0e9fdf20:D1: el anticipo que pidió el personal y nadie abrió a pagar no tiene liga que venza: se cierra aquí.
        if (cancelada.depositStatus === 'PENDING' && cancelada.depositRequestedAt && !cancelada.checkoutSessionId) {
          const vencido = { depositStatus: 'EXPIRED' as const }
          await tx.reservation.update({ where: { id: cancelada.id }, data: vencido })
          Object.assign(cancelada, vencido)
        }
      },
      opciones.startsAtVisto,
      // hz:0e9fdf20:D1: empezada la cita, cancelar devolvería lo que quizá ya le descontaron en la caja.
      async (tx, cita) => {
        if (!cita) return
        const llave = { venueId, reservationId }
        if (cancelledBy === 'CUSTOMER') {
          if (await empezoConAnticipo(tx, llave, cita.startsAt, decididaEn))
            throw new ConflictError(CITA_EMPEZADA_CON_ANTICIPO, DEPOSIT_NEEDS_ANSWER)
          return
        }
        if (opciones.deposit || cita.startsAt > decididaEn || !(await depositoSinDecidir(tx, llave))) return
        const suya = await tx.reservation.findFirstOrThrow({
          where: { id: reservationId, venueId },
          select: {
            guestName: true,
            customer: { select: { firstName: true } },
            depositAmount: true,
            depositRequestedAt: true,
            depositPaidWith: true,
          },
        })
        // hz:0e9fdf20:D4: lo que pagó al reservar no detiene al personal: una app sin D4 nunca recibe un 409 que no conocía.
        // D24: tampoco lo que dejó en la caja: cancelar no devuelve nada solo, y queda por decidir.
        if (loPidioElPersonal(suya) && !suya.depositPaidWith) throw new ConflictError(textoPrimeroDi(suya), DEPOSIT_NEEDS_ANSWER)
      },
      !!opciones.deposit,
    )
  } catch (err) {
    if ((err as { code?: string })?.code === 'RESERVATION_CHANGED') throw err
    // hz:ea4f509b:D2 (Codex r5 #2 y #4, founder 7-dic «como D1»): repetir «Cancelar» tras perder la respuesta, o perder la carrera
    // contra otra cancelación, es «listo» con lo que quedó: sin cancelar, devolver ni avisar otra vez. Si la perdió contra un cambio
    // de clase, 409 con la de hoy para que la pantalla relea (antes: «ya fue modificada… Recarga»).
    const ahora = await prisma.reservation
      .findFirst({ where: { id: reservationId, venueId }, include: RESERVATION_INCLUDE })
      .catch(() => null)
    if (ahora?.changedToReservationId) throw await reservaCambiada(venueId, reservationId)
    if (ahora?.status === 'CANCELLED') {
      const { deposit, startsAtVisto } = opciones
      if (deposit) {
        // hz:0e9fdf20:D4: lo que contestó vale si nadie había decidido; de dos ventanas gana la primera.
        const { cita, resultado } = await prisma.$transaction(tx =>
          decidirDeposito(tx, { venueId, reservationId, decision: deposit, soloSinDecidir: true, startsAtVisto }),
        )
        Object.assign(ahora, cita)
        if (resultado === 'APLICADA') await hacerLoDecidido(ahora, deposit, cancelledBy, true, opciones.procedencia)
      }
      // Dirección A: repetir «Cancelar» a secas no llama a Stripe; contesta lo que hay. La devolución pedida la termina su dueño.
      return Object.assign(ahora, { creditsRefunded: 0, policyApplied: 'already-cancelled', yaEstabaCancelada: true as const })
    }
    throw err
  }

  // El depósito pasa por Stripe y no cabe en la transacción: la reserva YA se canceló, un fallo aquí no puede contestar que no. Se
  // intenta una vez (si no llega, lo termina el reintento) y la respuesta dice lo que quedó, leído al final.
  if (decidida) await hacerLoDecidido(updated, decidida, cancelledBy, false, opciones.procedencia)
  else if (updated.depositStatus === 'PAID') {
    try {
      // hz:0e9fdf20:D1: si Stripe no contesta en 10 s, la reserva dice «en proceso» y el intento sigue solo.
      await conPlazo(devolverDepositoPedido(updated.id, venueId), 10_000).catch(err =>
        logger.error(`❌ [RESERVATION DEPOSIT] Refund of ${updated.confirmationCode} requested, not confirmed yet`, err),
      )
      const deposito = await prisma.reservation.findFirst({ where: { id: updated.id, venueId }, select: LECTURA_DEL_DEPOSITO })
      if (deposito) Object.assign(updated, deposito)
    } catch (err) {
      logger.error(`❌ [RESERVATION DEPOSIT] Failed for reservation ${updated.confirmationCode}`, err)
    }
  }

  // hz:fa9494ad:D1: el anticipo que seguía por pagar ya no se puede pagar: su liga se vence (sin esperar a Stripe).
  vencerLigasAlCancelar([updated])

  // hz:cc60a312:D2: si canceló el NEGOCIO (panel, quitar de la clase, MCP), la clienta se entera por correo y WhatsApp, cada uno si hay
  // el dato. Si canceló ella (liga) ya lo sabe y la liga ya le manda su correo. Ya guardado y sin esperarlo: un aviso que falla no
  // deshace la cancelación.
  if (cancelledBy !== 'CUSTOMER') void avisarClaseCancelada({ venueId, reservationIds: [updated.id], tipo: 'RESERVACION' })

  return Object.assign(updated, refundResult, { yaEstabaCancelada: false as const })
}

/**
 * hz:99e19f75:D3: el negocio la inscribió hace 15 min o menos y él mismo la cancela: se corrige un error (la Ana equivocada) y su clase regresa
 * completa. En la puerta siempre faltan menos de 12 h, y con la política de fábrica la perdería. Sólo la clase del paquete; el depósito, no.
 */
const MINUTOS_PARA_CORREGIR = 15
type Inscrita = { classSessionId: string | null; channel: string; createdById: string | null; confirmedAt: Date | null }
function recienInscrita(reserva: Inscrita, quien: string, ahora: Date): boolean {
  if (quien === 'CUSTOMER' || quien === 'SYSTEM' || !reserva.classSessionId || reserva.channel !== 'DASHBOARD' || !reserva.createdById)
    return false
  // `confirmedAt` y no `createdAt`: cambiarla de clase crea otra reserva, y con ella no vuelven a empezar los 15 minutos.
  return !!reserva.confirmedAt && ahora.getTime() - reserva.confirmedAt.getTime() <= MINUTOS_PARA_CORREGIR * 60_000
}

/** La política de las clases de su paquete para ESTA cancelación. La usan quien cancela y quien lo dice antes. */
const politicaDeSusClases = (
  { creditRefundMode, creditFreeRefundHoursBefore, creditLateRefundPercent }: ReservationConfig['cancellation'],
  reserva: Inscrita,
  quien: string,
  ahora: Date,
) => ({
  creditRefundMode: recienInscrita(reserva, quien, ahora) ? ('ALWAYS' as const) : creditRefundMode,
  creditFreeRefundHoursBefore,
  creditLateRefundPercent,
})

/** hz:39ee10e9:D9 · Las clases de su paquete que le regresarían si `quien` cancela esta reserva en `ahora`: la cuenta de `cancelReservation`. */
export async function clasesAlCancelar(
  reserva: Inscrita & {
    id: string
    venueId: string
    startsAt: Date
    createdAt: Date
    politicaDesde: Date | null
    classTimeChangedAt: Date | null
  },
  quien: string,
  ahora: Date,
) {
  const suya = politicaConQueReservo(await getReservationSettings(reserva.venueId, undefined, true), reserva)
  const politica = politicaDeCancelacionDeLaReserva(suya, reserva, ahora)
  const { clasesQueRegresan } = await import('./creditPack.public.service')
  return clasesQueRegresan({
    venueId: reserva.venueId,
    reservationId: reserva.id,
    startsAt: reserva.startsAt,
    policy: politicaDeSusClases(politica, reserva, quien, ahora),
    ahora,
  })
}

/** Lo del depósito que la respuesta de «Cancelar» lee al final, después del intento de devolución. */
const LECTURA_DEL_DEPOSITO = {
  depositStatus: true,
  depositRefundedAt: true,
  refundStatus: true,
  refundFailedReason: true,
  refundProcessorRef: true,
} as const

// ---- Update ----

export interface UpdateReservationInput {
  /** Sólo para comprobar que sigue siendo el mismo: no se escribe (hz:01434b10:D5). */
  customerId?: string | null
  startsAt?: Date
  endsAt?: Date
  duration?: number
  guestName?: string
  guestPhone?: string
  guestEmail?: string | null
  partySize?: number
  tableId?: string | null
  productId?: string | null
  assignedStaffId?: string | null
  specialRequests?: string | null
  internalNotes?: string | null
  tags?: string[]
}

interface UpdateReservationOptions {
  fixedDuration?: 'staff-aware-appointments' | 'always'
  requireAppointment?: boolean
  enforceLegacyAppointmentPacing?: boolean
  horarioVisto?: HorarioVisto
  /** hz:15ec4b14:D14: la hora, la persona y los servicios que veía quien la asigna. */
  citaVista?: { expectedStartsAt?: Date; expectedStaffId?: string | null; expectedProductIds?: string[] }
  /** El horario que tenía al tomarla: el que de verdad cambió. Leído antes, otra persona pudo moverla en medio (hz:4088e050:D6). */
  alTomarla?: (antes: Pick<Reservation, 'startsAt' | 'endsAt'>) => void
  /** El formulario «Editar» de las apps (hz:01434b10:D5): un nombre sin cliente es pasarla a invitado, no corregirlo. */
  desdeLaApp?: boolean
}

/** hz:4088e050:D6: el horario que tenía enfrente quien reagenda. Sin él (apps ya instaladas) no se compara nada. */
type HorarioVisto = { expectedStartsAt?: Date; expectedEndsAt?: Date }

/**
 * hz:4088e050:D6, con la reserva tomada: si ya no tiene el horario que veía la persona, no se guarda ni se avisa al cliente, y se le dice cómo
 * está. También si ya está justo como se pide (se perdió la respuesta, o alguien más eligió lo mismo): contestar «listo» dejaba sin saber si
 * al cliente ya se le había avisado.
 */
async function revisarHorarioVisto(
  tx: Prisma.TransactionClient,
  hoy: Pick<Reservation, 'id' | 'venueId' | 'startsAt' | 'endsAt' | 'updatedAt'>,
  visto: HorarioVisto | undefined,
  pedido: Pick<UpdateReservationInput, 'startsAt' | 'endsAt'>,
): Promise<void> {
  const es = (guardada: Date, otra?: Date) => !otra || guardada.getTime() === otra.getTime()
  if (!visto?.expectedStartsAt && !visto?.expectedEndsAt) return
  const yaEstaba = es(hoy.startsAt, pedido.startsAt) && es(hoy.endsAt, pedido.endsAt)
  if (!yaEstaba && es(hoy.startsAt, visto.expectedStartsAt) && es(hoy.endsAt, visto.expectedEndsAt)) return
  const venue = await tx.venue.findUnique({ where: { id: hoy.venueId }, select: { timezone: true } })
  const en = (hora: Date, formato: string) =>
    formatInTimeZone(hora, venue?.timezone || 'America/Mexico_City', formato, { locale: esLocale })
  const horario = `${en(hoy.startsAt, "EEE d 'de' MMM, HH:mm")} a ${en(hoy.endsAt, 'HH:mm')}`
  throw new ConflictError(
    yaEstaba
      ? `Ya estaba en ese horario: ${horario}. Esta vez no se le avisó al cliente.`
      : `Ya la habían movido: ahora es ${horario}. Revisa el horario y vuelve a intentarlo.`,
    'APPOINTMENT_TIME_CHANGED',
    { reservationId: hoy.id, startsAt: hoy.startsAt, endsAt: hoy.endsAt, updatedAt: hoy.updatedAt },
  )
}

type ReservationHoldIdentity = {
  startsAt: number
  endsAt: number
  duration: number
  productId: string | null
  productIds: string[]
  assignedStaffId: string | null
}

function updateHasHoldIdentityCandidate(data: UpdateReservationInput): boolean {
  return (
    data.startsAt !== undefined ||
    data.endsAt !== undefined ||
    data.duration !== undefined ||
    data.productId !== undefined ||
    data.assignedStaffId !== undefined
  )
}

function reservationHoldIdentity(input: {
  startsAt: Date
  endsAt: Date
  duration: number
  productId: string | null
  productIds: string[]
  assignedStaffId: string | null
}): ReservationHoldIdentity {
  return {
    startsAt: input.startsAt.getTime(),
    endsAt: input.endsAt.getTime(),
    duration: input.duration,
    productId: input.productId,
    productIds: [...input.productIds],
    assignedStaffId: input.assignedStaffId,
  }
}

function sameOrderedProductIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameReservationHoldIdentity(left: ReservationHoldIdentity, right: ReservationHoldIdentity): boolean {
  return (
    left.startsAt === right.startsAt &&
    left.endsAt === right.endsAt &&
    left.duration === right.duration &&
    left.productId === right.productId &&
    sameOrderedProductIds(left.productIds, right.productIds) &&
    left.assignedStaffId === right.assignedStaffId
  )
}

function synchronizeUpdatedProductIdentity(
  reservation: { productId: string | null; productIds: string[] },
  requestedProductId: string | null | undefined,
): { productId: string | null; productIds: string[]; changed: boolean } {
  if (requestedProductId === undefined || requestedProductId === reservation.productId) {
    return { productId: reservation.productId, productIds: [...reservation.productIds], changed: false }
  }
  if (reservation.productIds.length > 1) {
    throw new BadRequestError(
      'No se puede cambiar el servicio principal de una reservación con varios servicios. Cancela y crea una nueva.',
    )
  }
  if (requestedProductId === null) {
    return { productId: null, productIds: [], changed: true }
  }
  return {
    productId: requestedProductId,
    productIds: reservation.productIds.length === 1 ? [requestedProductId] : [],
    changed: true,
  }
}

const igualContacto = (nuevo: string | null | undefined, previo: string | null | undefined) =>
  (nuevo?.trim() || null) === (previo?.trim() || null)

/** ¿Este cambio mueve el teléfono de la reserva? El mismo en otro formato no cuenta. */
const cambiaElTelefono = (data: { guestPhone?: string | null }, actual: { guestPhone?: string | null } | null | undefined): boolean =>
  data.guestPhone !== undefined &&
  !igualContacto(data.guestPhone, actual?.guestPhone) &&
  !(data.guestPhone && actual?.guestPhone && phonesMatch(data.guestPhone, actual.guestPhone))

/** ¿Este cambio mueve el teléfono (en cualquier formato) o el correo de la reserva? Lo usan el candado del titular y la marca del kiosco. */
const cambiaElContacto = (
  data: { guestPhone?: string | null; guestEmail?: string | null },
  actual: { guestPhone?: string | null; guestEmail?: string | null } | null | undefined,
): boolean => (data.guestEmail !== undefined && !igualContacto(data.guestEmail, actual?.guestEmail)) || cambiaElTelefono(data, actual)

/**
 * hz:01434b10:D5: ¿la edición quiere pasar la reserva a otra persona? No se puede, como en Square: de su cliente son el paquete, el
 * anticipo, la cuenta y la liga que ya le llegó. Antes se tiraba el id y la app decía «actualizada». La ficha juntada con la suya es la
 * misma persona. «Continuar como invitado» en las apps ya instaladas también lo intenta (`desdeLaApp`): al conservar al cliente mandan su
 * id y ningún nombre; al pasarla a invitado, el nombre y ningún id. La reserva seguía a nombre del cliente y su recordatorio podía irse
 * al otro. Fuera de la app (MCP), un nombre es corregir los datos de esa cita y se puede.
 */
async function cambiaDePersona(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: { customerId: string | null },
  data: Pick<UpdateReservationInput, 'customerId' | 'guestName'>,
  desdeLaApp = false,
): Promise<boolean> {
  if (!data.customerId) return desdeLaApp && !!reservation.customerId && data.guestName != null
  if (data.customerId === reservation.customerId) return false
  const ficha = await tx.customer.findFirst({ where: { id: data.customerId, venueId }, select: { juntadaConId: true } })
  return !ficha?.juntadaConId || ficha.juntadaConId !== reservation.customerId
}

/** hz:db4e970e:D1: la clienta de una cita ya llegó y lo ÚNICO que cambia es quién la atendió. Una clase la atiende quien da la clase. */
function personaQueLaAtendio(cita: { status: string; classSessionId: string | null }, data: UpdateReservationInput): string | null {
  const soloLaPersona = Object.entries(data).every(([campo, valor]) => campo === 'assignedStaffId' || valor === undefined)
  return CITA_YA_ATENDIDA.includes(cita.status) && !cita.classSessionId && soloLaPersona ? data.assignedStaffId || null : null
}

/**
 * ---- Google Calendar push outbox (Phase 2) ----
 * Re-resolve targets against the NEW state. If `assignedStaffId` changed, the new staff's calendar receives the UPDATE (which the worker
 * promotes to CREATE if no mapping exists for that connection). Skip pushing for reservations attached to a ClassSession — the class
 * itself is the pushed event; per-attendee row edits don't change the class event.
 * TODO Phase 3: when assignedStaffId moves A → B, the event remains in staff A's calendar (stale mapping). Add a cleanup-orphan-mapping
 * pass that emits CANCEL against the previous target.
 */
async function encolarCitaEnGoogle(
  tx: Prisma.TransactionClient,
  venueId: string,
  cita: { id: string; classSessionId: string | null; assignedStaffId: string | null },
): Promise<string[]> {
  if (cita.classSessionId) return []
  const targets = await resolveReservationPushTargets(tx, { venueId, assignedStaffId: cita.assignedStaffId ?? null })
  if (targets.length === 0) return []
  return enqueuePush(tx, {
    source: { kind: 'reservation', reservationId: cita.id },
    venueId,
    operation: 'UPDATE',
    targetConnectionIds: targets.map(t => t.id),
  })
}

/** hz:nube0000:na59c6c6: el cobro que revive una cuenta toma la reserva al guardar; si la edición ya la tiene, se cruzan y Postgres suelta a uno. */
const SI_SE_TRABA_SE_REPITE = { reintentarInterbloqueo: true, etiqueta: 'updateReservation' } as const

export async function updateReservation(
  venueId: string,
  reservationId: string,
  data: UpdateReservationInput,
  context: ReservationWriteContext,
  updatedById: string,
  options: UpdateReservationOptions = {},
) {
  const updated = await withSerializableRetry(async tx => {
    const settings = await getReservationSettings(venueId, tx)
    const hasHoldIdentityCandidate = updateHasHoldIdentityCandidate(data)
    if (hasHoldIdentityCandidate) {
      await lockAppointmentVenue(tx, venueId)
    }
    const reservation = await lockReservationForReschedule(tx, { venueId, reservationId })

    // Only allow updates on PENDING or CONFIRMED reservations
    const laAtendio = personaQueLaAtendio(reservation, data)
    if (!['PENDING', 'CONFIRMED'].includes(reservation.status) && !laAtendio) {
      throw new BadRequestError(`No se puede cambiar: ${laCitaEsta(reservation.status)}.`)
    }
    await revisarHorarioVisto(tx, reservation, options.horarioVisto, data)
    // Quien asigna puede llevar un rato con la lista abierta: si otra persona ya la movió o le puso a alguien, no se pisa. Con la misma persona
    // sí pasa: es repetir el guardado cuya respuesta se perdió.
    const { expectedStartsAt, expectedStaffId, expectedProductIds } = options.citaVista ?? {}
    const susServicios = reservation.productIds.length > 0 ? reservation.productIds : [reservation.productId]
    if (
      (expectedProductIds && expectedProductIds.join() !== susServicios.join()) ||
      (expectedStartsAt && expectedStartsAt.getTime() !== reservation.startsAt.getTime()) ||
      (expectedStaffId !== undefined && ![expectedStaffId, data.assignedStaffId].includes(reservation.assignedStaffId))
    ) {
      throw new ConflictError('Alguien más la acaba de cambiar. Revisa cómo quedó y vuelve a intentarlo.', 'APPOINTMENT_CHANGED')
    }
    options.alTomarla?.(reservation)

    // Ya la atendieron: no se revisa si esa persona hace el servicio.
    if (laAtendio) {
      await validateLegacyStaffMembership(tx, venueId, laAtendio)
      const repetido = reservation.assignedStaffId === laAtendio
      // La base no deja a nadie con dos citas que se cruzan si las dos siguen abiertas (`reservation_staff_no_overlap`); completada ya no cuenta.
      const encimada =
        reservation.status === 'CHECKED_IN' &&
        !repetido &&
        (await tx.reservation.findFirst({
          where: {
            venueId,
            assignedStaffId: laAtendio,
            id: { not: reservationId },
            status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
            startsAt: { lt: reservation.endsAt },
            endsAt: { gt: reservation.startsAt },
          },
          select: { confirmationCode: true },
        }))
      if (encimada) {
        throw new ConflictError(
          `Esa persona ya tiene otra a esa hora: ${encimada.confirmationCode}. Toca «Completar» en ésta y vuelve a cambiarla.`,
          'RESERVATION_STAFF_BUSY_COMPLETE_FIRST',
        )
      }
      const cuenta = await pasarCuentaAQuienAtendio(tx, { venueId, reservationId, staffId: laAtendio, repetido })
      const updated = await tx.reservation.update({
        where: { id: reservationId },
        data: { assignedStaffId: laAtendio },
        include: RESERVATION_INCLUDE,
      })
      const atendio = {
        cuenta,
        bitacora: { staff: { from: reservation.assignedStaffId, to: laAtendio }, orderId: cuenta?.order.id ?? null },
      }
      return { updated, pushRowIds: await encolarCitaEnGoogle(tx, venueId, updated), overCapacity: false, atendio }
    }

    // hz:62375354:D3: su cuenta ya nació (una venta del POS ligada) y la llegada la reutiliza tal cual: con otras
    // personas o servicio se cobraba lo de antes sin avisar. No se recalcula sola (puede traer más cosas, descuentos o pagos). Cuenta como
    // la base (`Order_reservationId_alive_or_merged_key`): viva, o unida a otra aunque esa ya se haya cancelado, porque ya no nace otra.
    // Va primero: los frenos de abajo mandan a cancelar la reserva y dejarían su cuenta suelta (Codex r1 y r2).
    const otraPersona = await cambiaDePersona(tx, venueId, reservation, data, options.desdeLaApp)
    if (
      otraPersona ||
      (data.partySize !== undefined && data.partySize !== reservation.partySize) ||
      (data.productId !== undefined && data.productId !== reservation.productId)
    ) {
      const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId, venueId })
      const cuenta = unida
        ? unida.destino
        : await tx.order.findFirst({
            where: { reservationId, venueId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } },
            select: { orderNumber: true },
          })
      if (unida || cuenta) {
        const suCuenta = `Esta reserva ya tiene su cuenta${cuenta ? ` ${cuenta.orderNumber}` : ''}`
        throw new BadRequestError(
          otraPersona
            ? `${suCuenta}, a nombre de su cliente: no puede cambiar de cliente. Revisa esa cuenta antes de cancelarla.`
            : `${suCuenta}, que no cambiaría sola: ya no se le pueden cambiar las personas ni el servicio. Para sumar a alguien, agenda otra reserva.`,
          'RESERVATION_HAS_ORDER_EDIT_LOCKED',
        )
      }
      if (otraPersona) {
        throw new BadRequestError(
          'Esta reserva no puede cambiar de cliente. Cancélala y agenda otra a nombre de la persona correcta.',
          'RESERVATION_CUSTOMER_LOCKED',
        )
      }
      // hz:nube0000:na59c6c6 (Codex código r1 #1): sólo le quedan canceladas, y el efectivo cobrado sin red puede revivir una ahora mismo. Se
      // toman: el cobro espera y compara con las personas nuevas, o esta edición se repite y ya la ve viva.
      await lockOrdersOfReservation(tx, { venueId, reservationId })
    }

    // hz:ea4f509b:D2: una reserva de CLASE no cambia de hora sola: se mueve a otra clase (rescheduleClassReservation). Aquí la hora
    // cambiaba y la reserva seguía en la clase vieja (en su lista y con sus lugares). Vale para el panel, el POS y el MCP.
    const cambiaLaHora =
      (data.startsAt !== undefined && data.startsAt.getTime() !== reservation.startsAt.getTime()) ||
      (data.endsAt !== undefined && data.endsAt.getTime() !== reservation.endsAt.getTime()) ||
      (data.duration !== undefined && data.duration !== reservation.duration)
    if (reservation.classSessionId && cambiaLaHora) {
      throw new BadRequestError(
        'Esta reserva es de una clase: para cambiarle el horario, muévela a otra clase.',
        'CLASS_RESERVATION_RESCHEDULE_BY_SESSION',
      )
    }
    // Ni de servicio (Codex r1 #2): la clase seguiría siendo la de otro servicio y su cambio de clase buscaría en el equivocado.
    if (reservation.classSessionId && data.productId !== undefined && data.productId !== reservation.productId) {
      throw new BadRequestError(
        'Esta reserva es de una clase: su servicio es el de la clase. Para otra clase, cancélala y reserva de nuevo.',
        'CLASS_RESERVATION_PRODUCT_FIXED',
      )
    }

    // Ni de persona: a sus inscritas las atiende quien da la clase. Con otra, mover la clase la encimaba en su agenda (hz:99f43982:D3).
    if (reservation.classSessionId && data.assignedStaffId && data.assignedStaffId !== reservation.assignedStaffId) {
      throw new BadRequestError(
        'Esa reserva es de una clase: la atiende quien da la clase. Cambia a la persona en la clase.',
        'CLASS_RESERVATION_STAFF_BY_SESSION',
      )
    }

    const newStartsAt = data.startsAt ?? reservation.startsAt
    const newTableId = data.tableId !== undefined ? data.tableId : reservation.tableId
    const newStaffId = data.assignedStaffId !== undefined ? data.assignedStaffId : reservation.assignedStaffId
    const productIdentity = synchronizeUpdatedProductIdentity(reservation, data.productId)
    const newProductId = productIdentity.productId
    const newProductIds = productIdentity.productIds
    const newPartySize = data.partySize ?? reservation.partySize
    const cambiaLoAceptado = productIdentity.changed || newPartySize !== reservation.partySize
    // Codex r1 #2: con lugares elegidos en su clase y el mapa prendido, otras personas dejarían lugares ≠ personas (la edición no
    // elige lugares). Con el mapa apagado los lugares viejos no cuentan y la edición sigue (Codex r2 #6).
    if (reservation.classSessionId && newPartySize !== reservation.partySize) {
      const conLugares = await tx.reservation.findUnique({
        where: { id: reservationId },
        select: { spotIds: true, product: { select: { layoutConfig: true } } },
      })
      const mapa = conLugares?.product?.layoutConfig as { spots?: { enabled: boolean }[] } | null
      if ((conLugares?.spotIds ?? []).length > 0 && (mapa?.spots ?? []).some(x => x.enabled)) {
        throw new BadRequestError(
          'Esta reserva tiene lugares elegidos en su clase: para cambiar las personas, cancélala y reserva de nuevo con sus lugares.',
          'CLASS_RESERVATION_SPOTS_FIXED',
        )
      }
    }

    // D679 (C5, C6): una reserva pagada con un Ilimitado es de su titular, de 1 persona y dentro de la vigencia de cada pase.
    const pases = await pasesDeLaReserva(tx, venueId, reservationId)
    // Una sola lectura del contacto actual: la comparan el candado del titular (abajo) y la marca del kiosco (en la escritura).
    const actual =
      data.guestName !== undefined || data.guestPhone !== undefined || data.guestEmail !== undefined
        ? await tx.reservation.findUnique({
            where: { id: reservationId },
            select: { guestName: true, guestPhone: true, guestEmail: true },
          })
        : null
    const contactoCambia = cambiaElContacto(data, actual)
    if (pases.length > 0) {
      if (data.guestName !== undefined || data.guestPhone !== undefined || data.guestEmail !== undefined) {
        // Reenviar lo mismo (un formulario que manda todo) no es cambiarlo; el teléfono, en cualquier formato.
        const cambia = (data.guestName !== undefined && !igualContacto(data.guestName, actual?.guestName)) || contactoCambia
        if (cambia) throw errorIlimitado('CREDIT_UNLIMITED_TITULAR')
      }
      const audiencia = audienciaDelIlimitado(context.writeOrigin)
      if (newPartySize > 1) throw errorIlimitado('CREDIT_UNLIMITED_ONE_SEAT', audiencia)
      if (newStartsAt.getTime() !== reservation.startsAt.getTime()) {
        const timezone = await zonaDelNegocio(tx, venueId)
        for (const pase of pases) {
          await revisarPase(tx, {
            venueId,
            customerId: pase.customerId,
            expiresAt: pase.expiresAt,
            timezone,
            startsAt: newStartsAt,
            classSessionId: null,
            personas: newPartySize,
            excludeReservationId: reservationId,
            audiencia,
            purchaseId: pase.purchaseId,
          })
        }
      }
    }

    // hz:cf6cbc51:D2: los créditos de un paquete se cobran por persona al reservar. Cambiar las personas aquí no ajusta el
    // canje (de 2 a 3 quedaba una persona gratis; de 2 a 1 no se devolvía nada): como con el Ilimitado, se frena con su porqué.
    // La suma de canjes y devoluciones de ESTA reserva dice si todavía tiene créditos puestos. Toda reserva con créditos los
    // canjeó en la MISMA transacción de su alta (cita y clase, hz:cf6cbc51:D2): cuando esta edición la ve, ya trae su canje.
    if (newPartySize !== reservation.partySize) {
      const canje = await tx.creditTransaction.aggregate({
        where: { venueId, reservationId, type: { in: ['REDEEM', 'REFUND'] } },
        _sum: { quantity: true },
      })
      // El aviso dice lo canjeado (la suma), no las personas de hoy, y advierte que cancelar devuelve según la política (Codex r1 #4).
      const creditos = -(canje?._sum.quantity ?? 0)
      if (creditos > 0) {
        throw new BadRequestError(
          `Esta reserva se pagó con ${creditos} ${creditos === 1 ? 'crédito' : 'créditos'} de un paquete: no se le puede cambiar el número de personas. Para sumar a alguien, agenda otra reserva. Para quitar a alguien, cancélala (los créditos regresan según la política de cancelación del negocio) y vuelve a agendarla.`,
          'CREDIT_PACK_PARTY_SIZE_LOCKED',
        )
      }
    }

    // hz:cf6cbc51:D1 r5 #2: con el anticipo en línea pendiente, la liga de Stripe cobra lo de la cita original (2 personas a $400
    // = $800). Cambiarle personas o servicios la dejaba viva para otra cita: se frena hasta que la clienta pague o venza su liga.
    // La fila ya está bajo candado (arriba): el anticipo no cambia entre esta lectura y la escritura.
    // r6 #4: sólo una reserva EN LÍNEA: con liga, o hecha en la página mientras su liga se instala (r7 #3: una mesa no guarda lo
    // aceptado; una clase pagada en línea, sí, desde hz:0e9fdf20:D4). Una hecha en el panel con depósito fijo queda «pendiente»
    // sin liga que la clienta pueda pagar, y se edita como antes. El anticipo que pidió el personal (hz:0e9fdf20:D1) se revisa
    // abajo, ya con el total nuevo.
    if (cambiaLoAceptado) {
      const anticipo = await tx.reservation.findUnique({
        where: { id: reservationId },
        select: { depositStatus: true, depositRequestedAt: true, checkoutSessionId: true, cobroAceptado: true, channel: true },
      })
      const enLinea = anticipo?.checkoutSessionId != null || anticipo?.cobroAceptado != null || anticipo?.channel === 'WEB'
      if (anticipo?.depositStatus === 'PENDING' && !anticipo.depositRequestedAt && enLinea) {
        throw new BadRequestError(
          'Esta cita tiene un anticipo en línea pendiente de pago: no se le pueden cambiar los servicios ni el número de personas hasta que el cliente pague o venza su liga. Si hace falta cambiarla ya, cancélala y vuelve a agendarla.',
          'DEPOSIT_PENDING_EDIT_LOCKED',
        )
      }
    }

    const { product } = await validateResourceOwnership(tx, venueId, {
      tableId: newTableId,
      productId: newProductId,
    })
    let oldProductType: string | undefined
    if (reservation.productId === newProductId) {
      oldProductType = product?.type
    } else if (reservation.productId) {
      const oldProduct = await tx.product.findFirst({
        where: { id: reservation.productId, venueId },
        select: { type: true },
      })
      oldProductType = oldProduct?.type
    }
    const oldIsAppointment = reservation.classSessionId === null && oldProductType === 'APPOINTMENTS_SERVICE'
    const newIsAppointment = reservation.classSessionId === null && product?.type === 'APPOINTMENTS_SERVICE'
    const isAppointmentReservation = oldIsAppointment || newIsAppointment
    const staffAware = isStaffAware(settings)

    if (options.requireAppointment && !newIsAppointment) {
      throw new BadRequestError('Esta función es solo para citas. Las clases se reagendan por sesión.')
    }

    const useLockedDuration =
      options.fixedDuration === 'always' || (options.fixedDuration === 'staff-aware-appointments' && isAppointmentReservation && staffAware)
    let newEndsAt = data.endsAt ?? reservation.endsAt
    let finalDuration: number
    if (useLockedDuration) {
      finalDuration = reservation.duration
      newEndsAt = new Date(newStartsAt.getTime() + finalDuration * 60_000)
      // Pidió otro fin sin decir cuánto dura: como dura lo mismo, puede quedar justo donde estaba.
      await revisarHorarioVisto(tx, reservation, options.horarioVisto, { startsAt: newStartsAt, endsAt: newEndsAt })
    } else {
      const calculatedDuration = Math.round((newEndsAt.getTime() - newStartsAt.getTime()) / 60_000)
      finalDuration =
        data.duration !== undefined
          ? data.duration
          : data.startsAt !== undefined || data.endsAt !== undefined
            ? calculatedDuration
            : reservation.duration
    }

    if (!Number.isFinite(newStartsAt.getTime()) || !Number.isFinite(newEndsAt.getTime()) || newEndsAt <= newStartsAt) {
      throw new BadRequestError('La fecha de fin debe ser posterior a la fecha de inicio')
    }
    const effectiveIntervalMs = newEndsAt.getTime() - newStartsAt.getTime()
    if (!Number.isInteger(finalDuration) || finalDuration < 1 || finalDuration > 1_440) {
      throw new BadRequestError('La duración debe estar entre 1 y 1440 minutos')
    }
    if (effectiveIntervalMs > 1_440 * 60_000) {
      throw new BadRequestError('El rango de fechas no puede exceder 1440 minutos')
    }
    if (Math.abs(effectiveIntervalMs - finalDuration * 60_000) > 60_000) {
      throw new BadRequestError('La duración no coincide con el rango de fechas')
    }

    const identityChanged = !sameReservationHoldIdentity(
      reservationHoldIdentity(reservation),
      reservationHoldIdentity({
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        duration: finalDuration,
        productId: newProductId,
        productIds: newProductIds,
        assignedStaffId: newStaffId,
      }),
    )

    if (identityChanged) {
      await lockTaggedRescheduleSiblings(tx, { venueId, reservationId: reservation.id })
    }

    if (productIdentity.changed && isAppointmentReservation && staffAware) {
      throw new BadRequestError('No se pueden cambiar los servicios de una cita con profesionistas activos. Cancela y crea una nueva.')
    }

    const maxAllowed = isAppointmentReservation && staffAware ? 1_440 : Math.max(480, reservation.duration)
    if (finalDuration > maxAllowed) {
      throw new BadRequestError(`La duración no puede exceder ${maxAllowed} minutos`)
    }

    const windowChanged =
      reservation.startsAt.getTime() !== newStartsAt.getTime() ||
      reservation.endsAt.getTime() !== newEndsAt.getTime() ||
      reservation.duration !== finalDuration
    // Ambos lados de la comparación usan su bloque real [startsAt, blockedEndsAt).
    // Si esta reserva empieza antes que otra, su buffer también debe impedir el
    // solapamiento; comparar sólo `newEndsAt` hacía depender el resultado del
    // orden en que se creaban las dos citas.
    // Con otro servicio o a otra hora es un lugar nuevo: lleva la preparación de hoy, como la página que ofrece los horarios. Si no, conserva la
    // suya, también al alargarla, acortarla o corregir su duración (hz:99f43982:D3).
    const llevaLaDeHoy = productIdentity.changed || reservation.startsAt.getTime() !== newStartsAt.getTime()
    const suPreparacion = ((reservation.blockedEndsAt ?? reservation.endsAt).getTime() - reservation.endsAt.getTime()) / 60_000
    const newBlockedEndsAt =
      windowChanged || productIdentity.changed
        ? applyBufferToEndsAt(
            newEndsAt,
            llevaLaDeHoy
              ? await resolveBufferAfterMin(tx, {
                  venueId,
                  productIds: reservationBookedProductIds({ productId: newProductId, productIds: newProductIds }),
                })
              : suPreparacion,
          )
        : undefined
    const effectiveBlockedEndsAt = newBlockedEndsAt ?? reservation.blockedEndsAt ?? newEndsAt
    const staffChanged = reservation.assignedStaffId !== newStaffId
    const pideOtroRato = newStartsAt < reservation.startsAt || effectiveBlockedEndsAt > (reservation.blockedEndsAt ?? reservation.endsAt)
    // Con otra hora, servicio o persona, o si se alarga, tiene que caber completa. Una nota, o acortarla, se guarda aunque su preparación ya esté
    // ocupada: es la misma cita (hz:99f43982:D3).
    const pideLugar = llevaLaDeHoy || staffChanged || pideOtroRato
    const ocupaHasta = pideLugar ? effectiveBlockedEndsAt : newEndsAt
    const checkedAt = new Date()
    let overCapacity = false

    if (isAppointmentReservation && staffAware && (windowChanged || pideLugar)) {
      if (!newStaffId) {
        throw new ConflictError('La cita necesita un profesionista disponible para ese horario')
      }
      await assertStaffEligibleForPersistedProducts(tx, {
        venueId,
        staffId: newStaffId,
        productIds: reservationBookedProductIds({ productId: newProductId, productIds: newProductIds }),
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        blockedEndsAt: ocupaHasta,
        checkedAt,
        settings,
        excludeReservationId: reservation.id,
      })
    } else if (newStaffId && (windowChanged || pideLugar)) {
      const membership = await validateLegacyStaffMembership(tx, venueId, newStaffId)
      await assertOrganizationStaffAvailability(tx, {
        organizationId: membership.organizationId,
        staffId: newStaffId,
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        blockedEndsAt: ocupaHasta,
        checkedAt,
        excludeReservationId: reservation.id,
      })
    }

    // hz:7adb287b:D1: la clienta que cambia su cita sin apartado (con él, se revisó al apartar).
    if (context.writeOrigin === 'PUBLIC' && isAppointmentReservation && windowChanged) {
      await exigirHorarioDelNegocio(tx, { venueId, startsAt: newStartsAt, endsAt: newEndsAt, settings })
    }

    const pacingLimit = staffAware
      ? settings.scheduling.pacingMaxPerSlot
      : options.enforceLegacyAppointmentPacing
        ? effectiveAppointmentPacing(settings.scheduling.pacingMaxPerSlot)
        : null
    if (isAppointmentReservation && windowChanged && pacingLimit !== null) {
      const limit = pacingLimit
      const occupancyResult = await countAppointmentOccupancy(tx, {
        venueId,
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        ...(context.writeOrigin === 'PUBLIC' && { blockedEndsAt: effectiveBlockedEndsAt }),
        checkedAt,
        excludeReservationId: reservation.id,
      })
      const occupancy = occupancyResult.reservations + occupancyResult.holds
      if (occupancy >= limit) {
        if (!staffAware || context.writeOrigin !== 'DASHBOARD') {
          throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
        }
        if (!context.allowOverCapacity) {
          throw new ConflictError('El horario está lleno. Confirma si deseas sobre-agendar.', 'OVER_CAPACITY_CONFIRMATION_REQUIRED', {
            preview: { startsAt: newStartsAt, endsAt: newEndsAt, occupancy, limit },
          })
        }
        overCapacity = true
      }
    }

    // Layer 0: External calendar busy-block check against the NEW (target)
    // values. We always check, even when time/staff are unchanged — an
    // `ExternalBusyBlock` may have been inserted AFTER this reservation was
    // originally created, and the update is still a chance to surface it.
    const externalBlock = await checkExternalBusyBlock(tx, {
      venueId,
      staffId: newStaffId,
      startsAt: newStartsAt,
      endsAt: ocupaHasta,
    })
    if (externalBlock) {
      throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
    }

    if (newTableId) {
      const tableConflicts = await tx.$queryRaw<{ id: string; confirmationCode: string }[]>`
        SELECT id, "confirmationCode"
        FROM "Reservation"
        WHERE "venueId" = ${venueId}
          AND "tableId" = ${newTableId}
          AND id <> ${reservationId}
          AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
          AND ${reservationOverlapSql(newStartsAt, effectiveBlockedEndsAt)}
        FOR UPDATE NOWAIT
      `
      if (tableConflicts.length > 0) {
        throw new ConflictError(`Mesa tiene conflicto con reservación ${tableConflicts[0].confirmationCode}`)
      }
    }

    if (newStaffId) {
      const staffConflicts = await tx.$queryRaw<{ id: string; confirmationCode: string }[]>`
        SELECT id, "confirmationCode"
        FROM "Reservation"
        WHERE "venueId" = ${venueId}
          AND "assignedStaffId" = ${newStaffId}
          AND id <> ${reservationId}
          AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
          AND ${reservationOverlapSql(newStartsAt, effectiveBlockedEndsAt)}
        FOR UPDATE NOWAIT
      `
      if (staffConflicts.length > 0) {
        throw new ConflictError(`Esa persona ya tiene otra cita a esa hora: ${staffConflicts[0].confirmationCode}`)
      }
      // hz:ea4f509b:D7: mover una cita (con su preparación) sobre el apartado de una cita por pagar se rechaza como contra una cita.
      if (
        await choqueConApartadoDePago(tx, {
          venueId,
          staffId: newStaffId,
          startsAt: newStartsAt,
          blockedEndsAt: effectiveBlockedEndsAt,
          ahora: checkedAt,
        })
      ) {
        throw new ConflictError('Este horario está apartado para este miembro del equipo: un cliente lo está pagando en línea.')
      }
    }

    if (pideOtroRato || productIdentity.changed || newPartySize > reservation.partySize) {
      await exigirCupoDeEventos(tx, {
        venueId,
        productos: newProductIds.length > 1 ? await productosConCupo(tx, venueId, newProductIds) : product ? [product] : [],
        startsAt: newStartsAt,
        blockedEndsAt: effectiveBlockedEndsAt,
        personas: newPartySize,
        settings,
        excludeReservationId: reservationId,
      })
    }

    if (identityChanged) {
      await tx.slotHold.deleteMany({
        where: { venueId, heldForReservationId: reservation.id },
      })
    }

    // El bloque de agenda se recalcula SIEMPRE que la ventana o los servicios
    // cambien: si `endsAt` se mueve y `blockedEndsAt` se queda con el valor
    // viejo, la cita bloquea el horario anterior y libera el nuevo — un hueco
    // silencioso que TypeScript no puede detectar en un update parcial.
    const updated = await tx.reservation.update({
      where: { id: reservationId },
      data: {
        ...(data.startsAt !== undefined && { startsAt: newStartsAt }),
        ...((data.endsAt !== undefined || useLockedDuration) && { endsAt: newEndsAt }),
        ...(newBlockedEndsAt !== undefined && { blockedEndsAt: newBlockedEndsAt }),
        duration: finalDuration,
        ...(data.guestName !== undefined && { guestName: data.guestName }),
        ...(data.guestPhone !== undefined && { guestPhone: data.guestPhone }),
        ...(data.guestEmail !== undefined && { guestEmail: data.guestEmail }),
        // El kiosco de llegadas deja de confiar en el contacto de la reserva si el personal lo cambió: misma escritura.
        ...(contactoCambia && { contactEditedByStaffAt: new Date() }),
        // hz:0e9fdf20:D1 (R13): la liga del anticipo salió al número de antes: «Enviada» ya no es verdad.
        ...(cambiaElTelefono(data, actual) && { depositLinkSentAt: null }),
        ...(data.partySize !== undefined && { partySize: data.partySize }),
        ...(data.tableId !== undefined && { tableId: data.tableId }),
        ...(data.productId !== undefined && { productId: newProductId, productIds: newProductIds }),
        // hz:cf6cbc51:D1: con otros servicios o personas, lo que la clienta aceptó ya no es esta cita: se deja de enseñar.
        ...(cambiaLoAceptado && { cobroAceptado: Prisma.DbNull }),
        // hz:0e9fdf20:D8: el servicio nuevo se cobra al precio de ahora, que es el que se vio al cambiarlo, no al de cuando reservó otro.
        ...(productIdentity.changed && { servicesChangedAt: new Date() }),
        ...(data.assignedStaffId !== undefined && { assignedStaffId: data.assignedStaffId }),
        ...(data.specialRequests !== undefined && { specialRequests: data.specialRequests }),
        ...(data.internalNotes !== undefined && { internalNotes: data.internalNotes }),
        ...(data.tags !== undefined && { tags: data.tags }),
      },
      include: RESERVATION_INCLUDE,
    })
    // hz:0e9fdf20:D1: el anticipo se descuenta de la cuenta de la llegada: con la cita ya cambiada tiene que seguir cabiendo, o no se guarda.
    const { depositStatus, depositAmount } = updated
    const porDescontar = updated.depositRequestedAt && !updated.refundStatus && (depositStatus === 'PENDING' || depositStatus === 'PAID')
    if (cambiaLoAceptado && porDescontar && depositAmount) {
      const total = (await topeDelAnticipo(tx, { venueId, reservationId })) ?? new Prisma.Decimal(0)
      if (depositAmount.gt(total)) {
        const salida = depositStatus === 'PAID' ? 'Devuelve el anticipo y después cambia la cita.' : 'Quita el anticipo y vuelve a pedirlo.'
        throw new ConflictError(
          `El anticipo es de ${enPesos(depositAmount)} y la cita quedaría en ${enPesos(total)}. ${salida}`,
          'DEPOSIT_ABOVE_NEW_TOTAL',
        )
      }
    }
    // hz:79185340:D6: la cita que cambia de hora mueve la vigencia de los paquetes que cuentan desde la primera clase.
    if (newStartsAt.getTime() !== reservation.startsAt.getTime()) {
      await recalcularVigenciaDeReservas(tx, { id: reservationId, venueId })
    }

    const pushRowIds = await encolarCitaEnGoogle(tx, venueId, updated)
    return { updated, pushRowIds, overCapacity, atendio: null }
  }, SI_SE_TRABA_SE_REPITE)

  logger.info(`✅ [RESERVATION] Updated ${updated.updated.confirmationCode} by=${updatedById} origin=${context.writeOrigin}`)

  if (updated.pushRowIds.length > 0) {
    publishPushNotification(updated.pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after updateReservation (sweeper will retry)', {
        err,
        rowIds: updated.pushRowIds,
        reservationId: updated.updated.id,
      }),
    )
  }

  logAction({
    staffId: updatedById,
    venueId,
    action: 'RESERVATION_UPDATED',
    entity: 'Reservation',
    entityId: updated.updated.id,
    data: { confirmationCode: updated.updated.confirmationCode, ...updated.atendio?.bitacora },
  })
  if (updated.atendio?.cuenta) {
    await publishOrderWaiterAssignment(venueId, updated.atendio.cuenta)
    avisarQueCambioLaCuenta(venueId, updated.atendio.cuenta.order.id)
  }

  return updated.overCapacity ? { ...updated.updated, overCapacity: true as const } : updated.updated
}

// ---- Reschedule ----

export type RescheduleNotification = {
  notificationChannel?: 'push' | 'whatsapp' | 'email' | 'sms' | 'none'
  customMessage?: string
}

export interface RescheduleReservationInput extends RescheduleNotification {
  /**
   * Instante con zona (`…Z`, `-06:00`) o hora SIN zona del negocio (`2026-11-12T15:00`, lo que manda un
   * `<input type="datetime-local">`). La hora sin zona se lee en la zona del venue, nunca en la del proceso.
   */
  startsAt: Date | string
  endsAt: Date | string
  /** hz:4088e050:D3: los minutos que eligió la persona. Sin ella, una cita por profesionista dura lo mismo aunque el fin diga otra cosa. */
  duration?: number
  /** hz:4088e050:D6: el horario del que partió la pantalla; si ya no es ése, 409 y no se guarda ni se avisa. */
  expectedStartsAt?: Date
  expectedEndsAt?: Date
}

/**
 * «push» no existe para el cliente final (no hay app con avisos push hacia él), pero es la opción que
 * ANDROID, iOS y el DASHBOARD traían marcada: quien la deja quiere que el cliente se entere. Se
 * entrega por el mejor canal que tenga: WhatsApp si hay teléfono, si no (o si WhatsApp falla) correo.
 * Un canal elegido a mano (whatsapp/email) se respeta tal cual, sin caer a otro.
 */
type CanalDeAviso = 'whatsapp' | 'email'

function canalesAIntentar(
  channel: RescheduleNotification['notificationChannel'],
  phone?: string | null,
  email?: string | null,
): CanalDeAviso[] {
  if (channel === 'whatsapp') return ['whatsapp']
  if (channel === 'email') return ['email']
  if (channel === 'push') {
    const canales: CanalDeAviso[] = []
    if (phone) canales.push('whatsapp')
    if (email) canales.push('email')
    return canales
  }
  return []
}

/**
 * hz:4088e050:D3: si cambia cuánto dura, el aviso dice también a qué hora termina. Sin eso, al alargarla sin moverla el cliente leería «cambió
 * de horario» con la misma hora dos veces. Si dura lo mismo no se dice, como siempre.
 */
function finQueCambia(
  antes: Pick<Reservation, 'startsAt' | 'endsAt'>,
  ahora: Pick<Reservation, 'startsAt' | 'endsAt'>,
  hora: (d: Date) => string,
): { antes: string; ahora: string; nota?: string } {
  const dura = (r: typeof antes) => r.endsAt.getTime() - r.startsAt.getTime()
  if (dura(antes) === dura(ahora)) return { antes: '', ahora: '' }
  return { antes: ` a ${hora(antes.endsAt)}`, ahora: ` a ${hora(ahora.endsAt)}`, nota: `Ahora termina a las ${hora(ahora.endsAt)}.` }
}

async function yaSeAvisoEsteMovimiento(venueId: string, reservationId: string, startsAt: Date, endsAt: Date): Promise<boolean> {
  const ultimo = await prisma.activityLog.findFirst({
    where: { venueId, entity: 'Reservation', entityId: reservationId, action: 'RESERVATION_RESCHEDULED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { data: true },
  })
  const d = (ultimo?.data ?? null) as {
    startsAt?: string
    endsAt?: string
    notificationSentVia?: string | null
    notificationSkipped?: string | null
  } | null
  // Un reenvío que ya se saltó el aviso hereda la evidencia del aviso original: sin esto el 3.er reenvío
  // idéntico (1 avisa, 2 se salta, 3 leía «no avisó») volvía a mandarlo.
  const yaAvisado = Boolean(d?.notificationSentVia) || d?.notificationSkipped === 'ALREADY_NOTIFIED'
  if (!d || !yaAvisado || !d.startsAt || !d.endsAt) return false
  return new Date(d.startsAt).getTime() === startsAt.getTime() && new Date(d.endsAt).getTime() === endsAt.getTime()
}

export async function rescheduleReservation(
  venueId: string,
  reservationId: string,
  data: RescheduleReservationInput,
  context: ReservationWriteContext,
  rescheduledBy: string,
) {
  // Capture pre-update snapshot so we can show "old → new" in notifications and
  // pull venue/customer fields without a second round-trip after the update.
  const original = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    include: {
      customer: { select: { firstName: true, lastName: true, phone: true, email: true } },
      product: { select: { name: true } },
      venue: { select: { name: true, timezone: true } },
    },
  })
  if (!original) throw new NotFoundError('Reservación no encontrada')
  let antes: Pick<Reservation, 'startsAt' | 'endsAt'> = original
  const tz = original.venue?.timezone || 'America/Mexico_City'

  // naa485b3: en una zona con horario de verano (Tijuana y la frontera) una hora sin zona puede no existir; convertirla la
  // corría en silencio a otra. Se rechaza ANTES de tocar nada.
  if (horaQueNoExiste(data.startsAt, tz) || horaQueNoExiste(data.endsAt, tz)) {
    throw new BadRequestError('Esa hora no existe por el cambio de horario; elige otra')
  }
  const newStartsAt = fechaHoraDelNegocio(data.startsAt, tz)
  const newEndsAt = fechaHoraDelNegocio(data.endsAt, tz)
  if (Number.isNaN(newStartsAt.getTime()) || Number.isNaN(newEndsAt.getTime())) {
    throw new BadRequestError('La fecha u hora nueva no es válida')
  }
  if (newEndsAt <= newStartsAt) throw new BadRequestError('La fecha de fin debe ser posterior a la fecha de inicio')
  const duration = Math.round((newEndsAt.getTime() - newStartsAt.getTime()) / 60000)
  // Exacta: con un minuto o unos segundos de diferencia quedaban guardadas dos duraciones distintas.
  if (data.duration !== undefined && data.duration * 60000 !== newEndsAt.getTime() - newStartsAt.getTime()) {
    throw new BadRequestError('La duración no coincide con el rango de fechas')
  }

  const rescheduled = await updateReservation(
    venueId,
    reservationId,
    { startsAt: newStartsAt, endsAt: newEndsAt, duration },
    context,
    rescheduledBy,
    {
      fixedDuration: data.duration === undefined ? 'staff-aware-appointments' : undefined,
      horarioVisto: data,
      alTomarla: tomada => (antes = tomada),
    },
  )

  const channel = data.notificationChannel
  let notificationSentVia: CanalDeAviso | null = null
  // Reenvío de la cola sin red de ANDROID/iOS (repite el mismo cuerpo si se perdió la respuesta): si la cita
  // ya empieza a esa hora y el último reagendar de ESTE mismo movimiento (mismo inicio y fin guardados) ya le
  // avisó al cliente, no se vuelve a avisar. Si aquel aviso no salió, si fue «Sin notificación» o si cambia
  // el fin, sí se avisa. Dos peticiones simultáneas al mismo horario aún pueden avisar dos veces (raro). Quien manda lo que veía no pasa por
  // aquí: su reenvío se queda en `revisarHorarioVisto`, y lo que llega hasta acá es un cambio nuevo (hz:4088e050:D6).
  let notificationSkipped: 'ALREADY_NOTIFIED' | null = null
  if (channel && channel !== 'none' && !data.expectedStartsAt && antes.startsAt.getTime() === newStartsAt.getTime()) {
    if (await yaSeAvisoEsteMovimiento(venueId, reservationId, rescheduled.startsAt, rescheduled.endsAt)) {
      notificationSkipped = 'ALREADY_NOTIFIED'
      logger.info(`[RESERVATION] Reschedule of ${rescheduled.confirmationCode} already notified for this time — not sent again`)
    }
  }
  if (channel && channel !== 'none' && !notificationSkipped) {
    const customerName =
      [original.customer?.firstName, original.customer?.lastName].filter(Boolean).join(' ').trim() || rescheduled.guestName || 'cliente'
    const phone = original.customer?.phone || rescheduled.guestPhone
    const email = original.customer?.email || rescheduled.guestEmail
    const venueName = original.venue?.name || 'Avoqado'

    const formatDate = (d: Date) =>
      new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: tz }).format(d)
    const formatTime = (d: Date) =>
      new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }).format(d)
    const fin = finQueCambia(antes, rescheduled, formatTime)

    if (channel === 'sms') {
      logger.warn(`[RESERVATION] SMS reschedule requested for ${rescheduled.confirmationCode} but SMS infra is not configured — skipped`)
    }

    const canales = canalesAIntentar(channel, phone, email)
    if (channel === 'push' && canales.length === 0) {
      logger.warn(`[RESERVATION] Reschedule notice for ${rescheduled.confirmationCode}: customer has no phone or email — skipped`)
    }

    for (const canal of canales) {
      // hz:4088e050:D6: el correo de respaldo sale cuando WhatsApp ya falló, y puede tardar. Si mientras la volvieron a mover o la cancelaron,
      // ese correo llegaría al último diciendo lo que ya no es: el aviso que vale es el del otro cambio. Si no se puede leer, sí sale: callar
      // dejaría sin ningún aviso a casi todos, y casi nunca alguien la movió en esos segundos.
      if (canal !== canales[0]) {
        const { startsAt, endsAt } = rescheduled
        const siguen: ReservationStatus[] = ['PENDING', 'CONFIRMED']
        const sigueAsi = await prisma.reservation
          .count({ where: { id: reservationId, venueId, startsAt, endsAt, status: { in: siguen } } })
          .catch(() => 1)
        if (!sigueAsi) break
      }
      if (canal === 'whatsapp') {
        if (!phone) {
          logger.warn(`[RESERVATION] WhatsApp reschedule requested for ${rescheduled.confirmationCode} but customer has no phone — skipped`)
          continue
        }
        try {
          await sendReservationRescheduleWhatsApp(phone, {
            customerName,
            venueName,
            date: formatDate(newStartsAt),
            time: formatTime(newStartsAt),
            message: [fin.nota, data.customMessage?.trim()].filter(Boolean).join(' ') || undefined,
          })
          notificationSentVia = 'whatsapp'
          logger.info(`✅ [RESERVATION] WhatsApp reschedule sent for ${rescheduled.confirmationCode} → ${telefonoTapado(phone)}`)
          break
        } catch (err) {
          logger.error(`❌ [RESERVATION] WhatsApp reschedule failed for ${rescheduled.confirmationCode}: ${(err as Error).message}`)
        }
      } else {
        if (!email) {
          logger.warn(`[RESERVATION] Email reschedule requested for ${rescheduled.confirmationCode} but customer has no email — skipped`)
          continue
        }
        try {
          const enviado = await emailService.sendReservationRescheduledEmail(email, {
            customerName,
            venueName,
            serviceName: original.product?.name,
            oldDateTime: `${formatDate(antes.startsAt)}, ${formatTime(antes.startsAt)}${fin.antes}`,
            newDateTime: `${formatDate(newStartsAt)}, ${formatTime(newStartsAt)}${fin.ahora}`,
            confirmationCode: rescheduled.confirmationCode,
            customMessage: data.customMessage,
          })
          // El remitente devuelve `false` si Resend lo rechaza: no se anota como avisado.
          if (!enviado) {
            logger.error(`❌ [RESERVATION] Email reschedule rejected for ${rescheduled.confirmationCode}`)
            continue
          }
          notificationSentVia = 'email'
          logger.info(`✅ [RESERVATION] Email reschedule sent for ${rescheduled.confirmationCode} → ${email}`)
          break
        } catch (err) {
          logger.error(`❌ [RESERVATION] Email reschedule failed for ${rescheduled.confirmationCode}: ${(err as Error).message}`)
        }
      }
    }
  }

  logAction({
    staffId: rescheduledBy,
    venueId,
    action: 'RESERVATION_RESCHEDULED',
    entity: 'Reservation',
    entityId: rescheduled.id,
    data: {
      // Lo que quedó guardado: a una cita por profesionista se le conserva cuánto dura aunque la app pida otro fin.
      startsAt: rescheduled.startsAt,
      endsAt: rescheduled.endsAt,
      confirmationCode: rescheduled.confirmationCode,
      notificationChannel: channel ?? null,
      notificationSentVia,
      notificationSkipped,
      customMessage: data.customMessage ?? null,
    },
  })

  return rescheduled
}

/**
 * Move an APPOINTMENT reservation to a new date/time of the SAME service.
 *
 * Customer-facing self-service (magic link, no login) + ops/MCP. Mirrors
 * `rescheduleClassReservation` but for appointment products (productId, no
 * classSessionId). Duration is fixed (same service + same modifiers) so the new
 * endsAt is derived from the existing `duration` — the caller never sets it.
 *
 * Pacing protection (two paths):
 *   - Customer path (`holdId`): a SlotHold already reserved the target slot
 *     (created via createRescheduleHold, pacing-checked excluding self). Validated here.
 *   - Ops/MCP path (no `holdId`): re-check pacing inline, excluding self.
 *
 *        old slot                         new slot
 *   ┌──────────────┐                 ┌──────────────┐
 *   │ reservation  │   move (same    │ reservation  │   one transaction locks and
 *   │ (productId)  │ ─ duration) ──▶ │ (productId)  │   consumes the hold, updates R,
 *   └──────────────┘                 └──────────────┘   and writes the GCal outbox
 */
async function rescheduleAppointmentWithHold(args: {
  venueId: string
  reservationId: string
  newStartsAt: Date
  holdId: string
  rescheduledBy: string
  writeOrigin: WriteOrigin
}) {
  const { venueId, reservationId, newStartsAt, holdId, rescheduledBy, writeOrigin } = args
  if (!(await venueHasFeatureAccess(venueId, 'RESERVATIONS'))) {
    throw new ForbiddenError('Este negocio no tiene reservaciones en línea disponibles por el momento.', 'PLAN_REQUIRED')
  }

  const result = await withSerializableRetry(async tx => {
    const settings = await getReservationSettings(venueId, tx, true)
    await lockAppointmentVenue(tx, venueId)
    const reservation = await lockReservationForReschedule(tx, { venueId, reservationId })
    const original = await tx.reservation.findUnique({
      where: { id: reservation.id },
      include: {
        customer: { select: { firstName: true, lastName: true, phone: true, email: true } },
        product: { select: { name: true } },
        venue: { select: { name: true, type: true, timezone: true } },
      },
    })
    if (!original || original.venueId !== venueId) throw new NotFoundError('Reservación no encontrada')

    // hz:dfe25992:D31: el navegador puede mandar dos veces la misma confirmación si se cae la conexión. Si ESTE apartado ya la movió, es
    // «listo» con la reserva de hoy, como al repetir un cambio de clase: no guarda, no avisa y no toca otro apartado. Que ya esté a esa
    // hora no basta para decirlo: pudo moverla otra pestaña o RECEPCIÓN, con otro servicio. Ni es «listo» si ya la cancelaron o la marcaron.
    const mismaHora = original.startsAt.getTime() === newStartsAt.getTime()
    const { confirmationCode, status, startsAt, endsAt } = original
    const viva = status === 'PENDING' || status === 'CONFIRMED'
    if (viva && mismaHora && original.changeRequestKey === holdId) return { comoEsta: { confirmationCode, status, startsAt, endsAt } }

    const lockedHold = await lockAndValidateRescheduleAppointmentHold(tx, {
      venueId,
      holdId,
      reservation,
      requestedStartsAt: newStartsAt,
      settings,
    })

    // Apartó otra vez la hora que ya tiene (se perdió la respuesta y lo repitió): no hay nada que mover ni que volver a avisar.
    if (mismaHora) {
      await tx.slotHold.deleteMany({ where: { venueId, heldForReservationId: reservation.id } })
      await tx.reservation.update({ where: { id: reservation.id }, data: { changeRequestKey: holdId } })
      return { comoEsta: { confirmationCode, status, startsAt, endsAt } }
    }

    // Con apartado, las reglas se revisan aquí: el negocio pudo volverlo evento después de que ella apartó la hora.
    await rechazarMoverUnEvento(tx, reservation)

    // La reserva que se mueve también aporta su buffer a la comparación.
    // Calcúlalo antes del lock de conflicto para que reservar A→B o B→A dé
    // exactamente el mismo resultado.
    const rescheduledBlockedEndsAt = applyBufferToEndsAt(
      lockedHold.endsAt,
      await resolveBufferAfterMin(tx, { venueId, productIds: reservationBookedProductIds(reservation) }),
    )

    if (isStaffAware(settings)) {
      if (!lockedHold.staffId) {
        throw new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.')
      }
      await assertStaffEligibleForPersistedProducts(tx, {
        venueId,
        staffId: lockedHold.staffId,
        productIds: lockedHold.productIds,
        startsAt: newStartsAt,
        endsAt: lockedHold.endsAt,
        blockedEndsAt: rescheduledBlockedEndsAt,
        checkedAt: lockedHold.checkedAt,
        settings,
        excludeReservationId: reservation.id,
        excludeHoldId: lockedHold.id,
      })
    } else if (lockedHold.staffId) {
      await assertLegacyStaffEligible(tx, {
        venueId,
        staffId: lockedHold.staffId,
        startsAt: newStartsAt,
        endsAt: lockedHold.endsAt,
        blockedEndsAt: rescheduledBlockedEndsAt,
        checkedAt: lockedHold.checkedAt,
        excludeReservationId: reservation.id,
        excludeHoldId: lockedHold.id,
      })
    } else {
      const externalBlock = await checkExternalBusyBlock(tx, {
        venueId,
        staffId: null,
        startsAt: newStartsAt,
        endsAt: rescheduledBlockedEndsAt,
      })
      if (externalBlock) {
        throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
      }
    }

    // hz:ea4f509b:D7 F5: el bloque COMPLETO (con preparación) contra los apartados de pago de su profesionista. El apartado propio es de
    // reagendar, no de pago: no se excluye nada.
    if (
      reservation.assignedStaffId &&
      (await choqueConApartadoDePago(tx, {
        venueId,
        staffId: reservation.assignedStaffId,
        startsAt: newStartsAt,
        blockedEndsAt: rescheduledBlockedEndsAt,
        ahora: lockedHold.checkedAt,
      }))
    ) {
      throw new ConflictError('El profesionista no está disponible en ese horario')
    }

    // hz:dfe25992:D22: al cambiar una reserva de MESA se vuelve a hacer la cuenta (desde que apartó pudieron ganarle el lugar, o el DUEÑO
    // cambiar su horario). Conserva la mesa que le puso RECEPCIÓN si sigue libre a esa hora; si no, la suelta: hay lugar en otra y RECEPCIÓN
    // la vuelve a sentar.
    const { scheduling } = settings
    const salon = await salonAlCambiar(tx, { reserva: reservation, venue: original.venue, fecha: newStartsAt, scheduling })
    let mesaQuitada: string | null = null
    const nueva = { inicio: newStartsAt.getTime(), fin: rescheduledBlockedEndsAt.getTime(), personas: reservation.partySize }
    if (salon) {
      const dura = duraSuMesa(reservation.duration, scheduling.tableDurationMin, reservation.partySize)
      const recibe = recibeGrupoALas(newStartsAt, dura, settings, original.venue.timezone)
      if (!recibe || !quedaLugar(salon, scheduling.pacingMaxPerSlot, nueva)) throw sinMesa()
      if (reservation.tableId && !mesaLibre(salon, reservation.tableId, nueva)) mesaQuitada = reservation.tableId
    } else if (reservation.tableId && recibeMesas(original.venue.type)) {
      // Una cita en un negocio con mesas: también la suelta si ya le toca a otro. Las horas que vio y la que apartó no dependían de esa mesa.
      const { timezone } = original.venue
      const alCambiar = await leerSalon(tx, { venueId, timezone, fecha: newStartsAt, sinContar: reservation.id })
      if (!mesaLibre(alCambiar, reservation.tableId, nueva)) mesaQuitada = reservation.tableId
    } else if (reservation.tableId) {
      const tableConflicts = await tx.$queryRaw<{ id: string; confirmationCode: string }[]>`
        SELECT id, "confirmationCode"
        FROM "Reservation"
        WHERE "venueId" = ${venueId}
          AND "tableId" = ${reservation.tableId}
          AND id <> ${reservation.id}
          AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
          AND ${reservationOverlapSql(newStartsAt, rescheduledBlockedEndsAt)}
        FOR UPDATE NOWAIT
      `
      if (tableConflicts.length > 0) {
        throw new ConflictError(`Mesa tiene conflicto con reservación ${tableConflicts[0].confirmationCode}`)
      }
    }

    // hz:390a177e:D1: un evento, solo o con su cita, tampoco se mueve encima de uno lleno.
    await exigirCupoDeEventos(tx, {
      venueId,
      productos: await productosConCupo(tx, venueId, reservationBookedProductIds(reservation)),
      startsAt: newStartsAt,
      blockedEndsAt: rescheduledBlockedEndsAt,
      personas: reservation.partySize,
      settings,
      excludeReservationId: reservation.id,
    })

    // D679 (C5): cada pase Ilimitado con el que se pagó la cita tiene que seguir vigente a la hora nueva.
    const pases = await pasesDeLaReserva(tx, venueId, reservation.id)
    if (pases.length > 0) {
      const timezone = await zonaDelNegocio(tx, venueId)
      for (const pase of pases) {
        await revisarPase(tx, {
          venueId,
          customerId: pase.customerId,
          expiresAt: pase.expiresAt,
          timezone,
          startsAt: newStartsAt,
          classSessionId: null,
          personas: reservation.partySize,
          excludeReservationId: reservation.id,
          audiencia: audienciaDelIlimitado(writeOrigin),
          purchaseId: pase.purchaseId,
        })
      }
    }

    const updated = await tx.reservation.update({
      where: { id: reservation.id },
      data: {
        startsAt: newStartsAt,
        endsAt: lockedHold.endsAt,
        blockedEndsAt: rescheduledBlockedEndsAt,
        duration: reservation.duration,
        ...(mesaQuitada ? { tableId: null } : {}),
        changeRequestKey: holdId,
      },
      include: RESERVATION_INCLUDE,
    })
    // hz:79185340:D6: como en `updateReservation`, la vigencia desde la primera clase sigue a la cita.
    await recalcularVigenciaDeReservas(tx, { id: reservation.id, venueId })

    let pushRowIds: string[] = []
    const targets = await resolveReservationPushTargets(tx, {
      venueId,
      assignedStaffId: updated.assignedStaffId ?? null,
    })
    if (targets.length > 0) {
      pushRowIds = await enqueuePush(tx, {
        source: { kind: 'reservation', reservationId: updated.id },
        venueId,
        operation: 'UPDATE',
        targetConnectionIds: targets.map(target => target.id),
      })
    }

    await tx.slotHold.deleteMany({
      where: {
        venueId,
        OR: [{ id: lockedHold.id }, { heldForReservationId: reservation.id }],
      },
    })

    return { reservation, original, updated, pushRowIds, mesaQuitada }
  })

  if (result.comoEsta) return result.comoEsta

  if (result.pushRowIds.length > 0) {
    publishPushNotification(result.pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after rescheduleAppointmentReservation (sweeper will retry)', {
        err,
        rowIds: result.pushRowIds,
        reservationId: result.updated.id,
      }),
    )
  }

  if (rescheduledBy === 'CUSTOMER') {
    void avisarMesaEnLinea(result.updated.id, { tipo: 'CAMBIO', antes: result.reservation.startsAt, nueva: newStartsAt, llave: holdId })
  }

  const customerName =
    [result.original.customer?.firstName, result.original.customer?.lastName].filter(Boolean).join(' ').trim() ||
    result.updated.guestName ||
    'cliente'
  const phone = result.original.customer?.phone || result.updated.guestPhone
  const email = result.original.customer?.email || result.updated.guestEmail
  const venueName = result.original.venue?.name || 'Avoqado'
  const timezone = result.original.venue?.timezone || 'America/Mexico_City'
  const formatDate = (value: Date) =>
    new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: timezone }).format(value)
  const formatTime = (value: Date) =>
    new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timezone }).format(value)

  if (phone) {
    try {
      await sendReservationRescheduleWhatsApp(phone, {
        customerName,
        venueName,
        date: formatDate(newStartsAt),
        time: formatTime(newStartsAt),
      })
    } catch (err) {
      logger.warn(`[RESERVATION] WhatsApp reschedule failed for ${result.updated.confirmationCode}: ${(err as Error).message}`)
    }
  }
  if (email) {
    try {
      await emailService.sendReservationRescheduledEmail(email, {
        customerName,
        venueName,
        serviceName: result.original.product?.name,
        oldDateTime: `${formatDate(result.reservation.startsAt)}, ${formatTime(result.reservation.startsAt)}`,
        newDateTime: `${formatDate(newStartsAt)}, ${formatTime(newStartsAt)}`,
        confirmationCode: result.updated.confirmationCode,
      })
    } catch (err) {
      logger.warn(`[RESERVATION] Email reschedule failed for ${result.updated.confirmationCode}: ${(err as Error).message}`)
    }
  }

  logAction({
    staffId: rescheduledBy,
    venueId,
    action: 'RESERVATION_RESCHEDULED',
    entity: 'Reservation',
    entityId: result.updated.id,
    data: {
      startsAt: newStartsAt,
      endsAt: result.updated.endsAt,
      confirmationCode: result.updated.confirmationCode,
      by: rescheduledBy,
      origin: writeOrigin,
      ...(result.mesaQuitada ? { mesaQuitada: result.mesaQuitada } : {}),
    },
  })

  return {
    confirmationCode: result.updated.confirmationCode,
    status: result.updated.status,
    startsAt: result.updated.startsAt,
    endsAt: result.updated.endsAt,
  }
}

export async function rescheduleAppointmentReservation(args: {
  venueId: string
  reservationId: string
  newStartsAt: Date
  /** hz:4088e050:D3: sólo el personal (MCP) la cambia. Sin ella, la cita dura lo mismo. */
  newDurationMin?: number
  holdId?: string
  rescheduledBy: string // 'CUSTOMER' or actor id — normalized by logAction sentinels
  writeOrigin: WriteOrigin
  allowOverCapacity?: boolean
}) {
  const { venueId, reservationId, newStartsAt, newDurationMin, holdId, rescheduledBy, writeOrigin, allowOverCapacity } = args

  if (holdId) {
    return rescheduleAppointmentWithHold({ venueId, reservationId, newStartsAt, holdId, rescheduledBy, writeOrigin })
  }

  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    include: {
      customer: { select: { firstName: true, lastName: true, phone: true, email: true } },
      product: { select: { name: true } },
      venue: { select: { name: true, timezone: true, type: true } },
    },
  })
  if (!reservation) throw new NotFoundError('Reservación no encontrada')
  // Una reserva de MESA se cambia desde su liga sólo con su apartado, que es donde se vuelven a contar las mesas (hz:dfe25992:D22).
  if (
    writeOrigin === 'PUBLIC' &&
    recibeMesas(reservation.venue?.type) &&
    (await esDeMesa(prisma, venueId, reservationBookedProductIds(reservation)))
  ) {
    throw new BadRequestError('Esta función es solo para citas. Las clases se reagendan por sesión.')
  }

  let antes: Pick<Reservation, 'startsAt' | 'endsAt'> = reservation

  // The pre-read above is presentation-only. Status, appointment type,
  // historical duration and capacity are all authoritative from the locked row.
  const updated = await updateReservation(
    venueId,
    reservationId,
    newDurationMin === undefined
      ? { startsAt: newStartsAt }
      : { startsAt: newStartsAt, endsAt: new Date(newStartsAt.getTime() + newDurationMin * 60_000), duration: newDurationMin },
    { writeOrigin, allowOverCapacity },
    rescheduledBy,
    {
      fixedDuration: newDurationMin === undefined ? 'always' : undefined,
      requireAppointment: true,
      enforceLegacyAppointmentPacing: true,
      alTomarla: tomada => (antes = tomada),
    },
  )

  // Notify the customer of the new time — WhatsApp + email, both best-effort.
  const customerName =
    [reservation.customer?.firstName, reservation.customer?.lastName].filter(Boolean).join(' ').trim() || updated.guestName || 'cliente'
  const phone = reservation.customer?.phone || updated.guestPhone
  const email = reservation.customer?.email || updated.guestEmail
  const venueName = reservation.venue?.name || 'Avoqado'
  const tz = reservation.venue?.timezone || 'America/Mexico_City'
  const fmtDate = (d: Date) => new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: tz }).format(d)
  const fmtTime = (d: Date) =>
    new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }).format(d)
  const fin = finQueCambia(antes, updated, fmtTime)

  if (phone) {
    try {
      await sendReservationRescheduleWhatsApp(phone, {
        customerName,
        venueName,
        date: fmtDate(newStartsAt),
        time: fmtTime(newStartsAt),
        message: fin.nota,
      })
    } catch (err) {
      logger.warn(`[RESERVATION] WhatsApp reschedule failed for ${updated.confirmationCode}: ${(err as Error).message}`)
    }
  }
  if (email) {
    try {
      await emailService.sendReservationRescheduledEmail(email, {
        customerName,
        venueName,
        serviceName: reservation.product?.name,
        oldDateTime: `${fmtDate(antes.startsAt)}, ${fmtTime(antes.startsAt)}${fin.antes}`,
        newDateTime: `${fmtDate(newStartsAt)}, ${fmtTime(newStartsAt)}${fin.ahora}`,
        confirmationCode: updated.confirmationCode,
      })
    } catch (err) {
      logger.warn(`[RESERVATION] Email reschedule failed for ${updated.confirmationCode}: ${(err as Error).message}`)
    }
  }

  logAction({
    staffId: rescheduledBy,
    venueId,
    action: 'RESERVATION_RESCHEDULED',
    entity: 'Reservation',
    entityId: updated.id,
    data: { startsAt: updated.startsAt, endsAt: updated.endsAt, confirmationCode: updated.confirmationCode, by: rescheduledBy },
  })

  return {
    confirmationCode: updated.confirmationCode,
    status: updated.status,
    startsAt: updated.startsAt,
    endsAt: updated.endsAt,
  }
}

// ---- Cambiar una reserva de CLASE a otra clase (panel y página de reservas) ----

/** Nombre del agregador de pases como lo ve el socio. */
const PASS_PROVIDER_NAMES: Record<string, string> = { TOTALPASS: 'TotalPass', WELLHUB: 'Wellhub' }

/** Motivo con el que queda cancelada la reserva vieja de un cambio de clase (hz:ea4f509b:D2). */
export const CAMBIO_DE_CLASE = 'Cambio a otra clase'

/** El depósito viaja con la reserva: sale de la vieja y entra igual a la nueva (ni se devuelve ni se cobra otra vez). */
const CAMPOS_DEL_DEPOSITO = [
  'depositAmount',
  'depositStatus',
  'depositProcessorRef',
  'depositPaidAt',
  'depositExpiresAt',
  'depositRequestedAt',
  'depositLinkSentAt',
  'depositSettledAt',
  // hz:0e9fdf20:D5: la fecha en que se lo regresó el banco. Lo demás de una devolución va vacío: con una, D4 no deja cambiar de clase.
  'depositRefundedAt',
  'refundStatus',
  'refundRequestedAt',
  'refundProcessorRef',
  'checkoutSessionId',
  'ecommerceMerchantId',
] as const

/** Lo que impide cambiar esa reserva a esa clase por cómo está hoy. La corre también la vista previa del asistente (hz:3d4be3d8:D1). */
export async function exigirQueCambieDeClase(
  db: Prisma.TransactionClient,
  venueId: string,
  reservation: { id: string; status: ReservationStatus; classSessionId: string | null },
  newClassSessionId: string,
): Promise<void> {
  if (reservation.status === 'CANCELLED') throw await reservaCambiada(venueId, reservation.id, db)
  if (reservation.status !== 'CONFIRMED' && reservation.status !== 'PENDING') {
    throw new BadRequestError(`No puedes cambiar de clase una reserva ${reservation.status}`)
  }
  if (reservation.classSessionId === newClassSessionId) {
    throw new BadRequestError('La reserva ya está en esa clase.', 'ALREADY_IN_CLASS')
  }
}

/**
 * Cambia una reserva de clase a otra clase del MISMO servicio: la cancela y reserva de nuevo en UN solo paso (dirección del founder,
 * 6-dic-2026, hz:ea4f509b:D2; como Mindbody). Una reserva vive en una sola clase para siempre.
 *
 * - Misma clienta, mismas personas y los lugares elegidos (o los de antes, si siguen libres ahí). Mismo cupo, lugares, Ilimitado y
 *   reglas de lugares que el alta; la clienta, además, con la anticipación y el cupo en línea del negocio.
 * - Cambiar no cuesta: la clase del paquete regresa completa (como cuando el negocio cancela la clase) y se vuelve a canjear en la
 *   nueva; el depósito pasa tal cual. Si la nueva no cabe o no se puede pagar, la transacción entera se deshace: no se cancela nada.
 * - La vieja queda cancelada con el motivo del cambio y apuntando a la nueva. Repetir el MISMO cambio (respuesta perdida) devuelve esa
 *   nueva; la misma llave con otros datos, 409 `CHANGE_KEY_REUSED`; otro cambio sobre la vieja, 409 `RESERVATION_CHANGED`.
 * - Bitácora dentro del paso; la confirmación de la nueva sale después (si falla, el cambio sigue hecho).
 */
export async function rescheduleClassReservation(args: {
  venueId: string
  reservationId: string
  newClassSessionId: string
  newSpotIds?: string[]
  rescheduledBy: string // 'CUSTOMER' or staff id
  reason?: string
  /** D687: a quién le habla el aviso del Ilimitado. El panel manda 'PERSONAL'. */
  audiencia?: Audiencia
  /** De dónde vino (el MCP manda su `source` y su app): va en la MISMA entrada de bitácora, que es una sola. */
  procedencia?: Record<string, string>
  /** La hora de la clase nueva que vio quien confirmó (el MCP): si cambió antes del candado, no se mueve a otra hora (Codex r4 #5). */
  startsAtEsperado?: Date
  /**
   * hz:ea4f509b:D2 (dirección B): la llave de ESTE cambio. La pantalla manda una por cambio y la repite sólo al reintentar; el MCP usa la
   * de su confirmación. Sin llave (pantallas ya publicadas), el primer cambio funciona y una repetición recibe 409 con la de hoy.
   */
  llaveDelCambio?: string
}) {
  const { venueId, reservationId, newClassSessionId, rescheduledBy, reason, audiencia } = args
  const requestedSpotIds = args.newSpotIds ?? []
  const huella = huellaDelCambio({
    reservationId,
    classSessionId: newClassSessionId,
    startsAt: args.startsAtEsperado,
    spotIds: requestedSpotIds,
  })
  const esClienta = rescheduledBy === 'CUSTOMER'
  const creditPackService = await import('./creditPack.public.service')
  // Codex r6 #6: lo que necesita el aviso se lee ANTES de guardar. Si falla, no se guarda nada y el reintento lo hace completo, con su
  // aviso; después de guardar ya no queda nada que leer y pueda dejar a la clienta sin correo ni WhatsApp.
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } })
  if (!venue) throw new NotFoundError('Negocio no encontrado')

  const { nueva, vieja, repetido } = await withSerializableRetry(
    async tx => {
      // Candados en el orden del alta y de la cancelación de una clase: primero la clase, luego la reserva. Dos cambios de la misma
      // reserva se forman en la fila y el segundo ve al primero.
      const newSession = await lockClassSession(tx, venueId, newClassSessionId, 'La nueva sesión no existe')
      await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
      const reservation = await tx.reservation.findFirst({ where: { id: reservationId, venueId } })
      if (!reservation) throw new NotFoundError('Reservación no encontrada')
      // hz:575c6f3a:D1 (Codex código r3 #2): mover una reserva vieja de una ficha eliminada no le crea una reserva nueva.
      if (reservation.customerId) await exigirClienteVivo(tx, venueId, reservation.customerId)
      if (!reservation.classSessionId) {
        throw new BadRequestError('Solo puedes cambiar de clase una reserva de clase')
      }

      // hz:ea4f509b:D2 (dirección del founder, 7-dic): `reservationId` es la reserva que la persona VIO. Si ya se cambió, sólo es
      // «listo» repetir EL MISMO cambio (su llave, dirección B) con su nueva todavía viva (la respuesta se perdió); cualquier otra cosa
      // → 409 con la de hoy, sin tocar nada: una pantalla vieja nunca deshace un cambio posterior (Codex r4 #2).
      if (reservation.changedToReservationId) {
        const yaHecha = await tx.reservation.findUniqueOrThrow({
          where: { id: reservation.changedToReservationId },
          include: RESERVATION_INCLUDE,
        })
        // Codex r5 #5: «viva» incluye la nueva ya con su llegada (RECEPCIÓN la marcó antes del reenvío): sigue siendo el mismo cambio.
        const viva = ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED'].includes(yaHecha.status) && !yaHecha.changedToReservationId
        // La llave sólo repite ESE pedido: la misma llave con otra huella (otra clase, hora o lugares) es otro pedido y se rechaza, como
        // Stripe con otros parámetros (Codex r9 #5 y #6). Va antes que la hora: el repetido ya se hizo a la hora que vio.
        if (args.llaveDelCambio && yaHecha.changeRequestKey === args.llaveDelCambio) {
          if (yaHecha.changeRequestFingerprint !== huella) throw llaveUsada()
          if (viva) return { nueva: yaHecha, vieja: reservation, repetido: true }
        }
        throw await reservaCambiada(venueId, reservationId, tx)
      }
      // Codex r4 #5 y r5 #6: la hora de la clase que vio quien confirmó (panel, página o MCP), bajo el candado de la clase. Va después
      // de reconocer el repetido: ese cambio ya se hizo a la hora que vio.
      if (args.startsAtEsperado && newSession.startsAt.getTime() !== args.startsAtEsperado.getTime()) {
        throw new ConflictError('La clase cambió de hora: revisa el horario y vuelve a intentarlo.', 'CLASS_TIME_CHANGED')
      }
      await exigirQueCambieDeClase(tx, venueId, reservation, newClassSessionId)
      // Un socio de pase (TotalPass, Wellhub) tiene su lugar en la app del agregador: cambiarlo aquí dejaría allá la clase vieja
      // (dos horarios distintos). Como en el resto del mercado, la cambia él desde esa app.
      const passBooking = await tx.aggregatorBooking.findFirst({ where: { reservationId, venueId }, select: { provider: true } })
      if (passBooking) {
        const name = PASS_PROVIDER_NAMES[passBooking.provider] ?? passBooking.provider
        throw new ConflictError(
          `Esta reserva llegó por ${name}: el socio la cambia desde la app de ${name}.`,
          'PASS_RESERVATION_NOT_RESCHEDULABLE',
        )
      }
      // Un pago en camino o en disputa no se puede pasar a otra reserva: Stripe lo resolvería contra la vieja.
      if (reservation.depositStatus === 'PENDING' || reservation.depositStatus === 'DISPUTED') {
        const oQuitarlo = reservation.depositRequestedAt && !esClienta ? ' o quita el anticipo' : ''
        throw new ConflictError(
          reservation.depositStatus === 'PENDING'
            ? `Esta reserva todavía espera su pago en línea: cámbiala de clase cuando esté pagada${oQuitarlo}.`
            : esClienta
              ? 'Reclamaste este pago a tu banco: mientras se resuelve no puedes cambiar de clase.'
              : 'El cliente reclamó este pago a su banco: mientras se resuelve no se puede cambiar de clase.',
          'DEPOSIT_NOT_SETTLED',
        )
      }
      // hz:0e9fdf20:D1, y D4 también con lo que se pagó al reservar: la devolución se queda en la reserva vieja; en la nueva, el
      // depósito se volvería a descontar.
      if (reservation.refundStatus) {
        throw new ConflictError('Esta reserva ya tiene una devolución. Cancélala y reserva la otra clase.', 'DEPOSIT_NOT_SETTLED')
      }

      if (newSession.status !== 'SCHEDULED') {
        throw new BadRequestError('Esta sesión ya no acepta reservaciones')
      }
      // Mismo servicio: mismo precio, mismo depósito y los mismos créditos sirven.
      if (newSession.productId !== reservation.productId) {
        throw new BadRequestError('Solo puedes cambiar a otra clase del mismo servicio. Para otro servicio, cancela y reserva de nuevo.')
      }

      const servicio = await tx.product.findFirst({ where: { id: newSession.productId, venueId }, select: { layoutConfig: true } })
      // Mapa prendido = el servicio tiene al menos un lugar prendido.
      const mapa = lugaresDelMapa(servicio?.layoutConfig)
      const conMapa = mapa.size > 0

      // Cupo: la clienta, como al reservar en línea (anticipación y cupo en línea del negocio); recepción, el cupo completo.
      let capacidad = newSession.capacity
      if (esClienta) {
        // Lo mismo que pide su alta en línea (Codex r3 #5): aprobación de clientas y el bloqueo del calendario externo.
        await assertCustomerCanCreateReservation(tx, { customerId: reservation.customerId, venueId })
        const bloqueo = await checkExternalBusyBlock(tx, {
          venueId,
          staffId: null,
          startsAt: newSession.startsAt,
          endsAt: newSession.endsAt,
        })
        if (bloqueo) throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
        await exigirClaseAbierta(tx, venueId, newSession)
        const settings = await getReservationSettings(venueId, tx)
        enforceBookingWindow(newSession.startsAt, settings.scheduling)
        capacidad = Math.floor(
          (cupoConMapa(newSession.capacity, servicio?.layoutConfig) * (settings.scheduling.onlineCapacityPercent ?? 100)) / 100,
        )
      }
      const ocupados = await sumOccupiedSeats(tx, newClassSessionId)
      if (ocupados + reservation.partySize > capacidad) {
        const available = Math.max(0, capacidad - ocupados)
        throw new ConflictError(
          `No hay cupo en la nueva clase. Disponibles: ${available}, necesitas: ${reservation.partySize}`,
          'CLASS_FULL',
          { available },
        )
      }

      // Lugares. Con el mapa apagado no hay lugares y lo que llegue de una pantalla vieja no se guarda (Codex r1 #4).
      if (requestedSpotIds.length > 0 && conMapa) {
        await exigirLugaresLibres(tx, { classSessionId: newClassSessionId, mapa, spotIds: requestedSpotIds })
      }

      // D679 (C4): con un Ilimitado, la clase nueva cumple las reglas del pase (1 lugar, vigente, sin otro lugar suyo ahí). Va antes de
      // las reglas de lugares para que su aviso gane (Codex r4 #3); el canje de abajo las vuelve a revisar.
      const pases = await pasesDeLaReserva(tx, venueId, reservationId)
      if (pases.length > 0) {
        if (requestedSpotIds.length > 1) throw errorIlimitado('CREDIT_UNLIMITED_ONE_SEAT', audiencia)
        const timezone = await zonaDelNegocio(tx, venueId)
        for (const pase of pases) {
          await revisarPase(tx, {
            venueId,
            customerId: pase.customerId,
            expiresAt: pase.expiresAt,
            timezone,
            startsAt: newSession.startsAt,
            classSessionId: newClassSessionId,
            personas: reservation.partySize,
            excludeReservationId: reservationId,
            audiencia,
            purchaseId: pase.purchaseId,
          })
        }
      }

      // hz:cf6cbc51:D2 (Codex r1 #2): las personas SON los lugares elegidos, sin repetir.
      exigirLugaresDistintos(requestedSpotIds)
      if (requestedSpotIds.length > 0 && requestedSpotIds.length !== reservation.partySize) {
        const n = reservation.partySize
        throw new BadRequestError(
          `Elige ${n} ${n === 1 ? 'lugar' : 'lugares'}: la reserva es para ${n} ${n === 1 ? 'persona' : 'personas'}.`,
          'SPOT_COUNT_MISMATCH',
        )
      }

      // Sin lugares nuevos, los de antes sólo pasan si el mapa los sigue ofreciendo, alcanzan para las personas y nadie los tiene ahí;
      // si no, se pide elegirlos (como Arketa: en una clase con mapa, quien la cambia elige el lugar).
      let spotIds: string[] = conMapa ? requestedSpotIds : []
      if (requestedSpotIds.length === 0 && conMapa) {
        const kept = reservation.spotIds
        const usable = kept.length === reservation.partySize && new Set(kept).size === kept.length
        if (!usable || (await lugaresNoDisponibles(tx, { classSessionId: newClassSessionId, mapa, spotIds: kept })).length > 0) {
          const n = reservation.partySize
          throw new BadRequestError(`Elige ${n} ${n === 1 ? 'lugar' : 'lugares'} en la nueva clase.`, 'SPOT_SELECTION_REQUIRED')
        }
        spotIds = kept
      }

      // 1) La vieja se cancela UNA vez (condicionada a su estado): por quien la cambió, sin multa, y su depósito sale con ella.
      const deposito = Object.fromEntries(CAMPOS_DEL_DEPOSITO.map(campo => [campo, reservation[campo]]))
      const guarded = await tx.reservation.updateMany({
        where: { id: reservationId, status: reservation.status },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: rescheduledBy,
          cancellationReason: CAMBIO_DE_CLASE,
          statusLog: appendStatusLog(reservation.statusLog, 'CANCELLED', rescheduledBy, reason ?? CAMBIO_DE_CLASE) as any,
          ...Object.fromEntries(CAMPOS_DEL_DEPOSITO.map(campo => [campo, null])),
        },
      })
      if (guarded.count === 0) {
        throw new BadRequestError('La reservación ya fue modificada por otro proceso. Recarga e intenta de nuevo.')
      }

      // 2) La nueva: misma clienta, mismas personas, la clase elegida y el depósito de la vieja.
      // La llave es de UN cambio: si ya la trae otra reserva (pantalla con un error), no es este cambio; se dice en vez de un 500.
      if (
        args.llaveDelCambio &&
        (await tx.reservation.findUnique({
          where: { venueId_changeRequestKey: { venueId, changeRequestKey: args.llaveDelCambio } },
          select: { id: true },
        }))
      ) {
        throw llaveUsada()
      }
      let confirmationCode = generateConfirmationCode()
      const repetida = await tx.reservation.findUnique({
        where: { venueId_confirmationCode: { venueId, confirmationCode } },
        select: { id: true },
      })
      if (repetida) confirmationCode = generateConfirmationCode()
      const creada = await tx.reservation.create({
        data: {
          venueId,
          confirmationCode,
          classSessionId: newClassSessionId,
          productId: newSession.productId,
          productIds: reservation.productIds,
          startsAt: newSession.startsAt,
          endsAt: newSession.endsAt,
          // Clase: sin buffer post-servicio, el bloque coincide con la sesión.
          blockedEndsAt: newSession.endsAt,
          duration: newSession.duration,
          status: reservation.status,
          channel: reservation.channel,
          confirmedAt: reservation.confirmedAt,
          politicaDesde: cuandoAcepto(reservation), // hz:2790c379:D2: en la otra clase conserva su política
          customerId: reservation.customerId,
          guestName: reservation.guestName,
          guestPhone: reservation.guestPhone,
          guestEmail: reservation.guestEmail,
          contactEditedByStaffAt: reservation.contactEditedByStaffAt,
          partySize: reservation.partySize,
          spotIds,
          specialRequests: reservation.specialRequests,
          internalNotes: reservation.internalNotes,
          tags: reservation.tags,
          createdById: reservation.createdById,
          ...deposito,
          // hz:0e9fdf20:D4: lo que aceptó pagar sigue siendo cierto en la otra clase, y dice si pagó todo.
          cobroAceptado: reservation.cobroAceptado ?? Prisma.DbNull,
          changeRequestKey: args.llaveDelCambio ?? null,
          changeRequestFingerprint: args.llaveDelCambio ? huella : null,
          statusLog: appendStatusLog(null, reservation.status, rescheduledBy, `Cambio desde ${reservation.confirmationCode}`) as any,
        },
      })
      // hz:79185340:D6: la nueva y la liga de la vieja van ANTES de devolver: así la devolución y el canje de abajo ya saben si la clase
      // vieja había empezado (entonces sigue contando como uso y la vigencia no se mueve; un paquete vencido se rechaza, no se estrena).
      await tx.reservation.update({ where: { id: reservationId }, data: { changedToReservationId: creada.id } })

      // 3) Su clase del paquete regresa completa, como cuando el negocio cancela la clase: cambiar no es cancelar tarde.
      const canjes = await tx.creditTransaction.findMany({
        where: { venueId, reservationId, type: 'REDEEM' },
        select: { creditItemBalanceId: true, customerId: true, quantity: true },
        take: 50, // una reserva tiene pocos canjes; el tope sólo cuida la consulta
      })
      await creditPackService.refundCreditsForReservation(
        {
          venueId,
          reservationId,
          startsAt: reservation.startsAt,
          policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
          reasonPrefix: 'Class change',
        },
        tx,
      )

      // 4) Lo que regresó se vuelve a canjear en la nueva, saldo por saldo (Ilimitado incluido, con sus reglas). Un paquete normal
      // vencido después de reservar sí pasa: la clase ya estaba pagada (hz:ea4f509b:D11). Si ya no se puede (reembolsado, Ilimitado
      // fuera de su periodo), el error deshace todo el paso.
      // Codex D11 r1 #1: sólo una clase que todavía no empieza. Una que ya pasó (la tomó y nadie marcó su llegada) no paga otra con el
      // paquete vencido. Cuenta la hora de la CLASE, la vigente: posponerla no mueve la de sus reservas (r3 #2). Mover a otro día una
      // clase ya dada queda como hueco extremadamente raro (docs/audit/huecos-extremadamente-raros.md del workspace, D11).
      const origen = await tx.classSession.findUnique({ where: { id: reservation.classSessionId }, select: { startsAt: true } })
      const origenSinEmpezar = (origen?.startsAt ?? reservation.startsAt).getTime() > Date.now()
      const porSaldo = new Map<string, { customerId: string; cantidad: number }>()
      for (const canje of canjes) {
        if (!canje.creditItemBalanceId) continue
        const previo = porSaldo.get(canje.creditItemBalanceId) ?? { customerId: canje.customerId, cantidad: 0 }
        previo.cantidad += Math.abs(canje.quantity)
        porSaldo.set(canje.creditItemBalanceId, previo)
      }
      for (const [balanceId, { customerId, cantidad }] of porSaldo) {
        await redeemCreditsForReservation(tx, {
          venueId,
          reservationId: creada.id,
          confirmationCode: creada.confirmationCode,
          balanceIds: [balanceId],
          creditsPerBalance: cantidad,
          customerId,
          expectedProductIds: [newSession.productId],
          contexto: 'CLASE',
          // Codex D11 r2 #2: y sólo con un canje de la misma ficha que la reserva (datos viejos los separaron).
          recanjeDeUnCambio: origenSinEmpezar && customerId === reservation.customerId,
          // hz:cc60a312:D1: lo ya pagado pasa a la clase nueva aunque empiece después de que vence el paquete (con cualquier ficha).
          esTraspaso: origenSinEmpezar,
        })
      }

      // 5) Los extras que pidió al reservar van con la nueva, como el depósito (la vieja ya apunta a ella, paso 2).
      await tx.reservationModifier.updateMany({ where: { reservationId }, data: { reservationId: creada.id } })
      // Su cuenta también (Codex r3 #1): si recepción marcó la llegada y la deshizo, la cuenta que abrió sigue siendo de esta reserva;
      // al llegar a la nueva clase se usa ésa y no se abre otra.
      await tx.order.updateMany({ where: { reservationId, venueId }, data: { reservationId: creada.id } })

      // Google Calendar: cambian las listas de las DOS clases (debounce de 30 s para que el worker las junte).
      for (const classSessionId of [reservation.classSessionId, newClassSessionId]) {
        await enqueuePassSessionSync(tx, venueId, classSessionId)
        const cs = await tx.classSession.findUnique({ where: { id: classSessionId }, select: { assignedStaffId: true } })
        if (!cs) continue
        const classTargets = await resolveClassSessionPushTargets(tx, { venueId, assignedStaffId: cs.assignedStaffId ?? null })
        if (classTargets.length === 0) continue
        await enqueuePush(tx, {
          source: { kind: 'class', classSessionId },
          venueId,
          operation: 'UPDATE_ROSTER',
          targetConnectionIds: classTargets.map(t => t.id),
          debounceUntil: new Date(Date.now() + 30_000),
        })
      }

      // Con quién lo cambió y dentro del paso: un cambio nunca queda sin su rastro.
      await writeLegacyActivityAuditTx(tx, {
        staffId: rescheduledBy,
        venueId,
        action: 'RESERVATION_RESCHEDULED',
        entity: 'Reservation',
        entityId: creada.id,
        data: {
          confirmationCode: creada.confirmationCode,
          fromReservationId: reservationId,
          fromConfirmationCode: reservation.confirmationCode,
          from: reservation.classSessionId,
          to: newClassSessionId,
          spotIds,
          creditsMoved: [...porSaldo.values()].reduce((suma, s) => suma + s.cantidad, 0),
          deposit: reservation.depositStatus ?? null,
          by: rescheduledBy,
          ...args.procedencia,
        },
      })

      const nueva = await tx.reservation.findUniqueOrThrow({ where: { id: creada.id }, include: RESERVATION_INCLUDE })
      return { nueva, vieja: reservation, repetido: false }
    },
    // hz:ea4f509b:D2 (Codex r14 #3): el panel y la página esperan 15 s y luego releen. Todos los reintentos juntos caben en 10 s: el
    // cambio nunca se guarda después de esa relectura; si se acaba el tope, sale el 409 de siempre y no se guardó nada.
    { reintentarInterbloqueo: true, etiqueta: 'rescheduleClassReservation', topeTotalMs: 10_000 },
  ).catch(err => llaveQueChoco(err, venueId, reservationId, huella, args.llaveDelCambio))

  if (!repetido) {
    logger.info(
      `🔄 [CLASS CHANGE] ${vieja.confirmationCode} → ${nueva.confirmationCode} (${vieja.classSessionId} → ${newClassSessionId}) by=${rescheduledBy}`,
    )
    // Codex r5 #9: el cambio ya está guardado; preparar o mandar el aviso nunca lo convierte en error.
    await avisarCambioDeClase(venueId, venue, vieja, nueva).catch(err =>
      logger.error(`[CLASS CHANGE] Change notice failed for ${nueva.confirmationCode}: ${(err as Error)?.message}`),
    )
  }
  return Object.assign(nueva, { previousReservationId: vieja.id })
}

const llaveUsada = () =>
  new ConflictError('Ese cambio ya se mandó con otros datos. Vuelve a elegir la clase y confirma.', 'CHANGE_KEY_REUSED')

/**
 * Codex r8 B#11: dos peticiones con la misma llave pasan la lectura previa y el índice único deja guardar sólo a una; la otra recibe
 * P2002. Nunca un 500: si quien tiene la llave es la nueva de ESTE pedido (la misma huella, viva y enlazada desde la original), es
 * «listo» como un repetido; si no, la llave se usó en otro pedido → 409.
 */
async function llaveQueChoco(err: unknown, venueId: string, reservationId: string, huella: string, llave?: string) {
  const choque = err as { code?: string; meta?: unknown }
  if (!llave || choque?.code !== 'P2002' || !JSON.stringify(choque.meta ?? {}).includes('changeRequestKey')) throw err
  const [duena, vista] = await Promise.all([
    prisma.reservation.findUnique({
      where: { venueId_changeRequestKey: { venueId, changeRequestKey: llave } },
      include: RESERVATION_INCLUDE,
    }),
    prisma.reservation.findFirst({ where: { id: reservationId, venueId } }),
  ])
  const viva = duena && ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED'].includes(duena.status) && !duena.changedToReservationId
  if (viva && vista?.changedToReservationId === duena.id && duena.changeRequestFingerprint === huella) {
    return { nueva: duena, vieja: vista, repetido: true }
  }
  throw llaveUsada()
}

/**
 * hz:ea4f509b:D2 (founder, 7-dic): a la clienta le llega un aviso de CAMBIO, por correo y por WhatsApp, lo haga quien lo haga: de qué
 * clase y hora a cuál, con el código y la liga NUEVOS (la vieja queda cancelada). Una reserva PENDIENTE (el negocio confirma a mano) no
 * recibe nada, como al reservar: le llega al confirmarla. Si un aviso falla, el cambio sigue hecho.
 */
async function avisarCambioDeClase(
  venueId: string,
  venue: { name: string; slug: string; timezone: string | null },
  vieja: { startsAt: Date },
  nueva: {
    id: string
    status: ReservationStatus
    startsAt: Date
    confirmationCode: string
    cancelSecret: string
    guestName: string | null
    guestPhone: string | null
    guestEmail: string | null
    product?: { name: string } | null
    customer?: { email: string | null; phone: string | null } | null
  },
) {
  const email = nueva.guestEmail || nueva.customer?.email
  const phone = nueva.guestPhone || nueva.customer?.phone
  if (nueva.status !== 'CONFIRMED' || (!email && !phone)) return
  // Codex r5 #9a: si otro cambio (o una cancelación) ya la dejó atrás, su código ya no sirve: el aviso vigente es el del otro. Si no se
  // puede leer, se manda (lo común es que siga vigente).
  const sigueVigente = async () => {
    try {
      const r = await prisma.reservation.findFirst({
        where: { id: nueva.id, venueId },
        select: { status: true, changedToReservationId: true },
      })
      return !!r && r.status !== 'CANCELLED' && !r.changedToReservationId
    } catch {
      return true
    }
  }
  const tz = venue.timezone || 'America/Mexico_City'
  const clase = nueva.product?.name ?? 'Clase'
  const largo = (d: Date) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'de' yyyy, HH:mm", { locale: esLocale })
  const corto = (d: Date) => formatInTimeZone(d, tz, "EEE d 'de' MMM, HH:mm", { locale: esLocale })
  const fecha = formatInTimeZone(nueva.startsAt, tz, "EEEE d 'de' MMMM", { locale: esLocale })
  const manageUrl = `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${venue.slug}?manage=${encodeURIComponent(nueva.cancelSecret)}`
  const customerName = nueva.guestName ?? 'Cliente'
  if (email && (await sigueVigente())) {
    try {
      await emailService.sendReservationRescheduledEmail(email, {
        customerName,
        venueName: venue.name,
        serviceName: clase,
        oldDateTime: largo(vieja.startsAt),
        newDateTime: largo(nueva.startsAt),
        confirmationCode: nueva.confirmationCode,
        manageUrl,
      })
    } catch (err) {
      logger.warn(`[CLASS CHANGE] Change email failed for ${nueva.confirmationCode}: ${(err as Error).message}`)
    }
  }
  if (phone && (await sigueVigente())) {
    try {
      // Plantilla aprobada `reservation_reschedule` ({{3}} fecha, {{4}} hora, {{5}} texto libre): lo de antes, el código y la liga van
      // en {{5}} mientras Meta no apruebe una plantilla propia del cambio de clase.
      await sendReservationRescheduleWhatsApp(phone, {
        customerName,
        venueName: venue.name,
        date: fecha.charAt(0).toUpperCase() + fecha.slice(1),
        time: formatInTimeZone(nueva.startsAt, tz, 'HH:mm'),
        message: `Antes: ${clase} ${corto(vieja.startsAt)}. Código nuevo: ${nueva.confirmationCode}. Tu reserva: ${manageUrl}`,
      })
    } catch (err) {
      logger.warn(`[CLASS CHANGE] Change WhatsApp failed for ${nueva.confirmationCode}: ${(err as Error).message}`)
    }
  }
}

// ---- Calendar View ----

export async function getReservationsCalendar(
  venueId: string,
  dateFrom: Date,
  dateTo: Date,
  groupBy?: 'table' | 'staff',
  { todosLosEstados = false }: { todosLosEstados?: boolean } = {},
) {
  const rows = await prisma.reservation.findMany({
    where: {
      venueId,
      startsAt: { gte: dateFrom, lte: dateTo },
      // D112: quien lo pide (el DASHBOARD) recibe también terminadas, «no llegó» y canceladas y decide qué enseña con
      // «Atributos de la cita». Sin pedirlo (las apps del POS ya instaladas) sigue igual que siempre.
      status: {
        in: todosLosEstados
          ? ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW', 'CANCELLED']
          : ['PENDING', 'CONFIRMED', 'CHECKED_IN'],
      },
    },
    include: RESERVATION_INCLUDE,
    orderBy: { startsAt: 'asc' },
  })
  // Resolve the FULL service list per booking (multi-service appointments) in a
  // single batched query so the calendar block can list every service.
  const reservations = await attachServicesMany(rows)

  if (!groupBy) return { reservations }

  const grouped: Record<string, typeof reservations> = {}
  for (const r of reservations) {
    const key = groupBy === 'table' ? (r.tableId ?? 'unassigned') : (r.assignedStaffId ?? 'unassigned')
    if (!grouped[key]) grouped[key] = []
    grouped[key].push(r)
  }

  return { reservations, grouped }
}
