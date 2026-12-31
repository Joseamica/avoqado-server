import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import crypto from 'crypto'
import { z } from 'zod'
import { calendarioEnLaCaja } from '@/services/reservation/calendarioEnLaCaja'
import { cuentaPrevista } from '@/services/reservation/cuentaDeLaLlegada'
import { enLaCitaAceptado } from '@/services/reservation/saldoEnLaCita'
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { hastaDecimales, sinRuido } from '../decimales'
import { createGuard } from '../guard'
import { personSearchWhere } from '../personSearch'
import { clientesQueCoinciden } from '../contactoOculto'
import { noSePuede, text } from '../respond'
import { cayoEnOtro, saleAparte, YA_CAMBIO } from '../loQueSeVio'
import { BAJA_CON_LA_DEVOLUCION, enCantidades, nombradas, SE_AJUSTA_APARTE } from './payments'
import { LO_VISTO_CAMBIO } from '@/services/shared/loVistoCambio'
import { es } from 'date-fns/locale'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { conEseSello } from './lateStamp'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { operationHash } from '@/utils/operationHash'
import type { LoQueRegresa } from '@/services/dashboard/creditPack.public.service'
import { loQuePasoConSuDeposito } from '@/services/reservation/avisosDeClase'
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { isReservationPrepaymentTenderKind } from '@/services/reservation/reservationPrepaymentPredicates'
import {
  createReservation,
  rescheduleAppointmentReservation,
  rescheduleClassReservation,
  cancelReservation,
  clasesAlCancelar,
  reservaCambiada,
  confirmReservation,
  completeReservation,
  markNoShow,
  updateReservation,
  type UpdateReservationInput,
  mesasReservadas,
  exigirQueCambieDeClase,
} from '@/services/dashboard/reservation.dashboard.service'
import {
  dejaDepositoSinMonto,
  getReservationSettings,
  MENSAJE_DEPOSITO_SIN_MONTO,
  prendeCobroEnLinea,
  updateReservationSettings,
  exigirCuentaParaAprobar,
  type ReservationConfig,
} from '@/services/dashboard/reservationSettings.service'
import {
  abrirCuentaDelAnticipo,
  checkInReservationAndOpenOrder,
  cuentaQueAbrioLaLlegada,
  deshacerCancelaCuentaAjena,
  deshacerLlegada,
  ensayarDeshacerLlegada,
  type LoQueSeDeshace,
  type UndoCheckInCommand,
} from '@/services/reservation/checkIn.service'
import { depositDecisionDe } from '@/services/reservation/anticipoDelPersonal.service'
import { revisarHoraVista } from '@/services/reservation/decisionDelDeposito'
import {
  comoLoPago,
  DEPOSIT_NEEDS_ANSWER,
  depositoSinDecidir,
  enPesos,
  loQueTrae,
  palabraDelDeposito,
  textoPrimeroDi,
} from '@/services/reservation/preguntaDelAnticipo'
import { ensayarSiLlego, type LoQueSeCorrige, undoNoShow, type UndoNoShowPlan } from '@/services/reservation/undoNoShow.service'
import { afterNoShowCorrection, PENDING_TEXT } from '@/services/reservation/noShowNotices.service'
import { getMyClassNow } from '@/services/reservation/coachClass.service'
import { canVenueChargeOnline } from '@/services/payments/ecommerceCapability'
import { leerAsistenciaAClases } from '@/services/dashboard/asistenciaAClases.service'
import { getClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { getWaitlist, addToWaitlist } from '@/services/dashboard/reservationWaitlist.service'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { planGateMessage, textoDePlanRequerido } from '../planGate'
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { CONFIRMATION_TTL, issueConfirmation, validConfirmation } from '../confirmation'
import { hasPermission } from '@/services/access/access.service'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { ClassSessionStatus, WaitlistStatus, type Reservation, type ReservationStatus } from '@prisma/client'
import { isStaffAware } from '@/services/reservation/reservationStaffMode'
import { resolveCanonicalAppointmentDuration } from '@/services/reservation/resolveAppointmentWindow'
import { getStaffSchedule, replaceStaffSchedule } from '@/services/dashboard/staffSchedule.service'
import { getProductStaff, replaceProductStaff, profesionistasActivos } from '@/services/dashboard/productStaff.service'
import {
  dayScheduleSchema,
  localDateStringSchema,
  staffScheduleExceptionSchema,
  weeklyScheduleSchema,
} from '@/schemas/dashboard/reservation.schema'
import { avisoDeFuera, fechasDe, ponerFechasEspeciales, verFechasEspeciales } from '@/services/reservation/fechasEspeciales.service'
import { enLetra, soloLaSemana } from '@/services/reservation/ratoAbierto'
import AppError, { NotFoundError } from '@/errors/AppError'
import { cambiarLugarEnLaClase } from '@/services/reservation/cambiarLugar.service'
import { huellaDelCambio, horaDeLaHuella, lugaresDelMapa } from '@/services/reservation/classBooking.service'

export const RESERVATIONS_GATE = ['RESERVATIONS', 'Las reservaciones'] as const

// Reservation statuses that occupy a seat in a class — mirrors classSession.dashboard.service
// (a CANCELLED / NO_SHOW booking frees its seat, so it must NOT count toward enrolled).
const OCCUPYING_STATUSES = ['PENDING', 'CONFIRMED', 'CHECKED_IN'] as ReservationStatus[]

const CLASS_STATUS_MAP: Record<string, ClassSessionStatus> = {
  scheduled: ClassSessionStatus.SCHEDULED,
  cancelled: ClassSessionStatus.CANCELLED,
  completed: ClassSessionStatus.COMPLETED,
}

const WAITLIST_STATUS_MAP: Record<string, WaitlistStatus> = {
  waiting: WaitlistStatus.WAITING,
  notified: WaitlistStatus.NOTIFIED,
  promoted: WaitlistStatus.PROMOTED,
  expired: WaitlistStatus.EXPIRED,
  cancelled: WaitlistStatus.CANCELLED,
}

export function reservationToolError(error: unknown): { ok: false; error: string; code?: string; details?: unknown } {
  const message = error instanceof Error ? error.message : 'No se pudo completar la reservación.'
  if (!(error instanceof AppError) || !error.isOperational) return { ok: false, error: message }
  return {
    ok: false,
    error: message,
    ...(error.code ? { code: error.code } : {}),
    ...(error.details !== undefined ? { details: error.details } : {}),
  }
}

/** «$50» o «$50.50» (pesos, como el `mxn` de paymentLinks.ts pero con dos decimales fijos cuando hay centavos). */
const mxn = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`

/**
 * D4: lo que revertiría «Sí llegó», en llano. `done = false` es la vista previa (lo que va a pasar, antes de confirmar);
 * `done = true` es el «Listo:» de después (lo que ya pasó). Con monto y nombre del paquete dice exactamente cuánto y de qué;
 * sin ellos (un plan guardado antes de que existieran) cae al texto genérico. `detalle`: cada paquete ya dicho con cómo queda, y si hay
 * algo más que decir (entonces no es cierto que «sólo cambia el estado»).
 */
export function describeNoShowUndo(plan: UndoNoShowPlan, done = false, detalle?: { paquetes: string[]; hayMas: boolean }): string[] {
  const lines: string[] = [...(detalle?.paquetes ?? [])]
  if (plan.creditToReconsume > 0 && !detalle) {
    const n = plan.creditToReconsume
    lines.push(
      plan.packName
        ? `Se le ${done ? 'volvió' : 'vuelve'} a descontar ${n} de «${plan.packName}» (lo que se le devolvió al marcar el «No se presentó»).`
        : `Se ${done ? 'volvió' : 'vuelve'} a descontar ${n} crédito${n === 1 ? '' : 's'} del paquete del cliente (lo que se le devolvió al marcar el «No se presentó»).`,
    )
  }
  if (plan.clearFee) {
    lines.push(
      plan.feeAmount != null
        ? `Se ${done ? 'anuló' : 'anula'} la multa de ${mxn(plan.feeAmount)} por no presentarse (estaba anotada, no se había cobrado).`
        : `Se ${done ? 'anuló' : 'anula'} la multa por no presentarse que estaba anotada (no se había cobrado).`,
    )
  }
  if (plan.restoreDeposit) {
    lines.push(
      plan.depositAmount != null
        ? `Sus ${mxn(plan.depositAmount)} de depósito retenido ${done ? 'volvieron' : 'vuelven'} a ser parte de su visita (${done ? 'quedaron' : 'quedan'} como pagados).`
        : `El depósito retenido ${done ? 'volvió' : 'vuelve'} a quedar como pagado.`,
    )
  }
  if (lines.length === 0 && !detalle?.hayMas) {
    lines.push(
      done
        ? 'No había crédito, multa ni depósito que revertir: sólo cambió el estado de la reserva.'
        : 'No hay crédito, multa ni depósito que revertir: sólo cambia el estado de la reserva.',
    )
  }
  for (const p of plan.pending) lines.push(`Queda pendiente para una persona: ${PENDING_TEXT[p] ?? p}.`)
  return lines
}

/** Lo que se enseña de los ajustes: la semana como siempre, y aparte las fechas con su propio horario. */
const paraEnsenar = (settings: ReservationConfig) => ({
  settings: { ...settings, operatingHours: soloLaSemana(settings.operatingHours) },
  specialDates: fechasDe(settings.operatingHours),
})

// Human labels for the configure_reservations preview, so the operator can verify
// each change (current → new) in plain Spanish BEFORE confirming — and catch a
// misread command at the gate instead of after the write.
const RESERVATION_FIELD_LABELS: Record<string, string> = {
  slotIntervalMin: 'Intervalo de slots (min)',
  defaultDurationMin: 'Duración predeterminada (min)',
  tableDurationMin: 'Duración de la mesa en línea (min; null = automática, según el grupo)',
  autoConfirm: 'Confirmar automáticamente',
  maxAdvanceDays: 'Días máximos de anticipación',
  minNoticeMin: 'Aviso mínimo (min)',
  noShowGraceMin: 'Gracia para «No se presentó» (min; 0 = no se marca automáticamente)',
  nightlyOutreachEnabled: 'Aviso nocturno de renovación',
  pacingMaxPerSlot: 'Máximo por slot',
  onlineCapacityPercent: 'Capacidad online (%)',
  capacityMode: 'Modo de capacidad',
  depositMode: 'Modo de depósito',
  depositFixedAmount: 'Depósito fijo ($)',
  depositPercentage: 'Depósito (% del total)',
  depositPartySizeGte: 'Depósito si party ≥',
  depositPaymentWindow: 'Plazo para pagar el depósito (min)',
  appointmentUpfrontDefault: 'Cobro adelantado en citas',
  classUpfrontDefault: 'Cobro adelantado en clases',
  allowCustomerCancel: 'Permitir cancelación por cliente',
  allowCustomerReschedule: 'Permitir cambio de horario',
  minHoursBeforeCancel: 'Horas mínimas antes de cancelar',
  forfeitDeposit: 'Perder depósito al cancelar',
  noShowFeePercent: 'Cargo por no presentarse (%)',
  creditRefundMode: 'Política de reembolso de créditos',
  creditFreeRefundHoursBefore: 'Reembolso 100% si cancela con (h)',
  creditLateRefundPercent: '% de reembolso si cancela tarde',
  creditNoShowRefund: 'Devolver créditos si no se presentó',
  waitlistEnabled: 'Lista de espera habilitada',
  waitlistMaxSize: 'Tamaño máximo de lista de espera',
  waitlistPriorityMode: 'Modo de prioridad de lista de espera',
  waitlistNotifyWindow: 'Ventana de notificación (min; hoy no se usa)',
  calendarInPos: 'Calendario en la caja (todas las de la sucursal)',
  publicBookingEnabled: 'Reservaciones online habilitadas',
  requirePhone: 'Requerir teléfono',
  requireEmail: 'Requerir email',
  requireAccount: 'Requerir cuenta',
  showStaffPicker: 'Mostrar selector de profesionista',
  requireCustomerApproval: 'Aprobar manualmente a cada cliente nuevo',
  customerApprovalNotificationRoles: 'Roles que reciben el aviso de aprobación',
  remindersEnabled: 'Enviar recordatorios',
  reminderChannels: 'Canales de recordatorio',
  reminderMinBefore: 'Minutos antes de recordar',
}
// Prisma Decimal → number for display; everything else passes through unchanged.
const displayValue = (v: unknown): unknown =>
  v != null && typeof v === 'object' && !Array.isArray(v) && typeof (v as { toNumber?: unknown }).toNumber === 'function'
    ? (v as { toNumber: () => number }).toNumber()
    : v

/**
 * Parse an operator-supplied reservation datetime. WHY: an LLM translating "resérvame hoy 7pm"
 * typically emits a NAIVE datetime ("2026-07-05T19:00:00", no Z). Bare `new Date()` parses that
 * in the Node HOST tz → in prod (host=UTC) it booked 1:00 PM venue-local, 6h early (invisible in
 * dev where host=Mexico). Rule: if the string carries an explicit tz (Z or ±HH:MM), respect it as
 * an absolute instant; otherwise interpret the wall-clock as VENUE-LOCAL via fromZonedTime.
 * Returns null on an unparseable value.
 */
export function parseReservationDateTime(input: string, venueTz: string): Date | null {
  const hasTz = /(Z|[+-]\d{2}:?\d{2})$/.test(input.trim())
  const d = hasTz ? new Date(input) : fromZonedTime(input, venueTz)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * hz:0e9fdf20:D4 · Qué se hace con lo que el CLIENTE ya pagó en línea. Lo dice una persona: si hace falta y no lo dijo, la herramienta
 * pregunta y no cambia nada.
 */
const DEPOSITO = { refund: 'REFUND', keep: 'KEEP', settled: 'SETTLED' } as const
type RespuestaDelDeposito = keyof typeof DEPOSITO
type ConSuHora = { startsAt: Date; venue: { timezone: string } }
const QUE_SIGNIFICA: Record<RespuestaDelDeposito, string> = {
  refund: 'se le devuelven a su tarjeta',
  keep: 'el negocio se los queda',
  settled: 'sí vino, y en la caja ya se los descontaron',
}
const aQueHora = (cita: ConSuHora) => formatInTimeZone(cita.startsAt, cita.venue.timezone, 'yyyy-MM-dd HH:mm')
const preguntaPorSuDeposito = (
  cita: Parameters<typeof loQueTrae>[0] & ConSuHora,
  options: RespuestaDelDeposito[],
  error = `${loQueTrae(cita)}. Primero di qué hacemos con ellos`,
) => ({
  ok: false,
  needsInput: true,
  field: 'deposit',
  needsDepositAnswer: true,
  code: DEPOSIT_NEEDS_ANSWER,
  options,
  error,
  expectedStartsAt: cita.startsAt,
  question: `Su cita es ${aQueHora(cita)}. ¿Qué hacemos con sus ${enPesos(cita.depositAmount!)}? ${options.map(o => `${o}: ${QUE_SIGNIFICA[o]}`).join('; ')}. Que lo diga el operador, nunca lo decidas tú; luego vuelve a llamar con deposit y este mismo expectedStartsAt.`,
})
/** La hora de la cita con que decidió el operador; si el asistente no la manda, la que se leyó ahora. Si ya es otra, no se cambia nada. */
const horaQueSeLeEnseno = z
  .string()
  .datetime({ offset: true })
  .optional()
  .describe(
    'The expectedStartsAt this tool returned with its question or preview, i.e. the appointment time the operator saw when deciding. If the appointment was moved since, nothing changes and it says so: show the new time and ask again',
  )
const laHoraVista = (vista: string | undefined, leida: { startsAt: Date }) => (vista ? new Date(vista) : leida.startsAt)
/** Lo que se le dice a la persona antes de cancelar. */
const alCancelar = (deposit: RespuestaDelDeposito, cuanto: string) =>
  ({
    refund: `Se le devuelven ${cuanto} a su tarjeta.`,
    keep: `El negocio se queda con sus ${cuanto}: no se le devuelven.`,
    settled: `Sus ${cuanto} ya se le descontaron en la caja: no se le devuelve nada.`,
  })[deposit]

const cuandoEs = (d: Date, tz: string) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'de' yyyy 'a las' HH:mm", { locale: es })
const fechaLarga = (d: Date, tz: string) => formatInTimeZone(d, tz, "d 'de' MMMM 'de' yyyy", { locale: es })
const creditos = (n: number) => `${n} ${n === 1 ? 'crédito' : 'créditos'}`
/** Los servicios de una reserva, en su orden: «Corte» y «Tinte», o su clase. Una mesa no trae. */
async function loQueReservo(
  r: { classSession?: { product: { name: string } | null } | null } & Pick<Reservation, 'productId' | 'productIds'>,
) {
  if (r.classSession?.product) return `«${r.classSession.product.name}»`
  const ids = r.productIds?.length ? r.productIds : r.productId ? [r.productId] : []
  if (!ids.length) return null
  const nombres = new Map(
    (await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true }, take: ids.length })).map(p => [
      p.id,
      p.name,
    ]),
  )
  return enLista(ids.flatMap(id => (nombres.has(id) ? [`«${nombres.get(id)}»`] : [])))
}
/** Lo que hace falta para nombrar una reserva a una persona (`laReserva`). */
const PARA_NOMBRARLA = {
  customer: { select: { firstName: true, lastName: true, email: true, phone: true } },
  venue: { select: { timezone: true } },
  classSession: { select: { product: { select: { name: true } } } },
} as const
type ReservaPorNombrar = Pick<Reservation, 'confirmationCode' | 'guestName' | 'partySize' | 'startsAt' | 'productId' | 'productIds'> & {
  customer: { firstName: string | null; lastName: string | null } | null
  venue: { timezone: string }
  classSession: { product: { name: string } | null } | null
}
const deQuienEs = (r: Pick<ReservaPorNombrar, 'customer' | 'guestName'>) =>
  nombreDeLaClienta(r.customer) ?? r.guestName ?? 'un cliente sin nombre'
/** «la reserva RES-1 de Ana Prueba: «Yoga» para 2 personas, el lunes 4 de enero de 2027 a las 19:00» */
async function laReserva(r: ReservaPorNombrar): Promise<string> {
  const reservo = await loQueReservo(r)
  const personas = !reservo || r.partySize > 1 ? ` para ${r.partySize} ${r.partySize === 1 ? 'persona' : 'personas'}` : ''
  return `la reserva ${r.confirmationCode} de ${deQuienEs(r)}${reservo ? `: ${reservo}` : ''}${personas}, el ${cuandoEs(r.startsAt, r.venue.timezone)}`
}
/** Lo que se va con una llegada. `hecho`: ya se deshizo. */
function loDeshecho(
  d: LoQueSeDeshace,
  r: Pick<Reservation, 'depositStatus' | 'depositAmount' | 'depositPaidWith' | 'refundStatus'>,
  hecho = false,
): string[] {
  const { cuenta } = d
  const regresan = enCantidades(cuenta?.existencias ?? [])
  const nombres = (premios: string[]) => `su${premios.length > 1 ? 's premios' : ' premio'} ${enLista(premios.map(p => `«${p}»`))}`
  const seVa = d.premiosQueSeVan.length > 0 && nombres(d.premiosQueSeVan)
  return [
    cuenta &&
      cuenta.seCancela &&
      `Su cuenta ${cuenta.orderNumber} de ${mxn(cuenta.total)} se ${hecho ? 'canceló; en las cajas puede tardar un momento en quitarse' : 'cancela'}.`,
    cuenta && !cuenta.seCancela && `Su cuenta ${cuenta.orderNumber} de ${mxn(cuenta.total)}, ya cerrada, no se cancela.`,
    r.depositStatus === 'PAID' &&
      !r.refundStatus &&
      r.depositAmount &&
      `Los ${enPesos(r.depositAmount)} que pagó ${comoLoPago(r)} siguen pagados en la reserva.`,
    regresan.length > 0 && `${hecho ? 'Regresó' : 'Regresa'} a existencias ${nombradas(regresan)}.`,
    cuenta?.conPagoEnLinea && (hecho ? SE_AJUSTA_APARTE : BAJA_CON_LA_DEVOLUCION),
    d.puntosQueRegresan > 0 &&
      `Le ${hecho ? 'regresaron' : 'regresan'} ${d.puntosQueRegresan} ${d.puntosQueRegresan === 1 ? 'punto' : 'puntos'} que había usado en esa cuenta.`,
    d.premiosQueRegresan.length > 0 &&
      `${hecho ? 'Volvió' : 'Vuelve'} a tener ${nombres(d.premiosQueRegresan)}, que estaba${d.premiosQueRegresan.length > 1 ? 'n' : ''} en esa cuenta.`,
    d.sellos > 0
      ? `Se le ${hecho ? 'quitó' : 'quita'} el sello que ganó al llegar${seVa ? `, y con él ${seVa}, que no había usado` : ''}.`
      : seVa && `Pierde ${seVa}.`,
  ].filter(t => typeof t === 'string')
}
/** Lo que cambia por «Sí llegó». `hecho`: ya se corrigió. */
function loCorregido({ plan, paquetes, lugares }: LoQueSeCorrige, tz: string, hayMas: boolean, hecho = false): string[] {
  const { tenia, quitados } = lugares
  const quedan = tenia - quitados
  const suLugar =
    quitados === 0
      ? []
      : quedan === 0
        ? [`Su${tenia > 1 ? `s ${tenia} lugares` : ' lugar'} ya ${tenia > 1 ? 'los' : 'lo'} tiene otra persona: queda sin lugar asignado.`]
        : [`${quitados} de sus ${tenia} lugares ya ${quitados > 1 ? 'los' : 'lo'} tiene otra persona: conserva ${quedan}.`]
  return [
    ...describeNoShowUndo(plan, hecho, {
      paquetes: paquetes.map(p => {
        const que = p.ilimitado
          ? `Su paquete ilimitado «${p.paquete}» ${hecho ? 'volvió' : 'vuelve'} a contar ${p.vuelven === 1 ? 'ese uso' : `esos ${p.vuelven} usos`}`
          : `Se le ${p.vuelven === 1 ? (hecho ? 'volvió' : 'vuelve') : hecho ? 'volvieron' : 'vuelven'} a descontar ${creditos(p.vuelven)} de su paquete «${p.paquete}», ${p.vuelven === 1 ? 'el que le regresó' : 'los que le regresaron'} al marcar «No se presentó»`
        const queda = p.ilimitado
          ? ''
          : p.seAcaba
            ? ': con eso se acaba'
            : p.quedan === null
              ? ''
              : p.quedan === 0
                ? ': ya no le queda ninguno de ese servicio'
                : `: ${p.quedan === 1 ? 'le queda 1' : `le quedan ${p.quedan}`}`
        const vigencia =
          p.cambiaDeVigencia && p.vence ? `, y ${p.vence <= new Date() ? 'venció' : 'vale hasta'} el ${fechaLarga(p.vence, tz)}` : ''
        return `${que}${queda}${vigencia}.`
      }),
      hayMas: hayMas || suLugar.length > 0,
    }),
    ...suLugar,
  ]
}
const LE_TOCA_SU_SELLO = 'Con su llegada le toca un sello en su tarjeta: se le pone solo en unos minutos, si hoy no llegó a su tope.'
const SE_AVISA_LO_PENDIENTE = 'Después se les avisa a los encargados del negocio.'
/** La cuenta que se abre al llegar con lo que pagó en línea. */
const comoQuedaSuCuenta = (total: number, falta: number) =>
  falta > 0 ? `${mxn(total)} y faltan ${mxn(falta)}` : `${mxn(total)} y ya queda pagada`
/** Cómo quedó su cuenta tras la llegada, si trae lo que pagó en línea o si no se pudo abrir. */
async function suCuentaAlLlegar(
  r: Pick<Reservation, 'depositAmount' | 'depositPaidWith'>,
  { orderId, orderError }: { orderId?: string; orderError?: string },
) {
  if (orderError)
    return ` Su cuenta no se pudo abrir: no le cobres el total, porque ya pagó ${enPesos(r.depositAmount!)} ${comoLoPago(r)}. Pídelo otra vez para abrirla.`
  const cuenta =
    orderId &&
    (await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        orderNumber: true,
        total: true,
        remainingBalance: true,
        payments: { select: { amount: true, tenderType: { select: { systemKind: true } } }, take: 50 },
      },
    }))
  if (!cuenta) return ''
  const enLinea = cuenta.payments
    .filter(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
    .reduce((suma, p) => suma + Number(p.amount), 0)
  if (enLinea <= 0) return ''
  return ` Su cuenta ${cuenta.orderNumber} ya trae los ${mxn(enLinea)} que pagó ${comoLoPago(r)}: es de ${comoQuedaSuCuenta(Number(cuenta.total), Number(cuenta.remainingBalance))}.`
}
/** Qué pasa con las clases de su paquete al cancelar. `hecho`: ya se canceló. */
function loDeSuPaquete(p: LoQueRegresa, tz: string, hecho = false): string {
  const paquete = `su paquete${p.ilimitado ? ' ilimitado' : ''} «${p.paquete}»`
  const tarde = `se ${hecho ? 'canceló' : 'cancela'} con menos de ${p.tardia} ${p.tardia === 1 ? 'hora' : 'horas'}`
  if (!p.regresan) {
    const porque = p.reembolsado ? 'ese paquete ya se le devolvió' : p.tardia !== null ? tarde : 'así lo tiene configurado el negocio'
    return `No ${hecho ? 'regresó' : 'regresa'} ${p.usadas === 1 ? 'el crédito' : `ninguno de los ${creditos(p.usadas)}`} de ${paquete}: ${porque}.`
  }
  if (p.ilimitado) {
    const vigencia =
      p.vence && p.vence <= new Date()
        ? ' Ese paquete ya venció.'
        : !p.cambiaDeVigencia
          ? ''
          : p.vence
            ? ` Ahora vale hasta el ${fechaLarga(p.vence, tz)}.`
            : ` Sus ${p.dias} días vuelven a empezar con su próxima reserva.`
    return `${paquete[0].toUpperCase()}${paquete.slice(1)} no pierde nada${p.tardia === null ? '' : ', pero queda anotado que canceló tarde'}.${vigencia}`
  }
  const cuantos =
    p.regresan === p.usadas
      ? `${p.regresan === 1 ? (hecho ? 'Regresó' : 'Regresa') : hecho ? 'Regresaron' : 'Regresan'} ${creditos(p.regresan)} a ${paquete}`
      : `De los ${creditos(p.usadas)} que usó de ${paquete} sólo ${p.regresan === 1 ? (hecho ? 'regresó' : 'regresa') : hecho ? 'regresaron' : 'regresan'} ${p.regresan}, porque ${tarde}`
  const luego =
    p.vence && p.vence <= new Date()
      ? ', pero ese paquete ya venció'
      : p.cambiaDeVigencia
        ? p.vence
          ? `; ahora vale hasta el ${fechaLarga(p.vence, tz)}`
          : `; sus ${p.dias} días vuelven a empezar con su próxima reserva`
        : p.seHabiaAcabado
          ? ', que vuelve a servir'
          : ''
  return `${cuantos}${luego}.`
}
/** Por dónde se entera el CLIENTE de que se canceló, con la regla de quien lo avisa. `hecho`: ya se canceló, y el aviso sale aparte. */
function comoSeLeAvisa(
  r: Reservation & { customer: { email: string | null; phone: string | null } | null },
  deposit: RespuestaDelDeposito | null,
  sinCancelar: boolean,
  hecho = false,
): string {
  if (deposit === 'settled') return ''
  const queda = { ...r, ...(deposit === 'keep' ? { depositStatus: 'FORFEITED' as const } : {}) }
  const { correo, whatsApp } = sinCancelar
    ? { correo: true, whatsApp: false } // lo que se decide después va sólo por correo
    : loQuePasoConSuDeposito(queda, { venueName: '', tipo: 'RESERVACION', minHoras: null })
  const medios = [
    ...(correo && (r.customer?.email || r.guestEmail) ? ['correo'] : []),
    ...(whatsApp && (r.customer?.phone || r.guestPhone) ? ['WhatsApp'] : []),
  ]
  if (medios.length) return hecho ? saleAparte(`Su aviso por ${enLista(medios)}`) : `Después se le avisa por ${enLista(medios)}.`
  return `No se le ${hecho ? 'avisó' : 'avisa'}: no dejó ${correo && whatsApp ? 'correo ni teléfono' : 'correo'}.`
}

type ConDeposito = Pick<
  Reservation,
  'id' | 'venueId' | 'depositAmount' | 'depositStatus' | 'depositSettledAt' | 'depositPaidWith' | 'refundStatus'
>
const sigueSinDecidirse = async (r: ConDeposito) =>
  r.depositStatus === 'PAID' && !r.refundStatus && (await depositoSinDecidir(prisma, { venueId: r.venueId, reservationId: r.id }))
/**
 * Lo que falta con lo que pagó en línea, para que nadie crea que ya quedó: que lo decidan (`puede`, quien pregunta) o que el banco lo
 * devuelva. Vacío si no falta nada.
 */
async function loQueFalta(r: ConDeposito, puede = true): Promise<string> {
  if (r.depositStatus === 'DISPUTED') return 'El cliente reclamó este pago a su banco.'
  if (r.refundStatus === 'PENDING') return 'La devolución de su depósito sigue en proceso; se termina sola.'
  if (r.refundStatus === 'FAILED') return 'La devolución de su depósito falló: revísala en el panel, en el detalle de la reservación.'
  if (!(await sigueSinDecidirse(r))) return ''
  // hz:0e9fdf20:D24: no se decide al cancelar ni al marcarla.
  if (r.depositPaidWith)
    return `Dejó ${enPesos(r.depositAmount!)} ${comoLoPago(r)} y quedan por decidir: en su cita, en el punto de venta, se le devuelven o el negocio se los queda.`
  const quien = puede
    ? 'pregunta al operador qué se hace con ellos y vuelve a llamar con deposit, o que lo conteste en la ficha de la cita, en el panel'
    : 'lo contesta alguien que pueda cancelar citas'
  return `Sus ${enPesos(r.depositAmount!)} quedan por decidir: ${quien}.`
}

/** Qué pasó con lo que pagó en línea, ya cancelada. Vacío si no pagó nada. */
async function comoQuedoSuDeposito(r: ConDeposito) {
  const devuelto = r.depositStatus === 'REFUNDED' || r.refundStatus === 'SUCCEEDED'
  const quedo = r.depositStatus === 'FORFEITED' ? 'El negocio se quedó con su depósito.' : ''
  const saldado = r.depositSettledAt ? 'Su depósito ya se le descontó en la caja.' : ''
  // hz:0e9fdf20:D5: sin devolución nuestra, se lo regresó su banco por un reclamo.
  const comoSeDevolvio = r.refundStatus ? 'Su depósito ya se devolvió.' : 'El banco le regresó su depósito al cliente.'
  return devuelto ? comoSeDevolvio : (await loQueFalta(r)) || quedo || saldado
}

/**
 * Cancelar una reserva que ya estaba cancelada (sin cambio de clase): «listo», nada que confirmar ni devolver otra vez
 * (hz:ea4f509b:D2). Dice qué pasó con el depósito, si hubo.
 */
async function yaCancelada(confirmationCode: string, r: ConDeposito) {
  const deposito = await comoQuedoSuDeposito(r)
  return {
    ok: true,
    alreadyCancelled: true,
    confirmationCode,
    depositStatus: r.depositStatus ?? null,
    refundStatus: r.refundStatus ?? null,
    message: `La reservación ${confirmationCode} ya estaba cancelada; no se canceló otra vez.${deposito && ` ${deposito}`}`,
  }
}

export function registerReservationTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'create_reservation',
    'Create a NEW reservation in a venue you can access. Give the start date/time (ISO 8601) and party size; optionally the guest name/phone/email, a duration, a service/product to book, and special requests. The service re-validates availability (table/staff overlap, pacing, external calendar) and confirms it right away when the venue has automatic confirmation on. The venue deposit is only asked for ONLINE bookings: a reservation created here never asks for it. This WRITES — requires reservations:create. Returns the new reservation + its confirmation code. To change/cancel it afterwards use reschedule_reservation / set_reservation_status / cancel_reservation.',
    {
      venueId: z.string().describe('Venue for the reservation (must be in your scope)'),
      startsAt: z.string().min(1).describe('Start date/time, ISO 8601 (e.g. 2026-06-06T19:00:00.000Z)'),
      partySize: z.number().int().positive().max(100).describe('Number of guests'),
      durationMinutes: z.number().int().positive().max(1440).optional().describe('Duration in minutes (default 90)'),
      guestName: z.string().optional().describe('Guest name'),
      guestPhone: z.string().optional().describe('Guest phone'),
      guestEmail: z.string().optional().describe('Guest email'),
      productId: z.string().optional().describe('Service/product to book (appointment venues; omit for a table reservation)'),
      staffId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Exact staff id (as returned by list_staff) of the professional to assign (must be active in this venue)'),
      staffName: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Professional name to resolve within this venue; ambiguous matches return candidates'),
      specialRequests: z.string().optional().describe('Special requests / notes'),
    },
    async ({
      venueId,
      startsAt,
      partySize,
      durationMinutes,
      guestName,
      guestPhone,
      guestEmail,
      productId,
      staffId,
      staffName,
      specialRequests,
    }) => {
      guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('reservations:create', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      if (staffId && staffName) {
        return text({ ok: false, error: 'Usa staffId o staffName, no ambos.' })
      }

      let assignedStaffId: string | undefined
      if (staffId) {
        const member = await prisma.staffVenue.findFirst({
          where: { venueId, staffId, active: true, staff: { active: true } },
          select: { staffId: true, staff: { select: { firstName: true, lastName: true } } },
        })
        if (!member) {
          return text({ ok: false, error: 'Ese profesionista no es un miembro activo de este local.' })
        }
        assignedStaffId = member.staffId
      } else if (staffName) {
        const matches = await prisma.staffVenue.findMany({
          where: {
            venueId,
            active: true,
            staff: {
              active: true,
              ...personSearchWhere(staffName),
            },
          },
          select: { staffId: true, staff: { select: { firstName: true, lastName: true } } },
          take: 6,
        })
        const candidates = matches.map(match => ({
          staffId: match.staffId,
          name: `${match.staff.firstName} ${match.staff.lastName}`.trim(),
        }))
        if (candidates.length === 0) {
          return text({ ok: false, error: `No encontré un profesionista activo que coincida con "${staffName}" en este local.` })
        }
        if (candidates.length > 1) {
          return text({
            ok: false,
            ambiguous: true,
            error: `"${staffName}" coincide con varios profesionistas; usa un nombre más específico o staffId.`,
            candidates,
          })
        }
        assignedStaffId = candidates[0].staffId
      }

      // Venue-local aware parse: a naive "…T19:00:00" means 7pm AT THE VENUE, not 7pm UTC.
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const start = parseReservationDateTime(startsAt, tz)
      if (!start) {
        return text({
          ok: false,
          error: 'startsAt inválido. Usa ISO 8601 (ej. 2026-06-06T19:00:00); si no pones zona, se toma hora local del local.',
        })
      }
      let duration = durationMinutes ?? 90
      let staffAwareAppointment = false
      if (productId) {
        try {
          const [settings, product] = await Promise.all([
            getReservationSettings(venueId),
            prisma.product.findFirst({
              where: { id: productId, venueId, active: true },
              select: { type: true },
            }),
          ])
          if (product?.type === 'APPOINTMENTS_SERVICE') {
            const canonical = await resolveCanonicalAppointmentDuration(prisma, {
              venueId,
              productIds: [productId],
              settings,
            })
            duration = durationMinutes ?? canonical.canonicalBaseDurationMin
            staffAwareAppointment = isStaffAware(settings)
          }
        } catch (err) {
          return text(reservationToolError(err))
        }
      }
      const endsAt = new Date(start.getTime() + duration * 60_000)
      try {
        const reservation = await createReservation(
          venueId,
          {
            startsAt: start,
            endsAt,
            duration,
            partySize,
            guestName,
            guestPhone,
            guestEmail,
            productId,
            assignedStaffId,
            specialRequests,
          },
          { writeOrigin: 'MCP', ...(staffAwareAppointment && { windowSemantics: 'base' as const }) },
          scope.staffId,
        )
        const actualStaffId = reservation.assignedStaffId ?? assignedStaffId
        await auditMcpWrite(scope, {
          action: 'RESERVATION_CREATED',
          entity: 'Reservation',
          entityId: reservation.id,
          venueId,
          data: {
            confirmationCode: reservation.confirmationCode,
            startsAt: start.toISOString(),
            partySize,
            guestName,
            assignedStaffId: actualStaffId,
          },
        })
        return text({
          ok: true,
          reservation: {
            id: reservation.id,
            confirmationCode: reservation.confirmationCode,
            status: reservation.status,
            startsAt: start.toISOString(),
            partySize,
            ...(actualStaffId && { staffId: actualStaffId }),
          },
        })
      } catch (err) {
        return text(reservationToolError(err))
      }
    },
  )

  server.tool(
    'reservations',
    'Reservations across your venues (or one venue): when, party size, guest, status, confirmation code. Upcoming only by default, soonest first. Pass venueId to focus one venue; pass includePast to also see recent reservations that already started.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      includePast: z.boolean().default(false).describe('Include reservations that already started (default: only upcoming)'),
      limit: z.number().int().min(1).max(50).default(15).describe('Max reservations to return'),
    },
    async ({ venueId, includePast, limit }) => {
      // WHY: this list is multi-venue (venueId optional) and exposes guest names/phones. Mirror
      // daily_sales — single venue → hard-deny if the role lacks reservations:read; all-venues →
      // restrict to the venues where the caller actually holds it (never leak guest PII org-wide).
      const readable = venueId
        ? (guard.venueFilter(venueId), guard.requirePermission('reservations:read', venueId), [venueId])
        : scope.allowedVenueIds.filter(v => {
            const access = scope.perVenueAccess.get(v)
            return !!access && hasPermission(access, 'reservations:read')
          })
      // hz:e81bf885:D4 — mismo candado de plan que la API (checkFeatureAccess('RESERVATIONS')) y que sus vecinas: un local sin
      // el plan no recibe su lista; con todas las sucursales, sólo se leen las que lo traen (en lote, sin una consulta por local).
      if (venueId) {
        const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
        if (gate) return text({ ok: false, planRequired: true, error: gate })
      }
      const entitled = venueId || !readable.length ? readable : [...(await venuesWithFeatureAccess(readable, RESERVATIONS_GATE[0]))]
      if (readable.length && !entitled.length) {
        // Ola r6 (H): las sucursales que se leyeron (con una sola, el plan que la compra le vendería a ese negocio).
        return text({ ok: false, planRequired: true, error: await textoDePlanRequerido(...RESERVATIONS_GATE, venueId ?? readable) })
      }
      const excludedByPlan = readable.length - entitled.length
      const where = { venueId: { in: entitled } }
      const timeFilter = includePast ? {} : { startsAt: { gte: new Date() } }
      const reservations = await prisma.reservation.findMany({
        where: { ...where, ...timeFilter },
        select: {
          id: true,
          confirmationCode: true,
          status: true,
          startsAt: true,
          partySize: true,
          guestName: true,
          guestPhone: true,
          venue: { select: { name: true } },
        },
        orderBy: { startsAt: includePast ? 'desc' : 'asc' },
        take: limit,
      })
      return text({ count: reservations.length, upcoming: !includePast, reservations, ...(excludedByPlan ? { excludedByPlan } : {}) })
    },
  )

  server.tool(
    'reserved_tables',
    'Which tables of a venue you can access already have a reservation at an exact date/time: every active table with its number, area, capacity and `reserved` (true/false). Answers "¿qué mesas me quedan libres mañana a las 8?". IMPORTANT: `reservationsWithoutTable` counts parties booked for that time that nobody has assigned a table yet (online bookings arrive like that). They will need one too, so subtract them before saying how many tables are left. It does not include bookings for an appointment, class or event the venue offers. Pass venueId + startsAt; durationMinutes defaults to the venue reservation length. Only looks at reservations: for who is sitting right now use tables_status.',
    {
      venueId: z.string().describe('Venue whose tables to check (must be in your scope)'),
      startsAt: z
        .string()
        .min(1)
        .describe('Date/time to check, ISO 8601; without a zone it is the venue local time (e.g. 2026-06-06T19:00:00)'),
      durationMinutes: z.number().int().positive().max(1440).optional().describe('How long the table is needed, in minutes'),
    },
    async ({ venueId, startsAt, durationMinutes }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const start = parseReservationDateTime(startsAt, tz)
      if (!start) return text({ ok: false, error: 'startsAt inválido. Usa ISO 8601 (ej. 2026-06-06T19:00:00).' })
      const [{ tableIds, sinMesa }, mesas] = await Promise.all([
        mesasReservadas(venueId, { startsAt: start, duration: durationMinutes }),
        prisma.table.findMany({
          where: { ...where, active: true, isTabSlot: false },
          select: { id: true, number: true, capacity: true, area: { select: { name: true } } },
          orderBy: { number: 'asc' },
          take: 1000, // ningún salón llega a mil mesas
        }),
      ])
      const tables = mesas.map(m => ({
        number: m.number,
        area: m.area?.name ?? null,
        capacity: m.capacity,
        reserved: tableIds.includes(m.id),
      }))
      return text({
        startsAt: start.toISOString(),
        total: tables.length,
        notReserved: tables.filter(t => !t.reserved).length,
        reservationsWithoutTable: { count: sinMesa.reservas, people: sinMesa.personas },
        tables,
      })
    },
  )

  server.tool(
    'reschedule_reservation',
    'Move an APPOINTMENT reservation to a new date/time of the same service, and optionally make this one appointment longer or shorter (the price does not change). Identify it by confirmationCode (e.g. RES-PK6JHD) within a venue you can access. Re-validates availability (pacing, overlap) and notifies the customer (WhatsApp + email). Class reservations are not supported here — use change_reservation_class.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      newStartsAt: z.string().min(1).describe('New start time, ISO 8601 (e.g. 2026-06-15T16:00:00.000Z)'),
      newDurationMinutes: z
        .number()
        .int()
        .min(1)
        .max(1440)
        .optional()
        .describe('Only if they ask to make it longer or shorter: total minutes of this appointment. Omit to keep its current duration.'),
    },
    async ({ venueId, confirmationCode, newStartsAt, newDurationMinutes }) => {
      const where = guard.venueFilter(venueId) // throws if out of scope
      guard.requirePermission('reservations:update', venueId) // write gate (per-venue role) — no low-role rescheduling
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        select: { id: true, venueId: true, classSessionId: true, status: true },
      })
      if (!reservation) {
        return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      }
      if (reservation.classSessionId) {
        return text({ ok: false, error: 'Esta es una reserva de clase: cámbiala con change_reservation_class.' })
      }
      // Venue-local aware parse: a naive "…T16:00:00" means 4pm AT THE VENUE, not 4pm UTC.
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const parsed = parseReservationDateTime(newStartsAt, tz)
      if (!parsed) {
        return text({ ok: false, error: 'newStartsAt inválido. Usa ISO 8601, ej. 2026-06-15T16:00:00.000Z' })
      }
      try {
        const updated = await rescheduleAppointmentReservation({
          venueId: reservation.venueId,
          reservationId: reservation.id,
          newStartsAt: parsed,
          newDurationMin: newDurationMinutes,
          // Ops/MCP path: no hold → the service re-checks pacing inline (excl. self).
          rescheduledBy: scope.staffId,
          writeOrigin: 'MCP',
        })
        await auditMcpWrite(scope, {
          action: 'RESERVATION_RESCHEDULED',
          entity: 'Reservation',
          entityId: reservation.id,
          venueId: reservation.venueId,
          data: { confirmationCode, newStartsAt: parsed.toISOString(), newDurationMinutes },
        })
        return text({ ok: true, reservation: updated })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // hz:ea4f509b:D2: cambiar de clase = cancelar y reservar en un paso (como el botón «Cambiar a otra clase» del panel).
  server.tool(
    'change_reservation_class',
    'Change a CLASS reservation to another class (session) of the SAME service in a venue you can access, identified by confirmationCode. It cancels the old reservation and books a new one in ONE step: same customer and party size, the class credits it used come back in full and are used again on the new one (no late-cancel penalty), a paid deposit moves with it, and the customer gets a change notice (WhatsApp + email: old class → new class) with a NEW confirmation code and link. If the new class has no room, the seats are taken or the credits can no longer be used, NOTHING changes. If that reservation was already changed or cancelled by someone else, or the class moved to another time after the preview, NOTHING changes and you get RESERVATION_CHANGED (with the current reservation) or CLASS_TIME_CHANGED: look it up again. With a seat map, pass spotIds (one per person) or it keeps the old seats when they are free there. TWO STEPS: first call WITHOUT confirmationToken — it WRITES NOTHING and returns what would change plus a confirmationToken valid for 10 minutes; show it to the operator and, only with their yes, call again with the same venueId, confirmationCode, classSessionId and spotIds plus that confirmationToken. Pass reservations (TotalPass/Wellhub) are refused. This WRITES — requires reservations:update. Plan-gated feature (RESERVATIONS).',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      classSessionId: z.string().min(1).max(64).describe('The class session to change to (same service; see list_class_sessions)'),
      spotIds: z.array(z.string().min(1).max(64)).max(100).optional().describe('Seats in the new class, one per person (seat-map classes)'),
      confirmationToken: z
        .string()
        .max(2048)
        .optional()
        .describe(
          'Omit on the first call (preview). On the second call, the confirmationToken returned by the preview, with the same other arguments.',
        ),
    },
    async ({ venueId, confirmationCode, classSessionId, spotIds, confirmationToken }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('reservations:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        select: { id: true, venueId: true, status: true, classSessionId: true, startsAt: true, spotIds: true },
      })
      if (!reservation) return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      if (!reservation.classSessionId) {
        return text({ ok: false, error: 'Esta es una cita, no una clase: cámbiala de horario con reschedule_reservation.' })
      }
      const nueva = await prisma.classSession.findFirst({
        where: { id: classSessionId, venueId: reservation.venueId },
        select: { startsAt: true, product: { select: { name: true } } },
      })
      if (!nueva) return text({ ok: false, error: 'No encontré esa clase en ese venue.' })
      // La hora va en el token (Codex r3 #7): si alguien mueve esa clase entre la vista previa y el sí, el sí ya no vale.
      const binding = { venueId, confirmationCode, classSessionId, spotIds: spotIds ?? null, startsAt: nueva.startsAt.toISOString() }

      let guardando = false
      try {
        if (!confirmationToken?.trim()) {
          await exigirQueCambieDeClase(prisma, reservation.venueId, reservation, classSessionId)
          return text({
            ok: false,
            requiresConfirmation: true,
            preview: {
              from: reservation.startsAt,
              to: nueva.startsAt,
              className: nueva.product?.name ?? null,
              spotIds: spotIds ?? reservation.spotIds,
            },
            message:
              `Vas a cambiar la reserva ${confirmationCode} a la clase del ${nueva.startsAt.toISOString()}: se cancela la de ahora y se ` +
              'reserva la nueva en un solo paso, con las mismas personas; sus clases del paquete y su depósito pasan a la nueva sin multa, ' +
              'y el cliente recibe el aviso del cambio con un código nuevo. Si no cabe, no cambia nada. ' +
              `Confirma con el operador y, sólo con su sí, vuelve a llamar con los mismos datos más este confirmationToken (vale ${CONFIRMATION_TTL / 60} minutos).`,
            confirmationToken: issueConfirmation(scope, 'change_reservation_class', binding),
            expiresInSeconds: CONFIRMATION_TTL,
          })
        }
        // hz:ea4f509b:D2 (dirección B): la confirmación es la llave del cambio; repetir el sí con la misma es «listo».
        const llaveDelCambio = crypto.createHash('sha256').update(confirmationToken).digest('hex')
        // Codex r8 B#10 y r9 #6 (como Stripe): si ese sí ya se guardó (la respuesta se perdió), se repite aunque la clase haya cambiado
        // de hora o la confirmación ya haya vencido, pero sólo si se pide LO MISMO: la huella guardada con su llave (reserva, clase y
        // lugares) se compara aquí antes de contestar, y la hora es la que se vio entonces. Otro lugar u otra clase con el mismo sí →
        // CHANGE_KEY_REUSED. Un sí nuevo se valida con su confirmación.
        const yaGuardado = await prisma.reservation.findFirst({
          where: { venueId: reservation.venueId, changeRequestKey: llaveDelCambio },
          select: { id: true, changeRequestFingerprint: true },
        })
        const horaVista = yaGuardado ? horaDeLaHuella(yaGuardado.changeRequestFingerprint) : nueva.startsAt
        if (
          yaGuardado &&
          yaGuardado.changeRequestFingerprint !==
            huellaDelCambio({ reservationId: reservation.id, classSessionId, startsAt: horaVista, spotIds: spotIds ?? [] })
        ) {
          return text({
            ok: false,
            code: 'CHANGE_KEY_REUSED',
            error:
              'Esa confirmación ya se usó con otra clase o con otros lugares. Pide una vista previa nueva llamando sin confirmationToken.',
          })
        }
        if (!yaGuardado && !validConfirmation(confirmationToken, scope, 'change_reservation_class', binding)) {
          return text({
            ok: false,
            code: 'CLASS_CHANGE_CONFIRMATION_INVALID',
            error: `La confirmación venció (dura ${CONFIRMATION_TTL / 60} minutos) o no corresponde a estos datos. Pide una vista previa nueva llamando sin confirmationToken.`,
          })
        }
        // El servicio deja UNA entrada de bitácora con quién lo hizo, y aquí se le suma que vino del MCP (Codex r3 #8): repetir el sí
        // tras perder la respuesta no escribe otra.
        guardando = true
        const hecha = await rescheduleClassReservation({
          venueId: reservation.venueId,
          reservationId: reservation.id,
          newClassSessionId: classSessionId,
          newSpotIds: spotIds,
          rescheduledBy: scope.staffId,
          audiencia: 'PERSONAL',
          procedencia: await mcpProvenance(scope),
          // Codex r4 #5: la hora que vio el operador; si alguien mueve la clase antes del candado, no la cambia a otra hora.
          startsAtEsperado: horaVista ?? undefined,
          llaveDelCambio,
        })
        return text({
          ok: true,
          previousConfirmationCode: confirmationCode,
          reservation: {
            confirmationCode: hecha.confirmationCode,
            classSessionId: hecha.classSessionId,
            startsAt: hecha.startsAt,
            endsAt: hecha.endsAt,
            status: hecha.status,
            partySize: hecha.partySize,
            spotIds: hecha.spotIds,
          },
        })
      } catch (err) {
        // hz:ea4f509b:D2 (Codex r17 y r18): un error inesperado AL GUARDAR (Prisma venció el plazo en el COMMIT, se cayó la conexión) no
        // dice si quedó, y su texto interno puede afirmar que no. Antes de guardar, el error de siempre.
        if (guardando && !(err instanceof AppError && err.isOperational)) {
          return text({
            ok: false,
            code: 'OUTCOME_UNKNOWN',
            error: 'No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.',
          })
        }
        return text(reservationToolError(err))
      }
    },
  )

  // hz:02940462:D1: otro lugar en la MISMA clase (como «Cambiar lugar» del panel). Un paso: no avisa a nadie, no mueve dinero y se deshace igual.
  server.tool(
    'change_reservation_seat',
    'Move a CLASS reservation to other seat(s) of the SAME class when the class has a seat map (a machine broke, or the customer asks for another one). Same reservation: code, payment and pack credits do not change, and the customer is NOT notified. Identify it by confirmationCode and pass seats as the names shown on the map (e.g. ["9"]), one per person, plus version. Call it first without version: NOTHING changes and you get currentSeats, freeSeats and version. If the reservation changed since that version, NOTHING changes and you get RESERVATION_CHANGED: tell the operator before trying again. If a seat is taken or no longer on the map, NOTHING changes and you get the free ones in freeSeats. To move it to another class use change_reservation_class. This WRITES — requires reservations:update. Plan-gated feature (RESERVATIONS).',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      seats: z.array(z.string().trim().min(1).max(64)).min(1).max(100).describe('New seat names as shown on the map, one per person'),
      version: z
        .string()
        .max(64)
        .optional()
        .describe('The version this tool gave you when it read the reservation. Omit it to read it first'),
    },
    async ({ venueId, confirmationCode, seats, version }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('reservations:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        select: {
          id: true,
          venueId: true,
          classSessionId: true,
          spotIds: true,
          updatedAt: true,
          product: { select: { layoutConfig: true } },
        },
      })
      if (!reservation) return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      if (!reservation.classSessionId) return text({ ok: false, error: 'Esta es una cita, no una clase: no tiene lugar en un mapa.' })
      const mapa = [...lugaresDelMapa(reservation.product?.layoutConfig)]
      const nombres = (ids: string[]) => ids.map(id => mapa.find(([suyo]) => suyo === id)?.[1] ?? id)
      const libres = async () => {
        const otras = await prisma.reservation.findMany({
          where: { classSessionId: reservation.classSessionId, status: { in: OCCUPYING_STATUSES } },
          select: { spotIds: true },
          take: 500,
        })
        const ocupados = new Set(otras.flatMap(r => r.spotIds))
        return mapa.filter(([id]) => !ocupados.has(id)).map(([, nombre]) => nombre)
      }
      if (mapa.length === 0) return text({ ok: false, code: 'CLASS_WITHOUT_MAP', error: 'Esa clase no tiene mapa de lugares.' })
      // Dos lugares con el mismo nombre no se adivinan.
      const elegidos = seats.map(nombre => mapa.filter(([, suyo]) => suyo.toLowerCase() === nombre.toLowerCase()))
      const mal = seats.filter((_, i) => elegidos[i].length !== 1)
      if (mal.length > 0) {
        return text({
          ok: false,
          code: 'SEAT_NOT_FOUND',
          error: `No hay un solo lugar con ese nombre en el mapa: ${mal.join(', ')}.`,
          freeSeats: await libres(),
        })
      }
      const spotIds = elegidos.map(([[id]]) => id)
      // El asistente repite la llamada si se le pierde la respuesta: sin la versión que leyó, desharía lo que otra persona corrigió después,
      // aunque la haya regresado al lugar de antes (Codex r1 #2, r2 #1). Si ya está en los lugares pedidos, el servicio contesta «listo».
      const deAhora = reservation.updatedAt.toISOString()
      if ([...reservation.spotIds].sort().join('|') !== [...spotIds].sort().join('|') && version !== deAhora) {
        return text({
          ok: false,
          code: version ? 'RESERVATION_CHANGED' : 'VERSION_REQUIRED',
          error: version
            ? 'La reserva cambió desde que la leíste. No se cambió nada: revisa el lugar de ahora.'
            : 'No se cambió nada: vuelve a llamar con version.',
          currentSeats: nombres(reservation.spotIds),
          version: deAhora,
          freeSeats: await libres(),
        })
      }
      try {
        const hecho = await cambiarLugarEnLaClase({
          venueId: reservation.venueId,
          reservationId: reservation.id,
          spotIds,
          previousSpotIds: reservation.spotIds,
          staffId: scope.staffId,
          procedencia: await mcpProvenance(scope),
        })
        return text({ ok: true, confirmationCode, previousSeats: nombres(hecho.previousSpotIds), seats: nombres(hecho.spotIds) })
      } catch (err) {
        const deSiempre = reservationToolError(err)
        return text((err as { code?: string }).code === 'SPOTS_TAKEN' ? { ...deSiempre, freeSeats: await libres() } : deSiempre)
      }
    },
  )

  server.tool(
    'cancel_reservation',
    'Cancel a reservation in a venue you can access. Identify it by confirmationCode (e.g. RES-PK6JHD); optionally pass a reason. If the customer already paid a deposit online, the preview says in plain words what happens to that money. When a person has to decide it, it answers needsDepositAnswer with the options that apply and cancels NOTHING: ask the operator which one is true, never guess it, and call again with deposit. If the booking was already cancelled and nobody has decided that money yet, it asks the same and deposit only decides the money: nothing is cancelled again. This WRITES — it cancels the booking (the service handles status transition + notifications); requires reservations:cancel.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      reason: z.string().optional().describe('Optional cancellation reason'),
      deposit: z
        .enum(['refund', 'keep', 'settled'])
        .optional()
        .describe(
          'What happens to the deposit they already paid online, as told by the operator: refund = back to their card, keep = the business keeps it, settled = they did come and the register already deducted it (only once the appointment has started). Send it only when needsDepositAnswer asked for it',
        ),
      expectedStartsAt: horaQueSeLeEnseno,
      confirm: z.boolean().optional().describe('Required to actually cancel; without it you get a preview of what will be cancelled'),
    },
    async ({ venueId, confirmationCode, reason, deposit, expectedStartsAt, confirm }) => {
      const where = guard.venueFilter(venueId) // throws if out of scope
      guard.requirePermission('reservations:cancel', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        include: {
          ...PARA_NOMBRARLA,
          aggregatorBooking: { select: { id: true } },
        },
      })
      if (!reservation) {
        return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      }
      // hz:ea4f509b:D2 (Codex r4 #1): el código es de la reserva de antes de un cambio de clase: se dice cuál es la de hoy.
      if (reservation.changedToReservationId) {
        return text(reservationToolError(await reservaCambiada(reservation.venueId, reservation.id)))
      }
      // hz:0e9fdf20:D4: qué pasa con lo que ya pagó se dice antes de cancelar. Si alguien lo tiene que decidir, se pregunta y no se cancela.
      const decision = await depositDecisionDe(reservation)
      const yaEstaba = reservation.status === 'CANCELLED'
      // hz:ea4f509b:D2 (Codex r5 #4, founder 7-dic «como D1»): repetir la cancelación tras perder la respuesta es «listo». Si su dinero
      // quedó sin decidir, todavía falta eso: se pregunta, y la respuesta se aplica sin cancelar otra vez.
      if (yaEstaba && !decision) return text(await yaCancelada(confirmationCode, reservation))
      // Ya llegó, ya terminó o no se presentó: no se pide un «sí» para algo que se va a rechazar.
      if (!yaEstaba && !['PENDING', 'CONFIRMED'].includes(reservation.status))
        return text({
          ok: false,
          code: 'RESERVATION_INVALID_TRANSITION',
          details: { status: reservation.status },
          error: `No se puede cancelar: ${laCitaEsta(reservation.status)}.`,
        })
      /** El error de la cancelación. Sin depósito, el de «cambió de hora» hablaría de un dinero que no hay. */
      const noSeCancelo = (err: unknown) => {
        const error = reservationToolError(err)
        if (!deposit && error.code === 'APPOINTMENT_TIME_CHANGED')
          error.error = 'La cita cambió de hora y no se canceló. Revisa su hora nueva y confirma otra vez.'
        return text(error)
      }
      // hz:9bf53679:D3 (Codex r3 #2 y #4): antes que lo demás. Con otra hora, las opciones y la vista previa ya son de otra cita, y el
      // catálogo firmaría la nueva en lugar de la que se vio. Se vuelve a mirar al escribir, con la fila tomada.
      try {
        revisarHoraVista(reservation, laHoraVista(expectedStartsAt, reservation))
      } catch (err) {
        return noSeCancelo(err)
      }
      const lasQueHay = (yaEstaba ? decision?.options : decision?.cancelOptions) ?? []
      const options: RespuestaDelDeposito[] =
        decision?.onCancel === 'REFUND' ? ['refund'] : lasQueHay.map(o => o.toLowerCase() as RespuestaDelDeposito)
      if (deposit && !options.includes(deposit)) {
        const cuales = options.length
          ? `hoy sólo se puede contestar ${options.join(' o ')}`
          : 'no hay nada que decidir; vuelve a llamar sin deposit'
        return text({ ok: false, code: 'DEPOSIT_OPTION_NOT_AVAILABLE', options, error: `Sobre lo que pagó en línea, ${cuales}.` })
      }
      // hz:0e9fdf20:D24: lo que dejó en la caja no se decide al cancelar (`cancelOptions` vacías): se cancela y queda por decidir.
      const enLaCaja = !yaEstaba && !!reservation.depositPaidWith
      if (!deposit && !enLaCaja && (yaEstaba || decision?.onCancel === 'ASK')) {
        const yaEmpezo = !yaEstaba && reservation.startsAt <= new Date()
        return text(preguntaPorSuDeposito(reservation, options, yaEmpezo ? textoPrimeroDi(reservation) : undefined))
      }
      const ahora = new Date()
      const conSuDinero = decision && !enLaCaja && (deposit || decision.onCancel) ? (deposit ?? 'refund') : null
      const paquetes = yaEstaba ? [] : await clasesAlCancelar(reservation, scope.staffId, ahora)
      const tz = reservation.venue.timezone
      const cual = await laReserva(reservation)
      const porPagar = !yaEstaba && reservation.depositStatus === 'PENDING' && reservation.depositAmount
      const message = [
        yaEstaba ? `Ya está cancelada ${cual}; sólo falta su dinero.` : `Se cancela ${cual}.`,
        ...paquetes.map(p => loDeSuPaquete(p, tz)),
        conSuDinero && alCancelar(conSuDinero, enPesos(decision!.amount)),
        porPagar && `La liga para pagar sus ${enPesos(porPagar)} de ${palabraDelDeposito(reservation)} deja de servir.`,
        !yaEstaba && reason && `Se anota: «${reason}».`,
        reservation.aggregatorBooking
          ? 'Vino de un pase (TotalPass o Wellhub): después también se cancela ahí, y el pase le avisa.'
          : comoSeLeAvisa(reservation, conSuDinero, yaEstaba),
      ]
        .filter(Boolean)
        .join(' ')
      // La hora ya se revisó arriba. Con todo lo que se dijo: si pagó, cambió de estado, o lo que regresa a su paquete ya es otra cosa, se
      // vuelve a enseñar (hz:39ee10e9:D4, Codex r12 #2; D9).
      const otro = cayoEnOtro([reservation.id, reservation.status, message])
      if (otro) return otro
      // Confirm-gate (M3): cancelling notifies the customer immediately and can move their deposit —
      // hard to reverse once the notification goes out. Preview first.
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { confirmationCode, currentStatus: reservation.status, reason: reason ?? null },
          expectedStartsAt: reservation.startsAt,
          message,
        })
      }
      try {
        const updated = await cancelReservation(reservation.venueId, reservation.id, scope.staffId, reason, {
          deposit: deposit && DEPOSITO[deposit],
          startsAtVisto: laHoraVista(expectedStartsAt, reservation),
          // Lo decidido deja su propia bitácora en el servicio; si ya estaba cancelada, es la única.
          procedencia: deposit && (await mcpProvenance(scope)),
          // El plazo se mide con el instante con que se calculó lo que regresa.
          decididaEn: ahora,
          clasesVistas: paquetes.reduce((n, p) => n + p.regresan, 0),
        })
        if (updated.yaEstabaCancelada) return text(await yaCancelada(confirmationCode, updated))
        await auditMcpWrite(scope, {
          action: 'RESERVATION_CANCELLED',
          entity: 'Reservation',
          entityId: reservation.id,
          venueId: reservation.venueId,
          data: { confirmationCode, reason, deposit },
        })
        for (const p of paquetes.filter(p => p.cambiaDeVigencia))
          p.vence =
            (await prisma.creditPackPurchase.findUnique({ where: { id: p.compraId }, select: { expiresAt: true } }))?.expiresAt ?? null
        // Lo de su dinero, como quedó: también si lo contestado dejó de aplicar mientras se escribía (se canceló igual y sigue sin decidir).
        const quedo = [
          `La reserva ${confirmationCode} de ${deQuienEs(reservation)} quedó cancelada.`,
          ...paquetes.map(p => loDeSuPaquete(p, tz, true)),
          await comoQuedoSuDeposito(updated),
          reservation.aggregatorBooking
            ? 'En su pase (TotalPass o Wellhub) se cancela aparte: aquí no se confirma que ya haya quedado.'
            : comoSeLeAvisa(reservation, conSuDinero, yaEstaba, true),
        ]
        return text({ ok: true, reservation: updated, message: quedo.filter(Boolean).join(' ') })
      } catch (err) {
        if ((err as { code?: string })?.code === LO_VISTO_CAMBIO) return text(YA_CAMBIO)
        return noSeCancelo(err)
      }
    },
  )

  server.tool(
    'set_reservation_status',
    'Advance a reservation through its lifecycle in a venue you can access: confirm it, check it in (guest arrived/seated), complete it, or mark a no-show. Identify it by confirmationCode (e.g. RES-PK6JHD). This WRITES — it changes the reservation status (the service validates the transition + handles notifications); requires reservations:update. Marking a no-show never decides by itself what happens to a deposit already paid online: it answers needsDepositAnswer and marks NOTHING until the operator says it (deposit; deciding it also requires reservations:cancel). Without that permission the no-show is marked, the deposit stays undecided and the answer says so. It can be decided afterwards on the reservation page of the dashboard, or by calling this again with no_show and deposit. To cancel, use cancel_reservation instead.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      status: z
        .enum(['confirmed', 'checked_in', 'completed', 'no_show'])
        .describe("New status: 'confirmed', 'checked_in' (guest arrived/seated), 'completed' (service delivered), or 'no_show'"),
      deposit: z
        .enum(['refund', 'keep'])
        .optional()
        .describe(
          'Only with status no_show: what happens to the deposit they already paid online, as told by the operator. refund = back to their card, keep = the business keeps it. Send it only when needsDepositAnswer asked for it',
        ),
      expectedStartsAt: horaQueSeLeEnseno,
    },
    async ({ venueId, confirmationCode, status, deposit, expectedStartsAt }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('reservations:update', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      if (deposit && status !== 'no_show') return text({ ok: false, error: 'deposit sólo va con status no_show. No se cambió nada.' })
      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        include: { customer: { select: { firstName: true } }, venue: { select: { timezone: true } } },
      })
      if (!reservation) {
        return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      }
      try {
        // The connected staff signs the change (statusLog and Bitácora); the service validates the
        // transition and throws on an illegal one.
        let updated
        let suDinero = ''
        let decidido: 'refund' | 'keep' | undefined
        switch (status) {
          case 'confirmed':
            updated = await confirmReservation(reservation.venueId, reservation.id, scope.staffId)
            break
          case 'checked_in':
            // Fase 0.C: el actor es el staff dueño de la conexión MCP (HUMAN), source=MCP
            // (sin ventana de horario). Abre la orden TPV como COUNTER; respuesta plana.
            updated = await checkInReservationAndOpenOrder({
              reservationId: reservation.id,
              venueId: reservation.venueId,
              actor: { type: 'HUMAN', staffId: scope.staffId },
              source: 'MCP',
              now: new Date(),
            })
            break
          case 'completed':
            updated = await completeReservation(reservation.venueId, reservation.id, scope.staffId)
            break
          case 'no_show': {
            // hz:0e9fdf20:D4: marcarla no decide sobre lo que ya pagó. Decidirlo pide el permiso de cancelar citas, como en el panel: sin
            // él, se marca y queda por decidir.
            const decide = (!!deposit || reservation.depositStatus === 'PAID') && guard.tienePermiso('reservations:cancel', venueId)
            const decision = decide && !deposit ? await depositDecisionDe(reservation) : null
            const lasQueHay = (reservation.status === 'NO_SHOW' ? decision?.options : decision?.noShowOptions) ?? []
            const options = (['refund', 'keep'] as const).filter(o => lasQueHay.some(hay => hay === DEPOSITO[o]))
            if (options.length) return text(preguntaPorSuDeposito(reservation, options))
            if (decide) decidido = deposit
            // Lo pide una persona: no es el no-show automático (sólo ése espera a una visita de pase pendiente).
            const marcada = await markNoShow(reservation.venueId, reservation.id, scope.staffId, {
              deposit: decidido && DEPOSITO[decidido],
              startsAtVisto: deposit && laHoraVista(expectedStartsAt, reservation),
              procedencia: decidido && (await mcpProvenance(scope)),
            })
            updated = marcada
            const seHizo = deposit === 'refund' ? marcada.refundStatus != null : marcada.depositStatus === 'FORFEITED'
            suDinero = await loQueFalta(marcada, decide)
            if (!suDinero && deposit && !seHizo)
              suDinero =
                'Con su dinero no se hizo lo que pediste: no tenía nada por decidir o ya se había decidido otra cosa. Revísalo en la ficha de la cita.'
            break
          }
        }
        await auditMcpWrite(scope, {
          action: `RESERVATION_${status.toUpperCase()}`,
          entity: 'Reservation',
          entityId: reservation.id,
          venueId: reservation.venueId,
          data: { confirmationCode, from: reservation.status, to: status, deposit: decidido },
        })
        return text({ ok: true, reservation: updated, ...(suDinero ? { message: `Quedó como «No se presentó». ${suDinero}` } : {}) })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // D16 — deshacer un check-in. Existe porque el kiosco es autoservicio y alguien va a tocar
  // el nombre de al lado: sin esto, CHECKED_IN es una puerta de un solo sentido.
  // Cancela la cuenta que abrió la llegada, así que va en DOS pasos; el token va atado a ESA llegada: si mientras tanto se deshizo y volvió
  // a llegar, no borra la nueva (hz:nube0000:na59c6c6, Codex código r1 #5).
  server.tool(
    'undo_check_in',
    'Undo a check-in that was recorded by mistake in a venue you can access (e.g. someone tapped the wrong name on the self-service kiosk). Identify the reservation by confirmationCode. It works in TWO STEPS: first call WITHOUT confirmationToken — it WRITES NOTHING and returns the arrival that would be undone and the order that would be cancelled, plus a confirmationToken valid for 10 minutes; show it to the operator and, ONLY with their yes, call again with the SAME venueId, confirmationCode and reason plus that confirmationToken. It returns the reservation to the status it had BEFORE the check-in, per its own status log, and cancels the unpaid order that check-in opened. It REFUSES while that order holds a payment, no longer holds exactly what was booked, or was split or merged with another order. Never suggest refunding or cancelling that order just to undo the arrival: it may hold another customer’s items. If the check-in earned a stamp-card stamp, that stamp is removed with the same rule as a refund. Refused while a reward that would lose that stamp is applied to an unpaid order. Also refused for reservations that came from a pass (TotalPass/Wellhub) and when the venue cancelled the class. This WRITES — requires reservations:update, plus orders:cancel-unpaid when someone else recorded that check-in and its order is still unpaid.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      reason: z.string().max(280).optional().describe('Why it is being undone — stored in the reservation status log and the activity log'),
      confirmationToken: z
        .string()
        .max(2048)
        .optional()
        .describe(
          'Omit on the first call (preview). On the second call, the confirmationToken returned by the preview, with the same other arguments.',
        ),
    },
    async ({ venueId, confirmationCode, reason, confirmationToken }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('reservations:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        include: PARA_NOMBRARLA,
      })
      if (!reservation) {
        return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      }
      const llegada = { venueId: reservation.venueId, reservationId: reservation.id, staffId: scope.staffId }
      const sinPermisoDeCancelar = !guard.tienePermiso('orders:cancel-unpaid', venueId)
      if (sinPermisoDeCancelar && (await deshacerCancelaCuentaAjena(llegada))) {
        return text({
          ok: false,
          error:
            'Esta llegada la marcó otra persona y su cuenta sigue por cobrar: para deshacerla hace falta también el permiso de cancelar cuentas sin cobrar (orders:cancel-unpaid).',
        })
      }

      try {
        const cleanReason = reason?.trim() || undefined
        // Ya no está «Llegó»: no hay nada que confirmar, el servicio contesta «ya estaba deshecha» o por qué no se puede.
        const llego = reservation.status === 'CHECKED_IN'
        const cuenta = llego ? await cuentaQueAbrioLaLlegada(prisma, llegada) : null
        const cmd: UndoCheckInCommand = {
          reservationId: reservation.id,
          venueId: reservation.venueId,
          actor: { type: 'HUMAN', staffId: scope.staffId },
          source: 'MCP',
          now: new Date(),
          reason: cleanReason,
          // Leída sin llegada: una que se marque en este instante no es la que se pidió deshacer (Codex código r2 #4).
          llegadaVista: llego ? (reservation.checkedInAt ?? undefined) : new Date(0),
          cuentaVista: llego ? (cuenta?.id ?? null) : undefined,
          sinPermisoDeCancelar,
        }
        // Lo mismo que va a guardar, o por qué se niega: nunca se pide un «sí» para algo que se va a rechazar.
        const vaADeshacer = llego ? await ensayarDeshacerLlegada(cmd) : null
        if (vaADeshacer) {
          const cual = await laReserva(reservation)
          const message = [
            `Se deshace la llegada de ${cual}. Queda otra vez «${vaADeshacer.queda === 'PENDING' ? 'Pendiente' : 'Confirmada'}».`,
            ...loDeshecho(vaADeshacer, reservation),
            ...(cleanReason ? [`Se anota: «${cleanReason}».`] : []),
          ].join(' ')
          const binding = {
            ...{
              venueId,
              confirmationCode,
              reason: cleanReason ?? null,
              checkedInAt: reservation.checkedInAt,
              orderId: cuenta?.id ?? null,
            },
            visto: operationHash([message, vaADeshacer]),
          }
          if (!confirmationToken?.trim()) {
            const marcada =
              reservation.checkedInAt && formatInTimeZone(reservation.checkedInAt, reservation.venue.timezone, 'yyyy-MM-dd HH:mm')
            return text({
              ok: false,
              requiresConfirmation: true,
              preview: {
                confirmationCode,
                checkedInAtLocal: marcada,
                order: cuenta && { orderNumber: cuenta.orderNumber, total: Number(cuenta.total), paymentStatus: cuenta.paymentStatus },
              },
              message,
              confirmationToken: issueConfirmation(scope, 'undo_check_in', binding),
              expiresInSeconds: CONFIRMATION_TTL,
            })
          }
          if (!validConfirmation(confirmationToken, scope, 'undo_check_in', binding)) {
            return text({
              ok: false,
              code: 'CHECK_IN_UNDO_CONFIRMATION_INVALID',
              error: `La confirmación venció (dura ${CONFIRMATION_TTL / 60} minutos) o ya no corresponde: cambió la llegada, su cuenta, la reserva o el motivo. Pide una vista previa nueva llamando sin confirmationToken y confírmala tal cual.`,
            })
          }
        }

        const { deshecho, ...result } = await deshacerLlegada({ ...cmd, visto: operationHash(vaADeshacer) })
        await auditMcpWrite(scope, {
          action: 'RESERVATION_CHECK_IN_UNDONE',
          entity: 'Reservation',
          entityId: reservation.id,
          venueId: reservation.venueId,
          data: { confirmationCode, outcome: result.outcome, reason: cleanReason ?? null },
        })
        return text({
          ok: true,
          outcome: result.outcome,
          reservation: result.reservation,
          cancelledOrder: result.cancelledOrder,
          message: deshecho
            ? [
                `Se deshizo la llegada de ${deQuienEs(reservation)}: su reserva ${confirmationCode} quedó otra vez «${deshecho.queda === 'PENDING' ? 'Pendiente' : 'Confirmada'}».`,
                ...loDeshecho(deshecho, reservation, true),
              ].join(' ')
            : `La llegada de la reserva ${confirmationCode} ya estaba deshecha: no se cambió nada.`,
        })
      } catch (err) {
        if ((err as { code?: string })?.code === LO_VISTO_CAMBIO) return text(YA_CAMBIO)
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // D4 — «Sí llegó»: deshacer un «No asistió». Escribe sobre paquete, multa y depósito, así que va en DOS pasos con el
  // token de confirmation.ts atado a {local, código, motivo}. Sólo en el modo libre (`/mcp`): no está en el catálogo certificado.
  server.tool(
    'undo_no_show',
    'Undo a «No asistió» (no-show) that was recorded by mistake — the guest DID attend — in a venue you can access. Identify the reservation by confirmationCode. It works in TWO STEPS: first call WITHOUT confirmationToken — it WRITES NOTHING and returns exactly what would be reverted (the class credit that was given back is taken again, a no-show fee that was only noted is cleared, a forfeited deposit goes back to paid, and any pending item left for a person) plus a confirmationToken valid for 10 minutes; show it to the operator and, ONLY with their yes, call again with the SAME venueId, confirmationCode and reason plus that confirmationToken. The reservation ends as CHECKED_IN. The marked arrival follows the stamp-card rules of any check-in (see loyalty_status). If the guest had already paid a deposit online (while booking, or because the staff asked for it), their order is opened with it applied (orderId). It NEVER refunds money to a card: a fee already charged to the card, or a class that cannot be taken again, is left as a pending item for a person. It refuses reservations that came from a pass (TotalPass/Wellhub), reservations that are not NO_SHOW, and reservations of a class the venue cancelled. This WRITES — requires reservations:update. Plan-gated feature (RESERVATIONS): the plan that includes it comes from the current plan offer.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('Reservation confirmation code, e.g. RES-PK6JHD'),
      reason: z.string().max(280).optional().describe('Why it is being undone — stored in the reservation status log and the activity log'),
      confirmationToken: z
        .string()
        .max(2048)
        .optional()
        .describe(
          'Omit on the first call (preview). On the second call, the confirmationToken returned by the preview, with the same other arguments.',
        ),
    },
    async ({ venueId, confirmationCode, reason, confirmationToken }) => {
      const where = guard.venueFilter(venueId)
      guard.requirePermission('reservations:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const reservation = await prisma.reservation.findFirst({ where: { ...where, confirmationCode }, include: PARA_NOMBRARLA })
      if (!reservation) {
        return text({ ok: false, error: `No encontré la reservación ${confirmationCode} en ese venue.` })
      }

      // El motivo se normaliza ANTES de atar el token: así el espacio de más no invalida una confirmación legítima.
      const cleanReason = reason?.trim() || undefined
      const quien = {
        reservationId: reservation.id,
        venueId: reservation.venueId,
        actor: { type: 'HUMAN' as const, staffId: scope.staffId },
        source: 'MCP' as const,
      }

      try {
        // Lo mismo que va a guardar, o por qué se niega. Ya no está «No se presentó»: no hay nada que confirmar, y el servicio contesta que
        // ya estaba corregida o por qué no se puede.
        const cmd = { ...quien, now: new Date(), reason: cleanReason }
        const va = reservation.status === 'NO_SHOW' ? await ensayarSiLlego(cmd) : null
        if (va) {
          const { cuenta, sello } = va.despues
          const message = [
            `Se corrige el «No se presentó» de ${await laReserva(reservation)}. Queda como «Llegó», con la hora en que lo confirmes.`,
            ...loCorregido(va.corregido, reservation.venue.timezone, !!cuenta || sello),
            ...(cuenta
              ? [
                  `Después se abre su cuenta con los ${mxn(cuenta.pagado)} que ya pagó ${comoLoPago(reservation)}: hoy es de ${comoQuedaSuCuenta(cuenta.total, cuenta.total - cuenta.pagado)}.`,
                ]
              : []),
            ...(sello ? [LE_TOCA_SU_SELLO, await conEseSello(venueId, reservation.customerId!)] : []),
            ...(va.corregido.plan.pending.length > 0 ? [SE_AVISA_LO_PENDIENTE] : []),
            ...(cleanReason ? [`Se anota: «${cleanReason}».`] : []),
          ].join(' ')
          // Lo que se corrige y lo que paga su cuenta; no lo que sólo es de hoy (el total de su cuenta, cómo va su tarjeta): Codex existencias r1 H13.
          const visto = operationHash([reservation.startsAt, va.corregido, cuenta?.pagado ?? null, sello])
          const binding = { venueId, confirmationCode, reason: cleanReason ?? null, visto }
          if (!confirmationToken?.trim()) {
            return text({
              ok: false,
              requiresConfirmation: true,
              preview: va.corregido.plan,
              message,
              confirmationToken: issueConfirmation(scope, 'undo_no_show', binding),
              expiresInSeconds: CONFIRMATION_TTL,
            })
          }
          if (!validConfirmation(confirmationToken, scope, 'undo_no_show', binding)) {
            return text({
              ok: false,
              code: 'NO_SHOW_UNDO_CONFIRMATION_INVALID',
              error: `La confirmación venció (dura ${CONFIRMATION_TTL / 60} minutos) o ya no corresponde: cambió la reserva, su paquete, su cuenta o el motivo. Pide una vista previa nueva llamando sin confirmationToken y confírmala tal cual.`,
            })
          }
        }

        // 🔴 Transacción normal (READ COMMITTED), nunca serializable: undoNoShow lee lo que markNoShow ya confirmó.
        const result = await prisma.$transaction(tx => undoNoShow(tx, { ...cmd, visto: operationHash(va?.corregido ?? null) }))
        if (result.outcome === 'UNDONE') {
          void afterNoShowCorrection(result.correction.id) // después del commit y sin esperarlo; nunca lanza
          await auditMcpWrite(scope, {
            action: 'RESERVATION_NO_SHOW_UNDONE',
            entity: 'Reservation',
            entityId: reservation.id,
            venueId: reservation.venueId,
            data: { confirmationCode, outcome: result.outcome, reason: cleanReason ?? null, pending: result.correction.pending },
          })
        }
        const pending = result.correction.pending
        const cuenta = await abrirCuentaDelAnticipo(quien, result)
        const suCuenta = await suCuentaAlLlegar(reservation, cuenta)
        const { corregido } = result
        return text({
          ok: true,
          outcome: result.outcome,
          plan: result.plan,
          pending,
          ...cuenta,
          message: !corregido
            ? `La reserva ${confirmationCode} ya estaba corregida a «Llegó»: no se corrigió otra vez.${suCuenta}`
            : [
                `Listo: la reserva ${confirmationCode} de ${deQuienEs(reservation)} quedó como «Llegó».`,
                ...loCorregido(corregido, reservation.venue.timezone, !!suCuenta || !!va?.despues.sello, true),
                ...(suCuenta ? [suCuenta.trim()] : []),
                ...(va?.despues.sello ? [LE_TOCA_SU_SELLO] : []),
                ...(pending.length > 0 ? [saleAparte('El aviso a los encargados del negocio')] : []),
              ].join(' '),
        })
      } catch (err) {
        if ((err as { code?: string })?.code === LO_VISTO_CAMBIO) return text(YA_CAMBIO)
        return text(reservationToolError(err))
      }
    },
  )

  server.tool(
    'reservation_detail',
    'Full detail of ONE reservation in a venue you can access, by its confirmation code: status, when (start/end), party size, guest (name/phone/email), the table or the ALL services booked (multi-service appointments return the full `services` list with per-service duration + price, not just the lead one) plus any picked add-on `modifiers`, deposit (amount, status, paid-at), check-in / no-show timestamps, how the arrival was proven (checkInMethod: QR = with her own phone, PHONE = typed her phone at the kiosk, STAFF = marked by hand with checkedInBy, KIOSK_CODE = typed the 2-digit code sent to her WhatsApp/email, KIOSK_LIST, PASS), special requests and internal notes. The drill-down after the reservations list. Answers "dame los detalles de la reserva ABC123". Does NOT expose payment-processor references. Pass venueId + confirmationCode.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('The reservation confirmation code'),
    },
    async ({ venueId, confirmationCode }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId) // WHY: mirror the dashboard's reservations:read gate — detail exposes guest email/phone + internal notes
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier (hz:e81bf885:D4)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const r = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        select: {
          id: true,
          confirmationCode: true,
          status: true,
          startsAt: true,
          endsAt: true,
          partySize: true,
          guestName: true,
          guestPhone: true,
          guestEmail: true,
          specialRequests: true,
          internalNotes: true,
          depositAmount: true,
          depositStatus: true,
          depositPaidAt: true,
          depositRequestedAt: true,
          refundStatus: true,
          cobroAceptado: true,
          checkedInAt: true,
          checkInMethod: true,
          checkedInBy: { select: { firstName: true, lastName: true } },
          noShowAt: true,
          classTimeChangedAt: true,
          createdAt: true,
          table: { select: { number: true } },
          productId: true,
          productIds: true,
          product: { select: { id: true, name: true } },
          modifiers: {
            select: { productId: true, name: true, quantity: true, price: true },
            orderBy: { createdAt: 'asc' },
          },
        },
      })
      if (!r) return text({ found: false, error: `No encontré una reserva con código "${confirmationCode}" en este local.` })
      // Multi-service appointments store the full ordered list in productIds
      // (scalar text[] — not a relation), so resolve the names here. Without
      // this only the lead `product` showed and extra services vanished.
      const serviceIds = r.productIds?.length ? r.productIds : r.productId ? [r.productId] : []
      const serviceProducts = serviceIds.length
        ? await prisma.product.findMany({
            where: { id: { in: serviceIds } },
            select: { id: true, name: true, price: true, duration: true },
          })
        : []
      const svcById = new Map(serviceProducts.map(p => [p.id, p]))
      // hz:0e9fdf20:D8: el precio que va a cobrar la llegada, igual que la ficha del panel; no el del catálogo de hoy.
      const precios = serviceProducts.length ? (await cuentaPrevista(prisma, { venueId, reservationId: r.id }))?.precios : undefined
      const services = serviceIds
        .map(id => svcById.get(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p))
        .map(p => ({ name: p.name, price: Number(precios?.get(p.id) ?? p.price), durationMin: p.duration ?? null }))
      return text({
        found: true,
        reservation: {
          confirmationCode: r.confirmationCode,
          status: r.status,
          startsAt: r.startsAt.toISOString(),
          endsAt: r.endsAt.toISOString(),
          partySize: r.partySize,
          guest: { name: r.guestName, phone: r.guestPhone, email: r.guestEmail },
          table: r.table?.number ?? null,
          service: r.product?.name ?? null, // booked lead service (kept for back-compat)
          services, // full ordered list for multi-service appointments
          modifiers: (r.modifiers ?? []).map(m => ({ name: m.name, productId: m.productId, quantity: m.quantity, price: Number(m.price) })),
          deposit:
            r.depositAmount != null
              ? { amount: Number(r.depositAmount), status: r.depositStatus, paidAt: r.depositPaidAt?.toISOString() ?? null }
              : null,
          // Lo que el cliente aceptó pagar en la cita al reservar en línea (pesos); null si no aplica o si el personal la cambió.
          amountDueAtAppointment: enLaCitaAceptado(r.cobroAceptado, r.status, r),
          checkedInAt: r.checkedInAt?.toISOString() ?? null,
          // Asistencia verificada (16-nov): cómo se demostró la llegada. QR = con su celular · PHONE = tecleó su teléfono en el
          // kiosco · STAFF = a mano (checkedInBy) · KIOSK_CODE = tecleó el código de 2 dígitos que le llegó · KIOSK_LIST = lista de una app vieja · PASS = pase · null = antes de esa fecha.
          checkInMethod: r.checkInMethod ?? null,
          checkedInBy: r.checkedInBy ? [r.checkedInBy.firstName, r.checkedInBy.lastName].filter(Boolean).join(' ') : null,
          noShowAt: r.noShowAt?.toISOString() ?? null,
          // hz:6ecaa6e1:D2: cuándo el negocio cambió la hora de su clase ya reservada; mientras exista, cancelarla no le cuesta a
          // la clienta (créditos y depósito) hasta que empiece. null = nunca.
          classTimeChangedAt: r.classTimeChangedAt?.toISOString() ?? null,
          specialRequests: r.specialRequests,
          internalNotes: r.internalNotes,
          createdAt: r.createdAt.toISOString(),
        },
      })
    },
  )

  server.tool(
    'update_reservation',
    'Edit the editable details of a PENDING or CONFIRMED reservation in a venue you can access, by confirmation code: party size, guest contact (name/phone/email), the assigned professional, special requests, and internal notes. Capacity is re-checked when party size changes. Once the client has arrived (CHECKED_IN or COMPLETED), only the assigned professional can change, sent alone (staffId and nothing else), to record who really attended: while its check is unpaid, the check moves to that person too, so a commission paid to whoever attended will be theirs when it is charged; the commission of what was already paid does not change. To change the TIME use reschedule_reservation; to cancel use cancel_reservation. This WRITES — requires reservations:update. Pass venueId + confirmationCode + only the fields you want to change.',
    {
      venueId: z.string().describe('Venue that owns the reservation (must be in your scope)'),
      confirmationCode: z.string().min(1).describe('The reservation confirmation code'),
      partySize: z.number().int().positive().optional().describe('New party size (capacity is re-checked)'),
      guestName: z.string().optional().describe('Guest name'),
      guestPhone: z.string().optional().describe('Guest phone'),
      guestEmail: z.string().optional().describe('Guest email'),
      specialRequests: z.string().optional().describe('Special requests / notes for staff'),
      internalNotes: z.string().optional().describe('Internal notes'),
      staffId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          'Exact staff id (as returned by list_staff) of the professional who will attend it (or who attended it, once the client arrived); rejected if busy at that time. Not for class reservations',
        ),
    },
    async ({ venueId, confirmationCode, partySize, guestName, guestPhone, guestEmail, specialRequests, internalNotes, staffId }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:update', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const reservation = await prisma.reservation.findFirst({
        where: { ...where, confirmationCode },
        select: { id: true, venueId: true, classSessionId: true },
      })
      if (!reservation) return text({ ok: false, error: `No encontré una reserva con código "${confirmationCode}" en este local.` })
      if (staffId !== undefined && reservation.classSessionId) {
        return text({ ok: false, error: 'Esa reserva es de una clase: la atiende quien da la clase. Cambia a la persona en la clase.' })
      }

      const data: UpdateReservationInput = {}
      if (partySize !== undefined) data.partySize = partySize
      if (guestName !== undefined) data.guestName = guestName
      if (guestPhone !== undefined) data.guestPhone = guestPhone
      if (guestEmail !== undefined) data.guestEmail = guestEmail
      if (specialRequests !== undefined) data.specialRequests = specialRequests
      if (internalNotes !== undefined) data.internalNotes = internalNotes
      if (staffId !== undefined) data.assignedStaffId = staffId
      if (Object.keys(data).length === 0) return text({ ok: false, error: 'No pasaste ningún campo para actualizar.' })

      try {
        const updated = await updateReservation(reservation.venueId, reservation.id, data, { writeOrigin: 'MCP' }, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'RESERVATION_UPDATED',
          entity: 'Reservation',
          entityId: reservation.id,
          venueId: reservation.venueId,
          data: { confirmationCode, fields: Object.keys(data) },
        })
        return text({ ok: true, reservation: updated })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'reservation_settings',
    'Read the WHOLE reservation-engine configuration for a venue you can access — everything on the "Configuración de Reservaciones" screen: scheduling (slot interval, default duration, max advance days, min notice, no-show grace, auto-confirm), pacing (max per slot, online capacity %), deposits (mode + amount/percentage + party-size threshold + payment window in MINUTES, returned as paymentWindowHrs), type-aware upfront payment defaults (appointments vs classes), cancellation policy (who can cancel/reschedule, min hours, forfeit deposit, no-show fee), class credit-refund policy, waitlist (size + priority mode + notify window), public online booking toggles, reminders (channels + when), and Google Calendar sync. Use this FIRST when an operator wants to change reservation settings: show them the current values, ask what they want, then call configure_reservations with ONLY the fields to change. Pass venueId. Plan-gated feature (RESERVATIONS): the plan that includes it comes from the current plan offer.',
    {
      venueId: z.string().describe('Venue whose reservation settings to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const settings = { ...(await getReservationSettings(venueId)), calendarInPos: (await calendarioEnLaCaja(venueId)) ?? false }
      return text({ venueId, ...paraEnsenar(settings) })
    },
  )

  // Fase 8 — la vista de quien da la clase. Estrecha a propósito: SU clase, sólo lectura.
  server.tool(
    'my_class_now',
    "The class YOU are currently teaching in a venue you can access — who booked, who already checked in, and which spot each person has. Read-only, and scoped to sessions where you are the assigned staff: it never shows the venue's wider schedule. Returns nothing when you have no class right now, which is the normal state most of the day. Requires class-sessions:read-assigned.",
    {
      venueId: z.string().describe('Venue to look in (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('class-sessions:read-assigned', venueId, 'read')
      const clase = await getMyClassNow({ venueId, staffId: scope.staffId, now: new Date() })
      if (!clase) return text({ ok: true, hasClass: false, message: 'No tienes una clase en curso ahora mismo.' })
      return text({ ok: true, hasClass: true, class: clase })
    },
  )

  server.tool(
    'configure_reservations',
    'Change the reservation-engine configuration for a venue you can access — set any subset of the settings shown by reservation_settings. ALWAYS read reservation_settings first, ask the operator what they want for each thing, then call this with ONLY the fields to change (everything omitted stays as-is). By DEFAULT this only PREVIEWS the change; call again with confirm:true to save. This WRITES — requires reservations:configure. Plan-gated feature (RESERVATIONS): the plan that includes it comes from the current plan offer.',
    {
      venueId: z.string().describe('Venue to configure (must be in your scope)'),
      // Scheduling
      slotIntervalMin: z.number().int().min(5).max(120).optional().describe('Minutes between bookable slots (e.g. 15, 30)'),
      defaultDurationMin: z.number().int().min(15).max(480).optional().describe('Default reservation/appointment length in minutes'),
      tableDurationMin: z
        .number()
        .int()
        .min(15)
        .max(480)
        .nullable()
        .optional()
        .describe(
          'Restaurants and bars: minutes each party keeps its table when it books online. null = automatic by party size (120 up to 4 people, 150 up to 6, 180 from 7). Bookings entered by staff and appointments keep defaultDurationMin',
        ),
      autoConfirm: z.boolean().optional().describe('Auto-confirm new bookings instead of leaving them PENDING'),
      maxAdvanceDays: z.number().int().positive().optional().describe('How many days ahead guests can book'),
      minNoticeMin: z.number().int().min(0).optional().describe('Minimum minutes of notice before a booking start'),
      noShowGraceMin: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Grace minutes before a booking is marked as a no-show automatically. 0 = never marked automatically (the staff marks it by hand), and the kiosk accepts arrivals only until the start time',
        ),
      nightlyOutreachEnabled: z
        .boolean()
        .optional()
        .describe(
          "Nightly renewal reminder (kiosk Phase 9). OFF by default. When ON, customers whose pack is running out or about to expire get an email with a renewal link — but ONLY those who gave marketing consent. Messages go out in the venue name, so this is the venue owner's call.",
        ),
      pacingMaxPerSlot: z.number().int().positive().nullable().optional().describe('Max bookings per slot; null = no limit'),
      onlineCapacityPercent: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('% of capacity exposed to online booking (1-100). To stop online booking use publicBookingEnabled:false'),
      capacityMode: z
        .enum(['pacing', 'per_staff'])
        .optional()
        .describe('Capacity policy: venue pacing or one concurrent booking per staff'),
      // Deposits
      depositMode: z
        // 'card_hold' deliberately NOT offered: its charge path is unimplemented and saving it
        // breaks every public/app booking (the service write-guard also rejects it).
        .enum(['none', 'deposit', 'prepaid'])
        .optional()
        .describe(
          'Deposit handling (needs Stripe for anything but none, and depositFixedAmount or depositPercentage; without one nothing is charged). card_hold no está disponible aún.',
        ),
      depositFixedAmount: z
        .number()
        .min(0)
        .transform(sinRuido(2))
        .refine(...hastaDecimales(2))
        .nullable()
        .optional()
        .describe('Fixed deposit amount in pesos (or null)'),
      depositPercentage: z
        .number()
        .min(0)
        .max(100)
        .transform(sinRuido(0))
        .refine(Number.isInteger, 'El porcentaje va sin decimales')
        .nullable()
        .optional()
        .describe('Deposit as % of total (or null)'),
      depositPartySizeGte: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('Only require a deposit when party size ≥ this (or null)'),
      depositPaymentWindow: z
        .number()
        .int()
        .min(35)
        .max(1440)
        .nullable()
        .optional()
        .describe(
          'MINUTES the guest has to pay the deposit online before losing the slot: 35 to 1440 (24 hours = 1440); null = 35. reservation_settings returns it as deposits.paymentWindowHrs, also in minutes despite its name',
        ),
      // Type-aware upfront payment
      // Sin 'optional': la clienta nunca pudo elegir, la página de reservas lo trata como 'at_venue' (hz:0adff0ce:D2).
      appointmentUpfrontDefault: z.enum(['required', 'at_venue']).optional().describe('Default upfront payment for appointments'),
      classUpfrontDefault: z.enum(['required', 'at_venue']).optional().describe('Default upfront payment for classes'),
      // Cancellation
      allowCustomerCancel: z.boolean().optional().describe('Allow the guest to cancel'),
      allowCustomerReschedule: z.boolean().optional().describe('Allow the guest to reschedule'),
      minHoursBeforeCancel: z.number().int().min(0).nullable().optional().describe('Min hours before start to cancel/reschedule (or null)'),
      forfeitDeposit: z
        .boolean()
        .optional()
        .describe(
          'When on, cancelling late (closer to the start than minHoursBeforeCancel) ASKS whether the business keeps the deposit already paid online; nothing is kept by itself. When off, a cancellation before the start gives it back',
        ),
      noShowFeePercent: z
        .number()
        .min(0)
        .max(100)
        .transform(sinRuido(0))
        .refine(Number.isInteger, 'El porcentaje va sin decimales')
        .nullable()
        .optional()
        .describe('No-show fee as % (or null = no fee)'),
      // Class credit refunds
      creditRefundMode: z.enum(['NEVER', 'ALWAYS', 'TIME_BASED']).optional().describe('How class credits are refunded on cancel'),
      creditFreeRefundHoursBefore: z.number().int().min(0).optional().describe('Full credit refund if cancelled ≥ this many hours before'),
      creditLateRefundPercent: z
        .number()
        .min(0)
        .max(100)
        .transform(sinRuido(0))
        .refine(Number.isInteger, 'El porcentaje va sin decimales')
        .optional()
        .describe('% credit refunded for a late cancel'),
      creditNoShowRefund: z.boolean().optional().describe('Refund credits on a no-show'),
      // Waitlist
      waitlistEnabled: z
        .boolean()
        .optional()
        .describe('Enable the waitlist (kept by the staff: no automatic notice is sent when a spot opens)'),
      waitlistMaxSize: z.number().int().positive().optional().describe('Max people on the waitlist'),
      waitlistPriorityMode: z.enum(['fifo', 'party_size', 'broadcast']).optional().describe('Waitlist priority strategy'),
      waitlistNotifyWindow: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Stored but NOT used today: Avoqado does not notify the waitlist when a spot opens; the staff contacts them'),
      calendarInPos: z
        .boolean()
        .optional()
        .describe('Show the Calendar tab in every POS device (tablet or PC) of this branch. It does not change online booking'),
      // Public online booking
      publicBookingEnabled: z.boolean().optional().describe('Enable online (public) booking'),
      requirePhone: z.boolean().optional().describe('Require phone for online booking'),
      requireEmail: z.boolean().optional().describe('Require email for online booking'),
      requireAccount: z.boolean().optional().describe('Require an account for online booking'),
      showStaffPicker: z.boolean().optional().describe('Let self-service guests choose an eligible professional'),
      requireCustomerApproval: z
        .boolean()
        .optional()
        .describe('Require the venue to manually approve each new customer before they can book online (needs requireAccount)'),
      customerApprovalNotificationRoles: z
        .array(z.nativeEnum(StaffRole))
        .min(1)
        .optional()
        .describe('Venue roles that get the "someone is waiting for approval" email'),
      // Reminders
      remindersEnabled: z.boolean().optional().describe('Send booking reminders'),
      reminderChannels: z
        .array(z.enum(['email', 'sms', 'whatsapp']))
        .optional()
        .describe('Reminder channels. sms is NOT sent today (no SMS service): offer email or whatsapp'),
      reminderMinBefore: z
        .array(z.number().int().positive().max(10080))
        .optional()
        .describe('Minutes-before to send each reminder, e.g. [120, 1440]; max 10080 (1 week)'),
      confirm: z.boolean().optional().describe('Must be true to actually save; without it you get a preview of the changes'),
    },
    async ({ venueId, confirm, ...fields }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:configure', venueId) // write gate (per-venue role)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Only the fields the operator actually set (undefined = leave as-is). null is a real value (clears).
      const update = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined))
      if (Object.keys(update).length === 0) {
        return text({
          ok: false,
          error: 'No indicaste ningún ajuste a cambiar. Pasa al menos un campo (lee reservation_settings para ver las opciones).',
        })
      }

      // Fetch the current row once — used both by the charging-transition guard
      // below and by the preview's CURRENT → NEW display.
      const current = (await prisma.reservationSettings.findUnique({ where: { venueId } })) as Record<string, unknown> | null

      // Can't TRANSITION any cobro field from off → on (depositMode 'none'→other,
      // upfront 'at_venue'→other) without a chargeable e-commerce rail. Mirrors the
      // guard in updateReservationSettings, but surfaced HERE so the operator sees
      // it at PREVIEW time — not only after confirm:true.
      //
      // Bug fixed 2026-07-07 (found by /full-testing): compare against the CURRENT row, not only the
      // incoming `update`. 🔴 D18 (5-nov-2026): one shared rule with the dashboard — with no row, the
      // baseline is the default the venue already runs on (classes 'required'), not 'at_venue'.
      const wantsCharging = prendeCobroEnLinea(current as Parameters<typeof prendeCobroEnLinea>[0], update)
      if (wantsCharging && !(await canVenueChargeOnline(venueId))) {
        return text({
          ok: false,
          error:
            'Este negocio no puede cobrar en línea todavía. Conecta Stripe en Configuración › Integraciones antes de activar depósitos o pago por adelantado en reservaciones (Mercado Pago aún no cobra reservaciones); mientras tanto usa «Pagar en el local».',
        })
      }

      if (dejaDepositoSinMonto(current, update)) return text({ ok: false, error: MENSAJE_DEPOSITO_SIN_MONTO })

      if (!confirm) {
        const no = await noSePuede(() => exigirCuentaParaAprobar(current, update))
        if (no) return no
        // Show each change as label + CURRENT → NEW so the operator can catch a
        // misread instruction before anything is written. Read the current row flat
        // (same column names as the update keys); null/absent → '(predeterminado)'.
        const calendarInPos: Record<string, unknown> =
          'calendarInPos' in update ? { calendarInPos: (await calendarioEnLaCaja(venueId)) ?? false } : {}
        const changes = Object.entries(update).map(([field, to]) => ({
          field,
          label: RESERVATION_FIELD_LABELS[field] ?? field,
          from: displayValue({ ...current, ...calendarInPos }[field]) ?? null,
          to,
        }))
        return text({
          ok: false,
          requiresConfirmation: true,
          changes,
          message: `Vas a cambiar ${changes.length} ajuste(s):\n${changes
            .map(c => `• ${c.label}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`)
            .join('\n')}\n\nConfirma con el operador que esto es lo que pidió; luego vuelve a llamar con confirm:true.`,
        })
      }

      try {
        await updateReservationSettings(venueId, update)
        await auditMcpWrite(scope, {
          action: 'RESERVATION_SETTINGS_UPDATED',
          entity: 'ReservationSettings',
          entityId: venueId,
          venueId,
          data: { fields: Object.keys(update) },
        })
        const settings = await getReservationSettings(venueId) // return the fresh, full config
        const calendarInPos = 'calendarInPos' in update ? { calendarInPos: update.calendarInPos } : {}
        return text({ ok: true, changed: Object.keys(update), ...paraEnsenar({ ...settings, ...calendarInPos }) })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'reservation_special_dates',
    'Read the dates that have their own booking hours in a venue you can access (closed for a holiday, a Sunday that opens, an early closing), from today on. They override the weekly operatingHours of reservation_settings for that date only. A closing time earlier than the opening ends the next day. Requires reservations:read and the RESERVATIONS feature.',
    { venueId: z.string().describe('Venue whose special dates to read (must be in your scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('reservations:read', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      return text({ venueId, ...(await verFechasEspeciales(venueId)) })
    },
  )

  server.tool(
    'set_reservation_special_dates',
    'Close one date (or a range of dates) for online bookings, give it its own hours, or remove that and go back to the weekly schedule. Use it for holidays, vacations or a one-off change; for a permanent change use configure_reservations. It never cancels or moves existing bookings: it returns how many are left outside the new hours so the operator can contact them. By DEFAULT this only PREVIEWS; call again with confirm:true to save. This WRITES — requires reservations:configure and the RESERVATIONS feature.',
    {
      venueId: z.string().describe('Venue to configure (must be in your scope)'),
      from: localDateStringSchema.describe('First date, YYYY-MM-DD, venue-local; today or later'),
      to: localDateStringSchema.optional().describe('Last date (inclusive). Omit for a single date. Max 92 days per call'),
      action: z
        .enum(['CLOSE', 'HOURS', 'REMOVE'])
        .describe('CLOSE = closed on those dates; HOURS = open with the given ranges; REMOVE = back to the weekly schedule'),
      ranges: dayScheduleSchema.shape.ranges
        .optional()
        .describe('Only for HOURS: up to 3 {open, close} in HH:MM. A close earlier than its open ends the next day'),
      confirm: z.boolean().optional().describe('Must be true to write; otherwise returns a preview'),
    },
    async ({ venueId, from, to, action, ranges, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('reservations:configure', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      if (action !== 'HOURS' && ranges?.length) return text({ ok: false, error: 'Los horarios sólo van con la acción HOURS.' })

      const horario = action === 'REMOVE' ? null : { enabled: action === 'HOURS', ranges: ranges ?? [] }
      const pedido = { venueId, from, to, horario, staffId: scope.staffId }
      try {
        if (!confirm) {
          const { outside } = await ponerFechasEspeciales({ ...pedido, soloVer: true })
          const cuando = to && to !== from ? `Del ${enLetra(from)} al ${enLetra(to)}` : `El ${enLetra(from)}`
          const que =
            action === 'CLOSE'
              ? 'cierras: nadie puede reservar en línea'
              : action === 'REMOVE'
                ? 'vuelves a tu horario de la semana'
                : `recibes reservas en línea de ${horario!.ranges.map(r => `${r.open} a ${r.close}`).join(' y de ')}`
          return text({
            ok: false,
            requiresConfirmation: true,
            reservationsOutside: outside.total,
            message: [
              `${cuando} ${que}.`,
              avisoDeFuera(outside.total, from, to),
              'Confirma con el operador; luego vuelve a llamar con confirm:true.',
            ]
              .filter(Boolean)
              .join(' '),
          })
        }
        const { specialDates, outside } = await ponerFechasEspeciales(pedido)
        await auditMcpWrite(scope, {
          action: horario ? 'RESERVATION_SPECIAL_DATES_SET' : 'RESERVATION_SPECIAL_DATES_REMOVED',
          entity: 'ReservationDateOverride',
          entityId: venueId,
          venueId,
          data: { from, to: to ?? from, action, ranges },
        })
        // El total es el exacto; por nombre, las primeras 50 (las demás se leen con `reservations`).
        return text({ ok: true, specialDates, outside: { total: outside.total, reservations: outside.reservations.slice(0, 50) } })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'staff_schedule',
    'Read the weekly schedule and date exceptions for one professional membership in a venue. Use list_staff to find the team member first. Requires teams:read and the RESERVATIONS feature.',
    {
      venueId: z.string().describe('Venue that owns the professional membership (must be in your scope)'),
      staffVenueId: z.string().min(1).describe('Membership id (staffVenueId from list_staff) of the professional in this venue'),
    },
    async ({ venueId, staffVenueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('teams:read', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      try {
        const schedule = await getStaffSchedule(venueId, staffVenueId)
        return text({ venueId, schedule })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'set_staff_schedule',
    'Replace one professional’s weekly schedule and date exceptions. By default returns a current→proposed preview; call again with confirm:true to write. Requires teams:update and the RESERVATIONS feature.',
    {
      venueId: z.string().describe('Venue that owns the professional membership (must be in your scope)'),
      staffVenueId: z.string().min(1).describe('Membership id (staffVenueId from list_staff) of the professional in this venue'),
      weekly: weeklyScheduleSchema
        .nullable()
        .describe(
          'Complete weekly schedule; null inherits venue operating hours. A range whose close is earlier than its open ends the next day (18:00 to 02:00), and belongs to the day it opens',
        ),
      exceptions: z
        .array(staffScheduleExceptionSchema)
        .max(30)
        .describe(
          'Complete replacement list of OFF/HOURS date exceptions. An endTime earlier than startTime ends the next day; OFF covers the whole night that starts that day',
        ),
      confirm: z.boolean().optional().describe('Must be true to write; otherwise returns a preview'),
    },
    async ({ venueId, staffVenueId, weekly, exceptions, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('teams:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const proposed = { staffVenueId, weekly, exceptions }
      let current
      try {
        current = await getStaffSchedule(venueId, staffVenueId) // ya comprobó que es de esta sucursal
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
      // Reemplaza todo: un día libre que alguien agregó mientras se leía se borraría sin haberse enseñado.
      const otro = cayoEnOtro([current])
      if (otro) return otro
      if (!confirm) {
        try {
          const de = await prisma.staffVenue.findFirst({
            where: { id: staffVenueId, venueId },
            select: { staff: { select: { firstName: true, lastName: true } } },
          })
          const persona = [de?.staff.firstName, de?.staff.lastName].filter(Boolean).join(' ')
          return text({
            ok: false,
            requiresConfirmation: true,
            persona,
            current,
            proposed,
            message: `Vas a reemplazar el horario completo de ${persona}, con sus días libres y horarios especiales. Verifica current→proposed y confirma con confirm:true.`,
          })
        } catch (err) {
          return text({ ok: false, error: (err as Error).message })
        }
      }

      try {
        const schedule = await replaceStaffSchedule(venueId, staffVenueId, { weekly, exceptions }, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'STAFF_SCHEDULE_UPDATED',
          entity: 'StaffVenue',
          entityId: staffVenueId,
          venueId,
          data: { weeklyConfigured: weekly !== null, exceptionCount: exceptions.length },
        })
        return text({ ok: true, schedule })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'service_staff',
    'Read the explicit professionals assigned to an appointment service. In staff-aware mode an empty mapping means nobody is eligible; in legacy mode it retains the historical all-staff behavior. requiresStaff:false means the service is off or archived, so an appointment already booked with it can go to anyone. Requires menu:read and the RESERVATIONS feature.',
    {
      venueId: z.string().describe('Venue that owns the service (must be in your scope)'),
      productId: z.string().min(1).describe('Appointment Product.id'),
    },
    async ({ venueId, productId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('menu:read', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      try {
        const serviceStaff = await getProductStaff(venueId, productId)
        return text({ venueId, serviceStaff })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'set_service_staff',
    'Replace the explicit professional roster for one appointment service. By default returns a current→proposed preview; call again with confirm:true to write. Requires menu:update and the RESERVATIONS feature.',
    {
      venueId: z.string().describe('Venue that owns the service (must be in your scope)'),
      productId: z.string().min(1).describe('Appointment Product.id'),
      staffVenueIds: z
        .array(z.string().min(1))
        .max(500)
        .describe('Complete replacement list of active membership ids (staffVenueId from list_staff)'),
      confirm: z.boolean().optional().describe('Must be true to write; otherwise returns a preview'),
    },
    async ({ venueId, productId, staffVenueIds, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('menu:update', venueId)
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const proposed = { productId, staffVenueIds: [...new Set(staffVenueIds)] }
      if (!confirm) {
        try {
          const current = await getProductStaff(venueId, productId)
          await profesionistasActivos(venueId, staffVenueIds)
          return text({
            ok: false,
            requiresConfirmation: true,
            current,
            proposed,
            message: 'Vas a reemplazar todos los profesionistas de este servicio. Verifica current→proposed y confirma con confirm:true.',
          })
        } catch (err) {
          return text({ ok: false, error: (err as Error).message })
        }
      }

      try {
        const serviceStaff = await replaceProductStaff(venueId, productId, proposed.staffVenueIds, scope.staffId)
        await auditMcpWrite(scope, {
          action: 'SERVICE_STAFF_UPDATED',
          entity: 'Product',
          entityId: productId,
          venueId,
          data: { staffVenueIds: proposed.staffVenueIds },
        })
        return text({ ok: true, serviceStaff })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  server.tool(
    'list_class_sessions',
    'Group classes / scheduled sessions of a venue you can access (e.g. yoga 6pm, spinning) — each with its class name, when (start/end), duration, capacity, how many are ENROLLED and how many seats are AVAILABLE, the assigned instructor, and status (scheduled/cancelled/completed). Upcoming only by default, soonest first. Answers "¿qué clases tengo hoy/esta semana? ¿cuántos inscritos en la de las 6? ¿hay cupo?". Pass venueId. For the actual roster (who is enrolled) use class_session_detail.',
    {
      venueId: z.string().describe('Venue whose class sessions to read (must be in your scope)'),
      includePast: z.boolean().default(false).describe('Include sessions that already started (default: only upcoming)'),
      status: z.enum(['scheduled', 'cancelled', 'completed']).optional().describe('Filter by session status'),
      limit: z.number().int().min(1).max(50).default(20).describe('Max sessions to return'),
    },
    async ({ venueId, includePast, status, limit }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier — mirrors checkFeatureAccess('RESERVATIONS') on the route
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const sessions = await prisma.classSession.findMany({
        where: {
          ...where,
          ...(includePast ? {} : { startsAt: { gte: new Date() } }),
          ...(status ? { status: CLASS_STATUS_MAP[status] } : {}),
        },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          duration: true,
          capacity: true,
          status: true,
          product: { select: { name: true } },
          assignedStaff: { select: { firstName: true, lastName: true } },
          // Only seat-occupying bookings count toward enrolled (same filter as the dashboard service).
          reservations: { where: { status: { in: OCCUPYING_STATUSES } }, select: { partySize: true } },
        },
        orderBy: { startsAt: includePast ? 'desc' : 'asc' },
        take: limit,
      })

      return text({
        venueId,
        count: sessions.length,
        upcoming: !includePast,
        sessions: sessions.map(s => {
          const enrolled = s.reservations.reduce((sum, r) => sum + r.partySize, 0)
          return {
            sessionId: s.id,
            className: s.product?.name ?? null,
            startsAt: s.startsAt.toISOString(),
            endsAt: s.endsAt.toISOString(),
            durationMin: s.duration,
            capacity: s.capacity,
            enrolled,
            available: s.capacity - enrolled,
            instructor: s.assignedStaff ? `${s.assignedStaff.firstName} ${s.assignedStaff.lastName}`.trim() : null,
            status: s.status, // SCHEDULED | CANCELLED | COMPLETED
          }
        }),
      })
    },
  )

  // Aparte de `class_session_detail`, que está certificada en /mcp/directory: cambiar lo que contesta cambia lo que revisaron.
  server.tool(
    'class_session_access',
    'WHO CAME to one class session and HOW each person got in, by its sessionId (from list_class_sessions). For every person: arrived (status CHECKED_IN or COMPLETED; arrivedAt is null when the real time is unknown because staff marked it afterwards), still expected (CONFIRMED / PENDING) or NO_SHOW, plus access.kind: CREDIT_PACK (packName; coveredSeats < partySize means the pack did not cover everyone), PASS (TotalPass/Wellhub), PAID_ORDER, PARTIAL_ORDER (partly paid), ONLINE_PAYMENT (amount in MXN), NO_CHARGE (bill closed at $0: courtesy, discount or points), FREE (the class costs $0), REFUNDED, or NONE = no payment is linked to this booking. NONE does NOT mean the person owes: credits deducted by hand on the pack are not linked to a class. Say "sin pago registrado", never "debe". Answers "¿quién llegó a la clase de las 6 y con qué paquete entró?".',
    {
      venueId: z.string().describe('Venue that owns the session (must be in your scope)'),
      sessionId: z.string().min(1).describe('Class session id (from list_class_sessions)'),
    },
    async ({ venueId, sessionId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId) // igual que la ruta del panel
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      let s: Awaited<ReturnType<typeof getClassSession>>
      try {
        s = await getClassSession(venueId, sessionId)
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e
        return text({ found: false, error: `No encontré la sesión "${sessionId}" en este local.` })
      }
      return text({
        found: true,
        session: { sessionId: s.id, className: s.product.name, startsAt: s.startsAt.toISOString(), capacity: s.capacity, status: s.status },
        people: [...s.reservations, ...s.completed, ...s.noShows].map(r => ({
          name: r.customer ? `${r.customer.firstName ?? ''} ${r.customer.lastName ?? ''}`.trim() || null : r.guestName,
          partySize: r.partySize,
          status: r.status,
          arrivedAt: r.arrivedAt?.toISOString() ?? null,
          access: r.access,
        })),
        // Las faltas y las completadas traen hasta 500 cada una; con su total se sabe si falta alguien en `people`.
        noShowsTotal: s.noShowsTotal,
        completedTotal: s.completedTotal,
      })
    },
  )

  server.tool(
    'class_session_detail',
    'The roster of ONE class session in a venue you can access, by its sessionId (from list_class_sessions): the class, when, capacity / enrolled / available, the instructor, and the list of ATTENDEES (name, party size, status, confirmation code, checkInMethod = how the arrival was proven: QR, PHONE, STAFF, KIOSK_CODE = typed the 2-digit code sent to her WhatsApp/email, KIOSK_LIST, PASS; null if not arrived). Pass members (TotalPass/Wellhub) carry pass.provider, pass.visitStatus and, when the venue must confirm the arrival by hand, pass.awaitingVenueUntil. Answers "¿quién está inscrito en la clase de las 6?". Pass venueId + sessionId.',
    {
      venueId: z.string().describe('Venue that owns the session (must be in your scope)'),
      sessionId: z.string().min(1).describe('Class session id (from list_class_sessions)'),
    },
    async ({ venueId, sessionId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId) // WHY: mirror the dashboard's reservations:read gate — class rosters expose attendee names/phones
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      try {
        // Service scopes by venueId (own venues only — already proven by venueFilter) and computes enrolled/available.
        const s = await getClassSession(venueId, sessionId)
        return text({
          found: true,
          session: {
            sessionId: s.id,
            className: s.product?.name ?? null,
            startsAt: s.startsAt.toISOString(),
            endsAt: s.endsAt.toISOString(),
            durationMin: s.duration,
            capacity: s.capacity,
            enrolled: s.enrolled,
            available: s.available,
            instructor: s.assignedStaff ? `${s.assignedStaff.firstName} ${s.assignedStaff.lastName}`.trim() : null,
            status: s.status,
          },
          attendees: s.reservations.map(r => ({
            name: r.customer ? `${r.customer.firstName ?? ''} ${r.customer.lastName ?? ''}`.trim() || null : (r.guestName ?? null),
            phone: r.customer?.phone ?? r.guestPhone ?? null,
            partySize: r.partySize,
            status: r.status, // PENDING | CONFIRMED | CHECKED_IN
            confirmationCode: r.confirmationCode,
            checkInMethod: r.checkInMethod ?? null,
            // Socio de un pase (TotalPass/Wellhub): proveedor, estado de su visita y, si el negocio confirma a mano,
            // hasta cuándo puede confirmarla. null = cliente propio.
            pass: r.aggregatorBooking
              ? {
                  provider: r.aggregatorBooking.provider,
                  visitStatus: r.passVisit?.status ?? null,
                  awaitingVenueUntil: r.passVisit?.awaitingVenue ? r.passVisit.deadlineAt.toISOString() : null,
                }
              : null,
          })),
        })
      } catch {
        return text({ found: false, error: `No encontré la sesión "${sessionId}" en este local.` })
      }
    },
  )

  server.tool(
    'class_attendance_report',
    'Class ATTENDANCE history of a venue you can access: for every class session that already started in the period, how many people were enrolled (inscritos), arrived (llegaron), did not show up (noLlegaron) or were never marked either way (sinMarcar), its capacity (cupo) and instructor, newest first, plus exact totals for the whole period. Enrolled is not the same as attended: use llegaron for "¿cuántas alumnas asistieron?". It counts people, not bookings; a group booking counts whole once its arrival is marked; cancelled bookings are left out, and cancelled classes are listed but add nothing to the totals. sinMarcar means nobody marked the arrival, and noLlegaronPorSistema is the part of noLlegaron that the system set by itself after the waiting time because nobody marked the arrival: in both cases it is unknown whether they came, so say so instead of stating they were absent. Answers "¿cuántas asistieron a cada clase este mes?" / "¿cuántas llegaron a las clases de Luz?". For who was in one class use class_session_detail. Pass venueId.',
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      from: z
        .string()
        .optional()
        .describe('First day, YYYY-MM-DD (venue business day). Send together with "to"; without both, the last 7 days'),
      to: z.string().optional().describe('Last day, YYYY-MM-DD (venue business day). Send together with "from"; max range 366 days'),
      productId: z.string().optional().describe('Only this class (ids come in "clases")'),
      staffId: z.string().optional().describe('Only this instructor (ids come in "instructores")'),
      page: z.number().int().min(1).optional().describe('Page of the list (default 1)'),
      pageSize: z.number().int().min(1).max(100).optional().describe('Classes per page (default 50, max 100)'),
    },
    async ({ venueId, ...filtros }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reports:read', venueId) // los mismos candados que la ruta del DASHBOARD: permiso y plan
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      try {
        // El MCP siempre usa el día de negocio (4:00 a. m. a 3:59:59.999, hz:117e7d39:D6).
        const r = await leerAsistenciaAClases(venueId, { ...filtros, diaDeNegocio: true })
        if (!r.conClases) {
          return text({
            ok: true,
            conClases: false,
            mensaje: 'Este negocio todavía no ha tenido clases, así que no hay asistencia que contar.',
          })
        }
        const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
        const hora = (d: Date) => formatInTimeZone(d, timezone, 'yyyy-MM-dd HH:mm')
        const { from, to, rows, ...lo } = r
        return text({
          ok: true,
          timezone,
          periodo: { from: hora(from), to: hora(to) },
          ...lo,
          rows: rows.map(c => ({ ...c, empieza: hora(c.empieza) })),
        })
      } catch (error) {
        return text(reservationToolError(error))
      }
    },
  )

  server.tool(
    'list_waitlist',
    'The reservation/appointment WAITLIST (lista de espera) of a venue you can access: each entry in queue order with its position, the guest (name/phone or linked customer), party size, the desired date/time, status (waiting/notified/promoted/expired/cancelled) and — if it was converted — the resulting reservation code. Defaults to the live queue (waiting + notified). Answers "¿quién está en lista de espera? ¿a qué hora quería?". Pass venueId.',
    {
      venueId: z.string().describe('Venue whose waitlist to read (must be in your scope)'),
      status: z
        .enum(['waiting', 'notified', 'promoted', 'expired', 'cancelled'])
        .optional()
        .describe('Filter by status (default: the live queue — waiting + notified)'),
    },
    async ({ venueId, status }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:read', venueId) // WHY: mirror the dashboard's reservations:read gate — waitlist exposes customer names/phones
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      // Service scopes by venueId; default (no status) returns the live WAITING+NOTIFIED queue.
      const entries = await getWaitlist(venueId, status ? WAITLIST_STATUS_MAP[status] : undefined)
      return text({
        venueId,
        count: entries.length,
        waitlist: entries.map(e => ({
          position: e.position,
          name: e.customer ? `${e.customer.firstName ?? ''} ${e.customer.lastName ?? ''}`.trim() || null : (e.guestName ?? null),
          phone: e.customer?.phone ?? e.guestPhone ?? null,
          partySize: e.partySize,
          desiredStartAt: e.desiredStartAt.toISOString(),
          status: e.status, // WAITING | NOTIFIED | PROMOTED | EXPIRED | CANCELLED
          promotedReservation: e.promotedReservation?.confirmationCode ?? null,
        })),
      })
    },
  )

  server.tool(
    'add_to_waitlist',
    'Add someone to the reservation/appointment WAITLIST (lista de espera) of a venue you can access — e.g. "mete a María a la lista de espera para hoy 8pm". Either link a known customer (pass `search` by name/email/phone) OR a walk-in (pass guestName + guestPhone). Give the desired date/time and party size. The service assigns the queue position and refuses if the waitlist is disabled or full. This WRITES — requires reservations:create.',
    {
      venueId: z.string().describe('Venue whose waitlist to add to (must be in your scope)'),
      desiredStartAt: z.string().min(1).describe('Desired date/time, ISO 8601 (e.g. 2026-06-29T20:00:00.000Z)'),
      partySize: z.number().int().positive().max(100).optional().describe('Party size (default 1)'),
      search: z.string().optional().describe('Link a KNOWN customer by name/email/phone (partial). Omit for a walk-in guest.'),
      guestName: z.string().optional().describe('Walk-in guest name (use instead of search)'),
      guestPhone: z.string().optional().describe('Walk-in guest phone'),
      notes: z.string().optional().describe('Optional notes'),
    },
    async ({ venueId, desiredStartAt, partySize, search, guestName, guestPhone, notes }) => {
      const base = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reservations:create', venueId) // write gate (per-venue role) — mirrors POST /waitlist
      const gate = await planGateMessage(venueId, ...RESERVATIONS_GATE) // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Venue-local aware parse: a naive "…T20:00:00" means 8pm AT THE VENUE, not 8pm UTC.
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const start = parseReservationDateTime(desiredStartAt, tz)
      if (!start) return text({ ok: false, error: 'desiredStartAt inválido. Usa ISO 8601, ej. 2026-06-29T20:00:00' })

      // Either link a known customer (resolve-don't-guess) or take a walk-in guest.
      let customerId: string | undefined
      let who: string
      if (search) {
        const matches = await prisma.customer.findMany({
          where: {
            active: true,
            ...base,
            ...(await clientesQueCoinciden(guard, venueId, search)),
          },
          select: { id: true, firstName: true, lastName: true },
          orderBy: { totalSpent: 'desc' },
          take: 5,
        })
        if (matches.length === 0)
          return text({ ok: false, error: `No encontré ningún cliente que coincida con "${search}" en este local.` })
        if (matches.length > 1) {
          return text({
            ok: false,
            ambiguous: true,
            error: `"${search}" coincide con varios clientes — sé más específico o usa guestName.`,
            matches: matches.map(m => `${m.firstName ?? ''} ${m.lastName ?? ''}`.trim() || '(sin nombre)'),
          })
        }
        customerId = matches[0].id
        who = `${matches[0].firstName ?? ''} ${matches[0].lastName ?? ''}`.trim() || '(cliente)'
      } else if (guestName) {
        who = guestName
      } else {
        return text({ ok: false, error: 'Pasa "search" (cliente existente) o "guestName" (invitado de paso).' })
      }

      try {
        const settings = await getReservationSettings(venueId) // waitlist enabled/maxSize/priority config
        const entry = await addToWaitlist(
          venueId,
          {
            ...(customerId ? { customerId } : { guestName, guestPhone }),
            partySize: partySize ?? 1,
            desiredStartAt: start,
            ...(notes ? { notes } : {}),
          },
          settings,
        )
        await auditMcpWrite(scope, {
          action: 'WAITLIST_ADDED',
          entity: 'ReservationWaitlistEntry',
          entityId: (entry as { id: string }).id,
          venueId,
          data: { who, partySize: partySize ?? 1, desiredStartAt: start.toISOString() },
        })
        return text({
          ok: true,
          waitlistEntry: {
            who,
            position: (entry as { position: number }).position,
            partySize: (entry as { partySize: number }).partySize,
            desiredStartAt: start.toISOString(),
            status: (entry as { status: string }).status,
          },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )
}
