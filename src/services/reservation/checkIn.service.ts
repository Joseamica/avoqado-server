/**
 * Fase 0.C — Check-in de reservas: DOS comandos.
 *
 * `checkInReservation` (PURO, dentro de una tx): cambia el estado, escribe statusLog y
 * ActivityLog en la MISMA transacción, es idempotente y NO crea ninguna orden. Es lo que
 * usa el kiosco ("Tapete 4, pasa": el check-in no vende nada).
 *
 * `checkInReservationAndOpenOrder` (wrapper): el comportamiento de COUNTER de siempre —
 * check-in puro en tx y después intenta abrir la orden TPV fuera de la tx; un fallo de la
 * orden NO revierte el check-in (se traga, se loguea y queda en ActivityLog).
 *
 * `source` NUNCA viene del cliente: se deriva de la credencial que autenticó la llamada
 * (`deriveCheckInSource`). Sólo `KIOSK` tiene ventana de horario; COUNTER/DASHBOARD/MCP no.
 *
 * Antes (reservation.dashboard.service.ts checkInReservation): sólo CONFIRMED→CHECKED_IN,
 * no idempotente, la orden se creaba en otra tx y el error se tragaba sin rastro.
 */
import { type AnticipoDeLaCita, cerrarLigaViva } from '@/services/reservation/anticipoDelPersonal.service'
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'
import {
  DEPOSIT_ALREADY_ANSWERED,
  depositoSinDecidir,
  loPidioElPersonal,
  palabraDelDeposito,
  revisarRespuesta,
  whereDepositoSinDecidir,
} from '@/services/reservation/preguntaDelAnticipo'
import { Prisma, type Reservation, ReservationCheckInMethod, ReservationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError, NotFoundError, ValidationError } from '@/errors/AppError'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { RESERVATION_INCLUDE, reservaCambiada } from '@/services/dashboard/reservation.dashboard.service'
import { resolveServicesMany } from '@/services/reservation/reservation-services.resolver'
import {
  abrirCuentaDeLaLlegadaEnTx,
  ALIVE_ORDER_EXCLUDED_STATUSES,
  cuentaUnidaDeLaLlegada,
  cuentaVivaDeLaLlegada,
  textoDeCuentaUnida,
} from '@/services/reservation/createOrderFromReservation'
import { traeSoloLoReservado } from '@/services/reservation/loYaPagadoDeLaReserva'
import type { publishCancelledOrder } from '@/services/mobile/order.mobile.service'
import type { UndoNoShowResult } from '@/services/reservation/undoNoShow.service'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import { type TxConReintento, withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { comoQuedaronLasExistencias } from '@/services/inventory/inventoryPosting.service'
import { operationHash } from '@/utils/operationHash'
import { loVistoCambio } from '@/services/shared/loVistoCambio'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { onVenueCheckIn } from '@/services/aggregators/core/visitHook'
import { revertirSelloDeLlegadaEnTx } from '@/services/wallet/selloDeLlegada.service'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import {
  ETIQUETA_LLEGADA_DESHECHA,
  etiquetaDeSuLlegadaDeshecha,
  isReservationPrepaymentTenderKind,
  marcasDeLaLlegada,
  PREFIJO_DEL_DESHACER_DEL_ANTICIPO,
  reservaTraeAnticipoPorAplicar,
  whereCuentaDeLaLlegada,
  whereCuentaNoAnuladaPorElDeshacer,
} from '@/services/reservation/reservationPrepaymentPredicates'
import { centavosYaDevueltos } from '@/services/shared/devueltoDeUnCobro'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { aCentavos } from '@/services/shared/repartoDescuento'
import { candadoDeFichaEnTx } from '@/services/customer/fichaVigente'

/**
 * Quién hace el check-in. NO lleva organizationId: el ActivityLog se estampa con la
 * organización DEL VENUE objetivo (auditoría 5) — el tenant guard exige que
 * `venueId` pertenezca a `organizationId`, y un superadmin/MCP puede operar un venue de
 * otra organización que la de su JWT / activeOrg; derivarlo del token revertía el check-in.
 */
export type CheckInActor = { type: 'HUMAN'; staffId: string } | { type: 'SERVICE'; servicePrincipalId: string }

/**
 * `PASS` = el conector de pases (TotalPass/Wellhub) en modo `AUTO`, con actor SERVICE. Nace sólo en el servidor
 * (`aggregators/core/visit.service`): ningún header ni credencial de cliente lo produce. Sin ventana, como DASHBOARD.
 */
export type CheckInSource = 'DASHBOARD' | 'POS_ANDROID' | 'POS_IOS' | 'MCP' | 'KIOSK' | 'PASS'

export const RESERVATION_NOT_CHECKINABLE = 'RESERVATION_NOT_CHECKINABLE' as const
export const CHECK_IN_OUTSIDE_WINDOW = 'CHECK_IN_OUTSIDE_WINDOW' as const
export const ORDER_CREATION_FAILED = 'ORDER_CREATION_FAILED' as const
export const CHECK_IN_UNDO_NOT_APPLICABLE = 'CHECK_IN_UNDO_NOT_APPLICABLE' as const
export const CHECK_IN_UNDO_HAS_PAYMENT = 'CHECK_IN_UNDO_HAS_PAYMENT' as const
/** hz:nube0000:na59c6c6: la cuenta que abrió la llegada ya no trae exactamente lo reservado. */
export const CHECK_IN_UNDO_ORDER_HAS_ITEMS = 'CHECK_IN_UNDO_ORDER_HAS_ITEMS' as const
/** hz:nube0000:na59c6c6: lo que contesta repetir la petición de una llegada que ya se deshizo. */
export const CHECK_IN_ALREADY_UNDONE = 'CHECK_IN_ALREADY_UNDONE' as const

/** Minutos antes de `startsAt` desde los que el kiosco admite el check-in. */
export const KIOSK_EARLY_CHECK_IN_MIN = 20

const CHECKINABLE: ReservationStatus[] = ['PENDING', 'CONFIRMED']

/**
 * `source` derivado de la credencial + el header que las apps YA mandan
 * (`x-device-platform: ANDROID | IOS`, DeviceHeadersInterceptor.kt:80). Cualquier otro valor
 * —incluido un "KIOSK" inventado— es DASHBOARD: un JWT de staff nunca produce KIOSK, así que
 * falsificar el header no compra ninguna ventana. KIOSK sólo nace de una credencial de
 * dispositivo (Fase 3); MCP lo pone su propio guard.
 */
export function deriveCheckInSource(devicePlatformHeader: unknown): 'DASHBOARD' | 'POS_ANDROID' | 'POS_IOS' {
  if (devicePlatformHeader === 'ANDROID') return 'POS_ANDROID'
  if (devicePlatformHeader === 'IOS') return 'POS_IOS'
  return 'DASHBOARD'
}

/**
 * Ventana del kiosco: `startsAt − 20min ≤ now < startsAt + noShowGraceMin`. Estricto `<`
 * arriba porque el job de no-show marca con `deadline <= now` (reservation-auto-no-show.job.ts):
 * en el instante exacto gana el no-show, no el check-in. `noShowGraceMin = 0` cierra en
 * `startsAt` exacto.
 */
export function evaluateKioskWindow(input: { startsAt: Date; now: Date; noShowGraceMin: number }): boolean {
  const open = input.startsAt.getTime() - KIOSK_EARLY_CHECK_IN_MIN * 60_000
  const close = input.startsAt.getTime() + input.noShowGraceMin * 60_000
  const t = input.now.getTime()
  return open <= t && t < close
}

export function decideCheckIn(status: ReservationStatus | string): 'TRANSITION' | 'ALREADY' | 'NOT_CHECKINABLE' {
  if (status === 'CHECKED_IN') return 'ALREADY'
  if ((CHECKINABLE as string[]).includes(status)) return 'TRANSITION'
  return 'NOT_CHECKINABLE'
}

type StatusLogEntry = {
  status: string
  at: string
  by: string | null
  source?: string
  reason?: string
  method?: string
  /** El toque que la hizo. */
  opId?: string
}

export function actorLabel(actor: CheckInActor): string {
  return actor.type === 'HUMAN' ? actor.staffId : `service:${actor.servicePrincipalId}`
}

/** Campos de ActivityLog que satisfacen `ActivityLog_actor_identity_check` para cada actor. */
export function activityActorFields(actor: CheckInActor, organizationId: string) {
  return actor.type === 'HUMAN'
    ? {
        actorType: 'HUMAN' as const,
        organizationId,
        staffId: actor.staffId,
        actorStaffId: actor.staffId, // la constraint EXIGE actorStaffId = staffId
        servicePrincipalId: null,
      }
    : {
        actorType: 'SERVICE' as const,
        organizationId,
        staffId: null,
        actorStaffId: null,
        servicePrincipalId: actor.servicePrincipalId,
      }
}

/** La organización DEL VENUE — la única que el tenant guard de ActivityLog acepta. */
export async function venueOrganizationId(client: Prisma.TransactionClient | typeof prisma, venueId: string): Promise<string> {
  const venue = await client.venue.findUniqueOrThrow({ where: { id: venueId }, select: { organizationId: true } })
  return venue.organizationId
}

export interface CheckInCommand {
  reservationId: string
  venueId: string
  actor: CheckInActor
  source: CheckInSource
  now: Date
  /** Cómo se demostró la llegada. Sin él se deriva del `source` (`checkInMethodFor`). */
  method?: ReservationCheckInMethod
  /** Quién la marcó cuando el actor es el servicio del kiosco (lista de una app vieja: la sesión del aparato). */
  byStaffId?: string | null
  /** Id del toque (la `Idempotency-Key` del POS, la operación de una cola sin red): queda en el statusLog y repetirlo no marca otra. */
  opId?: string
  /** hz:0e9fdf20:D1: esta llegada contesta «Todavía no le cobramos»; si ya contestaron otra cosa, 409. */
  answersDepositQuestion?: boolean
}

/**
 * Asistencia verificada (16-nov-2026): cómo se demostró una llegada y quién la marcó. Lo usan los DOS escritores de
 * `CHECKED_IN` (`checkInReservation` y `undoNoShow`). Sin método explícito: panel, POS y MCP son «a mano» (STAFF),
 * el conector de pases es PASS y el kiosco sin más dato es la lista por nombre (KIOSK_LIST, apps viejas).
 * Sólo «a mano» y la lista guardan quién: el QR y el teléfono los demostró la propia clienta.
 */
export function checkInMethodFor(input: {
  source: CheckInSource | 'MCP'
  actor: CheckInActor
  method?: ReservationCheckInMethod
  byStaffId?: string | null
}): { checkInMethod: ReservationCheckInMethod; checkedInByStaffId: string | null } {
  const checkInMethod: ReservationCheckInMethod =
    input.method ?? (input.source === 'KIOSK' ? 'KIOSK_LIST' : input.source === 'PASS' ? 'PASS' : 'STAFF')
  const quien = input.actor.type === 'HUMAN' ? input.actor.staffId : (input.byStaffId ?? null)
  return { checkInMethod, checkedInByStaffId: checkInMethod === 'STAFF' || checkInMethod === 'KIOSK_LIST' ? quien : null }
}

/** hz:d46b99a0:D1 — el kiosco no registra llegadas ni corrige «No asistió» en una clase cancelada. */
export const CLASE_CANCELADA_MSG = 'La clase se canceló: esta llegada ya no se registra.'

/** El 409 de D1. Clase propia para que los caminos del kiosco la reconozcan sin comparar el texto. */
export class ClaseCanceladaError extends ConflictError {
  constructor() {
    super(CLASE_CANCELADA_MSG, RESERVATION_NOT_CHECKINABLE)
  }
}

/**
 * Candados del kiosco en el MISMO orden que la cancelación de la clase (clase → reservas): la fila de `ClassSession`
 * `FOR SHARE` y después la de `Reservation` `FOR UPDATE`. Al revés, un kiosco y una cancelación a la vez se bloquean
 * cruzados. La clase se lee sin candado para saber cuál bloquear: una reserva nunca cambia de clase (cambiar de clase es
 * cancelar y reservar otra, hz:ea4f509b:D2). Repetirlo en la misma transacción no hace daño (los candados ya son suyos).
 */
export async function bloquearClaseYReserva(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservationId: string,
  /**
   * hz:ea4f509b:D2 (Codex r3 #2): «Sí llegó» le devuelve su lugar a una reserva: toma la clase en exclusiva y la ESCRIBE (sin cambiar
   * nada), como un alta. Un alta o un cambio de clase que la esperaba ya no sigue con su foto de antes: su transacción serializable
   * falla y se repite viendo el lugar devuelto. Un candado de lectura sólo ordenaba los «Sí llegó» entre sí.
   */
  opciones: { escribirClase?: boolean } = {},
): Promise<{ classSessionId: string | null }> {
  const leida = await tx.reservation.findFirst({ where: { id: reservationId, venueId }, select: { classSessionId: true } })
  if (!leida) throw new NotFoundError('Reservación no encontrada')
  const classSessionId = leida.classSessionId ?? null
  let claseCancelada = false
  if (classSessionId) {
    const [clase] = opciones.escribirClase
      ? await tx.$queryRaw<{ status: string }[]>`
          UPDATE "ClassSession" SET "updatedAt" = "updatedAt" WHERE id = ${classSessionId} RETURNING status`
      : await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM "ClassSession" WHERE id = ${classSessionId} FOR SHARE`
    claseCancelada = clase?.status === 'CANCELLED'
  }
  const [fila] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
  if (!fila) throw new NotFoundError('Reservación no encontrada')
  // Sólo una llegada NUEVA a una clase cancelada es 409. Quien YA llegó (recepción la registró antes de cancelar) sigue
  // recibiendo «ya registrada», como antes de D1: si no, la llegada sin red de un kiosco viejo caía en los rechazos del
  // gerente aunque la asistencia estuviera (Codex, apps viejas r4 #1, antes de publicar #673).
  if (claseCancelada && fila.status !== 'CHECKED_IN') throw new ClaseCanceladaError()
  return { classSessionId }
}

/**
 * La transacción del kiosco. Abre con `withDeadlockRetry` (la misma llamada a `$transaction` de antes) porque el código bloquea
 * la ficha `Customer` (S5b), y «Sí llegó» escribe la clase (hz:ea4f509b:D2): un bloqueo mutuo se repite completo. Por eso los
 * cuerpos no tienen efectos fuera de la base.
 */
export async function enTxDelKiosco<T>(fn: (tx: TxConReintento) => Promise<T>): Promise<T> {
  return withDeadlockRetry(tx => fn(tx), { etiqueta: 'enTxDelKiosco' })
}

export interface CheckInResult<R = Reservation> {
  outcome: 'CHECKED_IN' | 'ALREADY_CHECKED_IN'
  /** Ya estaba, y la marcó ESTE toque: su primera respuesta se perdió. */
  repetida?: boolean
  reservation: R
  services: Array<{ id: string; name: string; price: Prisma.Decimal | null; duration: number | null }>
}

/**
 * Check-in PURO. Debe correr dentro de una transacción (el caller la abre): el CAS sobre el
 * estado, el statusLog y el ActivityLog son todo-o-nada. Nunca crea orden.
 *
 *   PENDING | CONFIRMED → CHECKED_IN
 *   CHECKED_IN          → mismo resultado, sin escribir (idempotente)
 *   NO_SHOW | CANCELLED | COMPLETED → 409 RESERVATION_NOT_CHECKINABLE
 *   KIOSK fuera de ventana → 422 CHECK_IN_OUTSIDE_WINDOW (antes de escribir)
 */
export async function checkInReservation(tx: Prisma.TransactionClient, cmd: CheckInCommand): Promise<CheckInResult> {
  // 🔴 Codex r5 #1: el candado de la fila PRIMERO. Leer, decidir y reescribir el statusLog es un leer-modificar-escribir: sin
  // candado, un QR y un «deshacer» que pasaran entre la lectura y el CAS dejaban volver a marcar la llegada deshecha y
  // borraban esos movimientos de la historia. El mismo orden que `undoNoShow` (candado de la reserva primero).
  // hz:d46b99a0:D1 — se toma antes la clase, como la cancelación (clase → reserva), y no se registra una llegada nueva en una
  // cancelada. Desde la fase 3 de la tarjeta de sellos (hz:ca384958:D4, r4 #2) vale para toda fuente, no sólo el kiosco: así
  // toda llegada marcada es de una clase vigente. Salvo el PASE: ya tomó la reserva `FOR UPDATE` (visit.service.ts) y pedir la
  // clase después quedaría reserva → clase, al revés que «Cancelar clase»; bajo ese candado sólo liga reservas vivas.
  if (cmd.source === 'PASS') {
    await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${cmd.reservationId} AND "venueId" = ${cmd.venueId} FOR UPDATE`
  } else {
    await bloquearClaseYReserva(tx, cmd.venueId, cmd.reservationId)
  }
  const current = await tx.reservation.findFirst({ where: { id: cmd.reservationId, venueId: cmd.venueId } })
  if (!current) throw new NotFoundError('Reservación no encontrada')
  const dicho = cmd.answersDepositQuestion ? await revisarRespuesta(tx, cmd, 'NOT_CHARGED') : null

  // El mismo toque otra vez (respuesta perdida, cola de un kiosco): lo dice la reserva, bajo su candado. Si la llegada que marcó sigue, «ya
  // estaba»; si se deshizo, no se marca otra que nadie tocó. Al kiosco, siempre «ya estaba»: su cola no tiene a quién preguntarle. El que
  // la encontró ya marcada no marcó nada y no se recuerda: repetido después de deshacerla, cuenta por primera vez (Codex r7 #2 y #3).
  const entries = Array.isArray(current.statusLog) ? (current.statusLog as StatusLogEntry[]) : []
  const mismoToque = entries.find(e =>
    cmd.opId
      ? e?.opId === cmd.opId
      : cmd.source === 'KIOSK' && e?.source === 'KIOSK' && e.status === 'CHECKED_IN' && e.at === cmd.now.toISOString(),
  )
  if (mismoToque) {
    const sigue =
      (current.status === 'CHECKED_IN' || current.status === 'COMPLETED') && current.checkedInAt?.toISOString() === mismoToque.at
    if (sigue || cmd.source === 'KIOSK') return { ...(await finish(tx, cmd, 'ALREADY_CHECKED_IN')), repetida: sigue && !!cmd.opId }
    if ((CHECKINABLE as string[]).includes(current.status))
      throw new ConflictError('Esa llegada ya se deshizo. Si ya llegó, márcala otra vez.', CHECK_IN_ALREADY_UNDONE)
  }
  // hz:ea4f509b:D2 (7-dic): una reserva cambiada de clase ya no admite llegada; quien la tenía abierta (panel, POS, lista del
  // kiosco) recibe 409 RESERVATION_CHANGED con la vigente, en vez del genérico «ya no admite check-in».
  if (current.changedToReservationId) throw await reservaCambiada(cmd.venueId, cmd.reservationId, tx)
  const decision = decideCheckIn(current.status)
  if (decision === 'NOT_CHECKINABLE') {
    if (dicho === 'NOT_CHARGED') return finish(tx, cmd, 'ALREADY_CHECKED_IN') // ya completada, y la misma respuesta
    throw new ConflictError(`No se puede marcar la llegada: ${laCitaEsta(current.status)}.`, RESERVATION_NOT_CHECKINABLE)
  }
  if (decision === 'ALREADY') {
    // hz:0e9fdf20:D4: una app vieja que repite «Llegó» sobre lo pagado al reservar sigue recibiendo «ya estaba»: ese 409 no lo conoce.
    if (cmd.source !== 'KIOSK' && cmd.source !== 'PASS' && (cmd.answersDepositQuestion || loPidioElPersonal(current)))
      await avisarCuentaSinAnticipo(tx, cmd)
    return finish(tx, cmd, 'ALREADY_CHECKED_IN')
  }

  if (cmd.source === 'KIOSK') {
    const settings = await getReservationSettings(cmd.venueId, tx)
    const noShowGraceMin = settings.scheduling.noShowGraceMin
    if (!evaluateKioskWindow({ startsAt: current.startsAt, now: cmd.now, noShowGraceMin })) {
      throw new ValidationError(
        'Tu llegada se puede registrar desde 20 minutos antes de tu clase hasta su inicio',
        CHECK_IN_OUTSIDE_WINDOW,
        {
          startsAt: current.startsAt,
          now: cmd.now,
          noShowGraceMin,
        },
      )
    }
  }

  const metodo = checkInMethodFor(cmd)
  const statusLog: StatusLogEntry[] = [
    ...entries,
    {
      status: 'CHECKED_IN',
      at: cmd.now.toISOString(),
      by: actorLabel(cmd.actor),
      source: cmd.source,
      method: metodo.checkInMethod,
      ...(cmd.opId ? { opId: cmd.opId } : {}),
    },
  ]

  // CAS: sólo gana quien encuentre la fila todavía en PENDING/CONFIRMED. Carrera con otro
  // check-in o con el job de no-show ⇒ exactamente un ganador; el perdedor relee y decide.
  const cas = await tx.reservation.updateMany({
    where: { id: cmd.reservationId, venueId: cmd.venueId, status: { in: CHECKINABLE } },
    data: {
      status: 'CHECKED_IN',
      checkedInAt: cmd.now,
      // Tarjeta de sellos (hz:ca384958:D4): la marca que procesa el barrido; sin cliente no hay a quién sellar. La hora del
      // SERVIDOR sólo la ordena en la fila; su identidad es la generación, que sube aquí mismo (código r3 #2: no depende del reloj).
      stampEligibleAt: current.customerId ? new Date() : null,
      stampProcessedAt: null,
      stampGeneration: { increment: 1 },
      statusLog: statusLog as unknown as Prisma.InputJsonValue,
      checkInMethod: metodo.checkInMethod,
      checkedInByStaffId: metodo.checkedInByStaffId,
    },
  })
  if (cas.count === 0) {
    const reread = await tx.reservation.findUniqueOrThrow({ where: { id: cmd.reservationId }, select: { status: true } })
    if (reread.status === 'CHECKED_IN') return finish(tx, cmd, 'ALREADY_CHECKED_IN')
    throw new ConflictError(`Ya no se puede marcar la llegada: ${laCitaEsta(reread.status)}.`, RESERVATION_NOT_CHECKINABLE)
  }

  // ActivityLog DENTRO de la tx: si falla, el check-in se revierte (sin rastro no hay check-in).
  const organizationId = await venueOrganizationId(tx, cmd.venueId)
  await tx.activityLog.create({
    data: {
      ...activityActorFields(cmd.actor, organizationId),
      venueId: cmd.venueId,
      action: 'RESERVATION_CHECKED_IN',
      entity: 'Reservation',
      entityId: cmd.reservationId,
      data: {
        status: 'CHECKED_IN',
        confirmationCode: current.confirmationCode,
        source: cmd.source,
        method: metodo.checkInMethod,
        ...(metodo.checkedInByStaffId ? { checkedInByStaffId: metodo.checkedInByStaffId } : {}),
      },
    },
  })

  // Conector de pases (modo ON_VENUE_CHECKIN): si el socio de un pase espera la confirmación del estudio, se encola
  // su validación en esta MISMA tx. Sólo en la transición: un check-in repetido no vuelve a avisar.
  await onVenueCheckIn(tx, cmd.reservationId, cmd.source)

  logger.info(`✅ [CHECK_IN] ${current.confirmationCode} ${current.status} → CHECKED_IN source=${cmd.source} by=${actorLabel(cmd.actor)}`)
  return finish(tx, cmd, 'CHECKED_IN')
}

const DEPOSIT_NOT_IN_ORDER = 'DEPOSIT_NOT_IN_ORDER'
/**
 * hz:0e9fdf20:D1 · Ya llegó y su cuenta viva no descuenta lo que pagó en línea: repetir «Llegó» no lo arregla, y decir «listo» lo escondería.
 * `yaSeIntento`: tampoco si quedó sin cuenta.
 */
async function avisarCuentaSinAnticipo(
  tx: Prisma.TransactionClient,
  { venueId, reservationId }: CheckInCommand,
  yaSeIntento = false,
): Promise<void> {
  const cita = await tx.reservation.findFirst({
    where: { id: reservationId, venueId, ...whereDepositoSinDecidir() },
    select: { depositRequestedAt: true },
  })
  if (!cita) return
  const palabra = palabraDelDeposito(cita)
  const id = await cuentaVivaDeLaLlegada(tx, { venueId, reservationId })
  const cuenta =
    id && (await tx.order.findFirst({ where: { id, venueId }, select: { id: true, orderNumber: true, reservationId: true, total: true } }))
  const salidas = `Di si ya le cobraron, o devuélvele el ${palabra}.`
  if (!cuenta) {
    if (!yaSeIntento) return
    const hubo = await tx.order.findFirst({ where: { reservationId, venueId, ...whereCuentaNoAnuladaPorElDeshacer }, select: { id: true } })
    const quePaso = hubo ? 'Su cuenta se canceló y no se pudo abrir otra' : 'No se pudo abrir su cuenta'
    throw new ConflictError(`${quePaso} con el ${palabra} descontado. ${salidas}`, DEPOSIT_NOT_IN_ORDER)
  }
  const { orderNumber } = cuenta
  let texto = `Su cuenta ${orderNumber} se abrió sin descontar el ${palabra}. Si todavía no le cobras, toca «Deshacer llegada» y vuelve a marcarla`
  // Deshacerla sólo cambia la cuenta que abrió la llegada, no la que hizo la caja.
  const suya = await cuentaQueAbrioLaLlegada(tx, { venueId, reservationId })
  const freno = suya && (await frenoParaDeshacer(tx, { venueId, reservationId }, suya)).freno
  if (cuenta.reservationId !== reservationId) texto = `Su cuenta ${orderNumber} se juntó con otra y no trae el ${palabra}. ${salidas}`
  else if (freno?.code === CHECK_IN_UNDO_ORDER_HAS_ITEMS)
    texto = `Su cuenta ${orderNumber} no trae el ${palabra} y ya no trae sólo lo de la reserva. ${salidas}`
  // En $0 no hay de dónde descontarlo: la que abriera la siguiente llegada nacería igual.
  else if (freno || !suya || cuenta.total.isZero()) texto = `Su cuenta ${orderNumber} no trae el ${palabra}. ${salidas}`
  throw new ConflictError(texto, DEPOSIT_NOT_IN_ORDER, { orderId: cuenta.id, orderNumber })
}

/**
 * hz:0e9fdf20:D1 · La llegada de quien contesta la pregunta, sin cuenta. Desde «No asistió» (su pago entró después) es la corrección de
 * «Sí llegó»: `correctionId` pide sus avisos después del commit. `yaRevisada`: contestaron que en la caja ya se cobró, y quien llama ya vio,
 * con la cita tomada, que toca corregirla.
 */
export async function registrarLlegada(
  tx: Prisma.TransactionClient,
  cmd: CheckInCommand,
  yaRevisada = false,
): Promise<{ llegada: CheckInResult; correctionId?: string }> {
  const { venueId, reservationId } = cmd
  const vista = await tx.reservation.findFirst({ where: { id: reservationId, venueId }, select: { status: true } })
  if (vista?.status !== 'NO_SHOW') return { llegada: await checkInReservation(tx, cmd) }
  await bloquearClaseYReserva(tx, venueId, reservationId, { escribirClase: true })
  if (!yaRevisada && !(await depositoSinDecidir(tx, { venueId, reservationId }))) return { llegada: await checkInReservation(tx, cmd) }
  const { undoNoShow } = await import('./undoNoShow.service')
  const { outcome, correction } = await undoNoShow(tx, { ...cmd, yaCobrada: yaRevisada })
  return outcome === 'UNDONE'
    ? { llegada: await finish(tx, cmd, 'CHECKED_IN'), correctionId: correction.id }
    : { llegada: await finish(tx, cmd, 'ALREADY_CHECKED_IN') }
}

/**
 * hz:0e9fdf20:D1 · Para la vista previa de «Todavía no le cobramos»: marca la llegada y se niega si con ella no se podría abrir su cuenta
 * con el anticipo descontado. Quien llama deshace la transacción.
 */
export async function ensayarQueNoLeCobranEnTx(tx: TxConReintento, cmd: CheckInCommand) {
  const { venueId, reservationId } = cmd
  const { llegada, correctionId } = await registrarLlegada(tx, cmd)
  const yaHuboCuenta =
    llegada.outcome === 'ALREADY_CHECKED_IN' &&
    (await tx.order.findFirst({ where: { reservationId, venueId, ...whereCuentaNoAnuladaPorElDeshacer }, select: { id: true } })) != null
  await avisarCuentaSinAnticipo(tx, cmd, yaHuboCuenta || !(await totalDeLaLlegada(tx, { venueId, reservationId }))?.gt(0))
  return { correctionId }
}

/** Los avisos de «Sí llegó»: después del commit y sin esperarlos. */
export const avisarLaCorreccion = async (correctionId?: string) => {
  if (correctionId) void (await import('./noShowNotices.service')).afterNoShowCorrection(correctionId)
}

async function finish(tx: Prisma.TransactionClient, cmd: CheckInCommand, outcome: CheckInResult['outcome']): Promise<CheckInResult> {
  const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: cmd.reservationId }, include: RESERVATION_INCLUDE })
  // Con la MISMA tx (auditoría 5): `attachServices` usaba el cliente global — otra conexión
  // abierta mientras la transacción sigue viva, fuera del snapshot y capaz de atascar el pool.
  const [withServices] = await resolveServicesMany([reservation], tx)
  const { services, ...rest } = withServices as any
  return { outcome, reservation: rest, services: services ?? [] }
}

export interface CheckInAndOpenOrderResponse {
  [key: string]: unknown
  services: CheckInResult['services']
  orderId: string | null
  orderCreated: boolean
  orderError?: typeof ORDER_CREATION_FAILED
  /**
   * hz:ea4f509b:D6 (B): `applied` = este toque registró la llegada (el POS imprime la comanda); `already` = ya estaba.
   * Entre cualquier número de llaves, personas o tablets, sólo UNA recibe `applied` (el CAS de [checkInReservation]). Repetir la
   * misma `Idempotency-Key` contesta otra vez `applied` mientras esa llegada siga: la primera respuesta se perdió y nadie imprimió
   * (el POS no imprime dos veces la misma llave).
   */
  outcome: 'applied' | 'already'
}

/**
 * COUNTER: check-in puro y después la orden TPV, FUERA de la tx. Respuesta PLANA (Android
 * espera los campos en la raíz, Reservation.kt:6).
 *
 *   orden nueva              → orderId, orderCreated:true
 *   orden viva preexistente  → orderId (la existente), orderCreated:false
 *   perdedor de carrera P2002→ orderId (la del ganador, releída fuera de tx), orderCreated:false
 *   creación falló           → orderId:null, orderCreated:false, orderError:'ORDER_CREATION_FAILED'
 *
 * Una orden preexistente NO es un error (se retira ORDER_ALREADY_EXISTS). El fallo de la orden
 * se traga (como hoy) pero deja rastro: logger.error + ActivityLog ORDER_FROM_RESERVATION_FAILED.
 */
export async function checkInReservationAndOpenOrder(cmd: CheckInCommand): Promise<CheckInAndOpenOrderResponse> {
  if (cmd.answersDepositQuestion) {
    const { llegada, correctionId } = await prisma.$transaction(tx => registrarLlegada(tx, cmd))
    await avisarLaCorreccion(correctionId)
    return abrirOrdenTrasLlegada(cmd, llegada)
  }
  const result =
    cmd.source === 'KIOSK'
      ? await enTxDelKiosco(tx => checkInReservation(tx, cmd))
      : await prisma.$transaction(tx => checkInReservation(tx, cmd))
  return abrirOrdenTrasLlegada(cmd, result)
}

/**
 * Lo que corre DESPUÉS de la transacción de la llegada: la orden TPV (o la viva), fuera de la tx.
 * hz:ea4f509b:D6 (Codex A3 #4): la llegada ya quedó guardada, así que nada de aquí la vuelve un error. Si truena (la consulta de
 * pases, releer la cuenta), contesta la llegada sin cuenta: un 500 borraría la llave y su repetición diría «already» sin comanda.
 */
export async function abrirOrdenTrasLlegada(
  cmd: CheckInCommand,
  result: CheckInResult<AnticipoDeLaCita | undefined>,
): Promise<CheckInAndOpenOrderResponse> {
  const anticipo = await cerrarLigaViva(cmd, result.reservation)
  if (anticipo) result = { ...result, reservation: { ...result.reservation, ...anticipo } }
  try {
    const abierta = await abrirOrden(cmd, result)
    // hz:0e9fdf20:D1: contestó «Todavía no le cobramos» y nadie descontó el anticipo. Si abrirla falló, eso ya lo dice `orderError`.
    if (cmd.answersDepositQuestion && !abierta.orderError) await avisarCuentaSinAnticipo(prisma, cmd, true)
    return abierta
  } catch (err: any) {
    if (err?.code === DEPOSIT_ALREADY_ANSWERED || err?.code === DEPOSIT_NOT_IN_ORDER) throw err
    logger.error(`[CHECK_IN] after check-in of reservation ${cmd.reservationId}: ${err?.message}`, { source: cmd.source })
    return {
      ...result.reservation,
      services: result.services,
      orderId: null,
      orderCreated: false,
      orderError: ORDER_CREATION_FAILED,
      outcome: result.outcome === 'CHECKED_IN' || result.repetida ? 'applied' : 'already',
    }
  }
}

export type LlegadaRegistrada = { outcome: CheckInResult['outcome'] | UndoNoShowResult['outcome']; reservation: AnticipoDeLaCita }

/**
 * Para las puertas que sólo registran la llegada (QR, teléfono, «Sí llegó»): si el CLIENTE ya pagó en línea, sea el anticipo que le pidió
 * el personal o el depósito de su reserva, abre su cuenta con él descontado; a los demás no les abre nada. hz:0e9fdf20:D1 y D4
 */
export async function abrirCuentaDelAnticipo(
  cmd: Pick<CheckInCommand, 'reservationId' | 'venueId' | 'actor' | 'source'>,
  llegada?: LlegadaRegistrada,
): Promise<{ orderId?: string; orderError?: string }> {
  const cita = await cerrarLigaViva(cmd, llegada?.reservation)
  if (!cita || !reservaTraeAnticipoPorAplicar(cita)) return {}
  const nueva = llegada?.outcome === 'CHECKED_IN' || llegada?.outcome === 'UNDONE'
  const { orderId, orderError } = await abrirOrdenTrasLlegada(
    { ...cmd, now: new Date() },
    { outcome: nueva ? 'CHECKED_IN' : 'ALREADY_CHECKED_IN', reservation: cita, services: [] },
  )
  return { ...(orderId ? { orderId } : {}), ...(orderError ? { orderError } : {}) }
}

/** ¿La llegada guardada sólo registró asistencia? Sólo la lista y el código del kiosco abren cuenta (QR y teléfono no; la corrección
 *  de un «No asistió» tampoco, aunque lleve el método de la lista). Sin reserva, también: el kiosco no abre nada.
 *  hz:0e9fdf20:D1 y D4: con algo pagado en línea, toda llegada la abre. */
async function llegadaSinIntentoDeCuenta(reservationId: string, venueId: string): Promise<boolean> {
  const r = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      checkInMethod: true,
      noShowCorrection: { select: { id: true } },
      depositStatus: true,
      depositAmount: true,
      depositSettledAt: true,
      refundStatus: true,
    },
  })
  if (r && reservaTraeAnticipoPorAplicar(r)) return false
  return !r || r.noShowCorrection != null || (r.checkInMethod !== 'KIOSK_LIST' && r.checkInMethod !== 'KIOSK_CODE')
}

async function abrirOrden(cmd: CheckInCommand, result: CheckInResult<AnticipoDeLaCita | undefined>): Promise<CheckInAndOpenOrderResponse> {
  const outcome = result.outcome === 'CHECKED_IN' || result.repetida ? 'applied' : 'already'
  // Conector de pases: la visita la paga el agregador; abrir una orden al precio de lista le cobraría al socio algo
  // que ya está pagado (spec §7). Misma respuesta plana, sin orden y sin error.
  const passBooking = await prisma.aggregatorBooking.findUnique({ where: { reservationId: cmd.reservationId }, select: { id: true } })
  if (passBooking) return { ...result.reservation, services: result.services, orderId: null, orderCreated: false, outcome }

  // 0.e — el kiosco reenvía su toque (cola sin red, doble toque). Ya registrada ⇒ se devuelve la orden viva y NUNCA se
  // abre otra: si la del primer toque se canceló, reabrirla sería cobrarle a la persona algo que el negocio ya anuló.
  // hz:ea4f509b:D6 (B): igual para RECEPCIÓN (otra tablet, otro toque): si ya hubo cuenta, no se reabre. Sólo se intenta
  // otra vez la que nunca nació (su primer intento falló).
  // hz:a3cf9914:D27: primero «¿ya hubo cuenta?» y DESPUÉS «¿cuál sigue viva?». Leídas al revés, la cuenta del ganador podía
  // guardarse entre las dos lecturas y el perdedor contestaba «ya hubo cuenta» con orderId null.
  // Codex c1 #5 (hz:fa9494ad:D14): el kiosco también reintenta la que nunca nació; antes contestaba «ya llegaste» sin cuenta para siempre.
  // Codex c2 #2: pero sólo la de una llegada que SÍ intentó abrirla (su lista o su código). La que sólo registró asistencia (QR,
  // teléfono, la corrección de un «No asistió») no abre cuenta desde el kiosco: se trata como «ya hubo cuenta», como antes de c1 #5. Salvo
  // que traiga algo pagado en línea (hz:0e9fdf20:D1 y D4).
  // Codex c4 #2: la cuenta que anuló «Deshacer llegada» es de la llegada anterior: no cuenta, y el reintento abre la de la vigente.
  if (result.outcome === 'ALREADY_CHECKED_IN') {
    const yaHuboCuenta =
      (await prisma.order.findFirst({
        where: { reservationId: cmd.reservationId, venueId: cmd.venueId, ...whereCuentaNoAnuladaPorElDeshacer },
        select: { id: true },
      })) != null ||
      (cmd.source === 'KIOSK' && (await llegadaSinIntentoDeCuenta(cmd.reservationId, cmd.venueId)))
    if (yaHuboCuenta) {
      // hz:e1c9f36f:D3: si su cuenta se juntó con otra, contesta con la que la recibió.
      const viva = await cuentaVivaDeLaLlegada(prisma, { reservationId: cmd.reservationId, venueId: cmd.venueId })
      return { ...result.reservation, services: result.services, orderId: viva, orderCreated: false, outcome }
    }
  }

  let orderId: string | null = null
  let orderCreated = false
  let orderError: typeof ORDER_CREATION_FAILED | undefined

  try {
    // hz:fa9494ad:D14: el anticipo pagado en línea entra a la cuenta como un pago «Pagado en línea». Su medio se asegura AQUÍ, fuera
    // de la transacción que abre la cuenta (crear una fila de catálogo dentro la haría chocar con otra llegada del mismo negocio).
    // Si no se puede asegurar, cae al catch: la cuenta no nace sin su anticipo y el siguiente toque lo intenta otra vez.
    const conAnticipo = await prisma.reservation.findFirst({
      where: { id: cmd.reservationId, venueId: cmd.venueId, depositStatus: 'PAID' },
      select: { id: true },
    })
    if (conAnticipo) await ensureReservationPrepaymentTender(prisma, cmd.venueId)
    const created = await withSerializableRetry(
      async tx => {
        const cuenta = await abrirCuentaDeLaLlegadaEnTx(tx, {
          reservationId: cmd.reservationId,
          venueId: cmd.venueId,
          createdByStaffId: cmd.actor.type === 'HUMAN' ? cmd.actor.staffId : null,
          noReabrirAnulada: result.outcome === 'ALREADY_CHECKED_IN',
        })
        // hz:0e9fdf20:D1: otra respuesta entró después de guardar la llegada: gana ella y esta cuenta no nace.
        if (cmd.answersDepositQuestion) await revisarRespuesta(tx, cmd, 'NOT_CHARGED')
        return cuenta
      },
      // El cierre de la cuenta (`settleStandalonePaymentInTx`) exige una transacción que también repite un interbloqueo.
      {
        timeoutMs: ORDER_LOCK_WAIT_BUDGET.timeout,
        maxWaitMs: ORDER_LOCK_WAIT_BUDGET.maxWait,
        reintentarInterbloqueo: true,
        etiqueta: 'abrirOrden',
      },
    )
    orderId = created?.orderId ?? null
    orderCreated = created?.created ?? false
  } catch (err: any) {
    if (err?.code === DEPOSIT_ALREADY_ANSWERED) throw err
    // P2002 sobre el índice parcial de reservationId = perdimos la carrera contra otro
    // check-in que ya abrió la orden: releer la viva y devolverla (no es un error).
    if (err?.code === 'P2002' && String(err?.meta?.target ?? '').includes('reservationId')) {
      // hz:e1c9f36f:D3: la ganadora pudo juntarse con otra en la ventana: se contesta con la que la recibió.
      const alive = await cuentaVivaDeLaLlegada(prisma, { reservationId: cmd.reservationId, venueId: cmd.venueId })
      orderId = alive
      orderCreated = false
      if (!alive) {
        // Chocamos con el índice pero la orden ganadora ya no está viva (se canceló en la
        // ventana). No lo disfrazamos de "sin orden": es un fallo de creación con rastro.
        orderError = ORDER_CREATION_FAILED
        logger.error(`[CHECK_IN] P2002 on reservation ${cmd.reservationId} but no alive order found on re-read`, { source: cmd.source })
      }
    } else {
      orderError = ORDER_CREATION_FAILED
      logger.error(`[CHECK_IN] Order auto-create failed for reservation ${cmd.reservationId}: ${err?.message}`, { source: cmd.source })
      try {
        const organizationId = await venueOrganizationId(prisma, cmd.venueId)
        await prisma.activityLog.create({
          data: {
            ...activityActorFields(cmd.actor, organizationId),
            venueId: cmd.venueId,
            action: 'ORDER_FROM_RESERVATION_FAILED',
            entity: 'Reservation',
            entityId: cmd.reservationId,
            data: { source: cmd.source, error: String(err?.message ?? err) },
          },
        })
      } catch (logErr) {
        logger.error('[CHECK_IN] ORDER_FROM_RESERVATION_FAILED could not be logged', {
          reservationId: cmd.reservationId,
          err: (logErr as Error)?.message,
        })
      }
    }
  }

  return {
    ...result.reservation,
    services: result.services,
    orderId,
    orderCreated,
    ...(orderError ? { orderError } : {}),
    outcome,
  }
}

export interface UndoCheckInCommand {
  reservationId: string
  venueId: string
  actor: CheckInActor
  source: CheckInSource
  now: Date
  reason?: string
  /** La `checkedInAt` que enseñaba la pantalla: si la reserva ya trae OTRA llegada, no se toca (Codex r1 #7). Sin ella, la vigente. */
  llegadaVista?: Date
  /** La cuenta que se enseñó antes de confirmar (`null` = ninguna): si al tomarla ya es otra, no se cancela lo que nadie vio (r3 #2). */
  cuentaVista?: string | null
  /** Pasó sin el permiso de cancelar cuentas porque no lo necesitaba: con su cuenta ya tomada se vuelve a preguntar (Codex código r1 #2). */
  sinPermisoDeCancelar?: boolean
  /** Correrlo todo y deshacerlo (`ensayarDeshacerLlegada`). */
  ensayo?: true
  /** `operationHash` de lo que enseñó `ensayarDeshacerLlegada`. Si al guardar no es eso mismo, no se guarda nada. */
  visto?: string
}

/** hz:39ee10e9:D9 · Lo que se va con una llegada: se enseña antes de confirmar y se compara al guardar. */
export interface LoQueSeDeshace {
  queda: ReservationStatus
  /** `seCancela: false`: ya cerrada y sin dinero adentro, se queda como historia y deja de ser de la reserva. */
  cuenta: {
    orderNumber: string
    total: number
    seCancela: boolean
    /** Traía lo que pagó en línea: se anula ahí y sigue pagado en la reserva. */
    conPagoEnLinea: boolean
    /** Lo que había salido con esa cuenta y regresa. */
    existencias: Array<{ name: string; cantidad: Prisma.Decimal; unidad: string | null }>
  } | null
  sellos: number
  /** Lo que gana o pierde de lo que tenía por usar: canjes de esa cuenta que regresan, y el premio que dependía de su sello. */
  puntosQueRegresan: number
  premiosQueRegresan: string[]
  premiosQueSeVan: string[]
}

/** Lo que lanza un ensayo al terminar: deshace su transacción. */
class EnsayoDeDeshacer extends Error {
  constructor(readonly deshecho: LoQueSeDeshace) {
    super('Ensayo de deshacer la llegada: no se escribió nada')
  }
}

export interface UndoCheckInResult<R = any> {
  outcome: 'UNDONE' | 'ALREADY_UNDONE'
  reservation: R
  /** Completo sólo en un ensayo o con `visto`; el panel y las apps no lo usan. */
  deshecho?: Pick<LoQueSeDeshace, 'queda' | 'cuenta'> & Partial<LoQueSeDeshace>
  /** hz:nube0000:na59c6c6: la cuenta que se fue con la llegada, para avisar después del commit (`deshacerLlegada`). */
  cuentaCancelada?: CuentaDeLaLlegadaCancelada | null
}
/** Por lo que se niega «Deshacer llegada». Cerrada y sin dinero adentro (en $0, o devuelta completa) se suelta, traiga lo que traiga. */
const seSuelta = (cuenta: { paymentStatus: string }, conAnticipo: boolean) => !conAnticipo && esVentaCerrada(cuenta.paymentStatus)
const yaNoTraeSoloLoReservado = async (
  tx: Prisma.TransactionClient,
  venueId: string,
  cuenta: { id: string; paymentStatus: string },
  conAnticipo = false,
) => !seSuelta(cuenta, conAnticipo) && !(await traeSoloLoReservado(tx, { venueId, orderId: cuenta.id }))

type CuentaDeLaLlegadaCancelada = Parameters<typeof publishCancelledOrder>[1] & { orderNumber: string; regresoExistencias?: boolean }
const MOTIVO_LLEGADA_DESHECHA = 'Se deshizo la llegada'

/**
 * Por lo que se niega «Deshacer llegada» (el error que contesta) o el anticipo que se anula con ella. `cuenta`: la que abrió la llegada.
 * Lo pregunta también quien va a mandar a alguien a ese botón (hz:0e9fdf20:D1). Un cobro que la terminal no termina no va aquí: es esperar.
 */
async function frenoParaDeshacer(
  tx: Prisma.TransactionClient,
  cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>,
  cuenta: CuentaDeLaLlegada | null,
): Promise<{ freno?: ConflictError; anticipo?: AnticipoDeLaLlegada }> {
  // Cancelar una clase ya no toca a quien llegó: deshacerla la dejaría «Confirmada» en una clase que no va a haber. El rechazo de un pase
  // sí la regresa.
  const suya = { some: { id: cmd.reservationId, venueId: cmd.venueId, aggregatorBooking: { is: null } } }
  if (await tx.classSession.count({ where: { status: 'CANCELLED', reservations: suya } }))
    return { freno: new ConflictError('La clase se canceló: esta llegada ya no se puede deshacer.', CHECK_IN_UNDO_NOT_APPLICABLE) }

  // 🔴 D4: una llegada que corrigió un «No asistió» ya re-descontó la clase. Si volviera a CONFIRMED, una cancelación o
  // un nuevo «No asistió» la devolvería otra vez. Aquí, y no en una ruta: lo comparten panel, POS, MCP y pases.
  if (await tx.reservationNoShowCorrection.findUnique({ where: { reservationId: cmd.reservationId }, select: { id: true } })) {
    return { freno: new ConflictError('Esta llegada corrigió un “No se presentó”: no se puede deshacer.', CHECK_IN_UNDO_NOT_APPLICABLE) }
  }

  // hz:e1c9f36f:D3: si su cuenta ya se juntó con otra, el servicio se cobra allá. Deshacer dejaría ese cobro colgando de una cita «sin
  // llegada», y la llegada siguiente abría otra cuenta: la misma cita cobrada dos veces.
  const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId: cmd.reservationId, venueId: cmd.venueId })
  if (unida) {
    const texto = 'no se puede deshacer la llegada'
    return {
      freno: new ConflictError(textoDeCuentaUnida(unida.destino, { siSeCobraAhi: texto, siNo: texto }), CHECK_IN_UNDO_NOT_APPLICABLE, {
        orderId: unida.destino?.id ?? null,
      }),
    }
  }
  // Lo separado se cobraría dos veces: ahí y en la llegada siguiente. El aviso dice dónde quedó y nada más: devolver o cancelar esa cuenta
  // entera puede tocar lo de otra persona (Codex código r5 #1-#3).
  const aparte = await loSuyoEnOtraCuenta(tx, cmd)
  if (aparte)
    return {
      freno: new ConflictError(
        `Su cuenta se separó o se juntó con otra (${aparte.orderNumber}): mientras siga así, la llegada no se puede deshacer.`,
        CHECK_IN_UNDO_NOT_APPLICABLE,
        { orderId: aparte.id, orderNumber: aparte.orderNumber },
      ),
    }
  // 🔴 Dinero primero: si la llegada ya se cobró, esto no se deshace. hz:fa9494ad:D14: el anticipo «Pagado en línea» no es un cobro de la
  // llegada (se anula abajo, sin mover dinero), y un cobro real ya devuelto completo tampoco frena.
  const { cobroVivo, anticipos } = await cobrosDeLaLlegada(tx, cmd)
  const anticipo = anticipos[0]
  if (cobroVivo) return { freno: cobroRegistrado(cobroVivo) }
  // Sin transacción con reintento (el rechazo de un pase), con dos anticipos o fuera de la cuenta viva (no deberían existir): el
  // rechazo de siempre.
  if (anticipo && (anticipos.length > 1 || anticipo.orderId !== cuenta?.id)) return { freno: cobroRegistrado(anticipo.orderId) }
  if (cuenta && (await yaNoTraeSoloLoReservado(tx, cmd.venueId, cuenta, !!anticipo)))
    return {
      freno: new ConflictError(
        `Su cuenta ${cuenta.orderNumber} ya no trae sólo lo de la reserva: mientras siga así, la llegada no se puede deshacer.`,
        CHECK_IN_UNDO_ORDER_HAS_ITEMS,
        { orderId: cuenta.id, orderNumber: cuenta.orderNumber },
      ),
    }
  return { anticipo }
}

/**
 * D16 — deshacer un check-in.
 *
 * El kiosco es autoservicio: tarde o temprano alguien toca el nombre de al lado. Sin esto,
 * `CHECKED_IN` es una puerta de un solo sentido y la clase queda con un presente que nunca
 * llegó (y, del otro lado, un no-show que sí vino).
 *
 * Vuelve al estado que la PROPIA bitácora de la reserva dice que tenía antes del check-in
 * —no a un `CONFIRMED` inventado—, porque una reserva que estaba en `PENDING` debe regresar
 * a `PENDING` o se estaría confirmando sola de rebote.
 *
 * 🔴 Se planta cuando el check-in abrió una orden y esa orden YA se cobró: revertir dejaría
 * un cobro colgando de una reserva que afirma que nadie vino. Ese caso lo resuelve un
 * reembolso, no un undo — y el error lo dice en vez de romper el cuadre en silencio.
 *
 * hz:nube0000:na59c6c6: la cuenta que abrió la llegada, si sigue sin cobrar, se cancela aquí mismo (`cancelarCuentaDeLaLlegadaEnTx`):
 * antes se quedaba abierta en la caja, por cobrar, de alguien que no llegó. Lo que se vendió en la caja ANTES de llegar («Inscribir y
 * cobrar») no lo abrió la llegada: ni frena ni se toca.
 *
 * hz:fa9494ad:D14: el anticipo «Pagado en línea» que la llegada aplicó a su cuenta NO frena: se anula sin mover dinero y la cuenta
 * se cancela en la misma transacción (`anularAnticipoDeLaLlegadaEnTx`); el depósito sigue pagado en la reserva.
 */
export async function undoCheckIn(
  tx: Prisma.TransactionClient,
  cmd: UndoCheckInCommand,
  /** hz:fa9494ad:D14: la MISMA transacción, abierta con reintento. Sin ella, una llegada con anticipo se rechaza como hoy. */
  conReintento?: TxConReintento,
): Promise<UndoCheckInResult> {
  // Codex c1 #1: el MISMO candado de la fila de la reserva que la apertura de su cuenta (`abrirCuentaDeLaLlegadaEnTx`), antes de leer
  // nada: el estado, las cuentas y los cobros de abajo ya ven la cuenta (y su anticipo) que esa apertura acaba de guardar.
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${cmd.reservationId} AND "venueId" = ${cmd.venueId} FOR UPDATE`
  const current = await tx.reservation.findFirst({ where: { id: cmd.reservationId, venueId: cmd.venueId } })
  if (!current) throw new NotFoundError('Reservación no encontrada')

  // Ya deshecho (o nunca marcado): idempotente, como el propio check-in.
  if (current.status !== 'CHECKED_IN') {
    if ((CHECKINABLE as string[]).includes(current.status)) {
      const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: cmd.reservationId }, include: RESERVATION_INCLUDE })
      return { outcome: 'ALREADY_UNDONE', reservation }
    }
    throw new ConflictError(`No se puede deshacer la llegada: ${laCitaEsta(current.status)}.`, CHECK_IN_UNDO_NOT_APPLICABLE)
  }

  // Respuesta perdida, la clienta vuelve a llegar y el reintento sale de la pantalla vieja: no se borra la llegada nueva.
  if (cmd.llegadaVista && current.checkedInAt?.getTime() !== cmd.llegadaVista.getTime()) {
    throw new ConflictError('Esta reserva ya tiene otra llegada más nueva. Revísala y vuelve a intentar.', CHECK_IN_UNDO_NOT_APPLICABLE)
  }

  // Su cuenta se toma ANTES de leerla: su dinero, su unión y sus productos ya no cambian hasta guardar (Codex código r1 #7). Sin
  // transacción con reintento (el rechazo de un pase) no hay cuenta que cancelar: la llegada de un pase no abre ninguna.
  const cuenta = conReintento ? await tomarCuentaDeLaLlegadaEnTx(conReintento, cmd) : null
  if (cmd.cuentaVista !== undefined && cmd.cuentaVista !== (cuenta?.id ?? null))
    throw new ConflictError('La cuenta de esta llegada cambió. Revísala y vuelve a intentar.', CHECK_IN_UNDO_NOT_APPLICABLE)

  const { freno, anticipo } = await frenoParaDeshacer(tx, cmd, cuenta)
  if (freno) throw freno
  const cerrada = !!cuenta && seSuelta(cuenta, !!anticipo)
  // Una tarjeta que la terminal todavía cobra (o aprobó y falta registrar) es de ESTA cuenta: ni se cancela ni se suelta de la reserva.
  if (cuenta) {
    const { assertNoLiveTerminalCharge } = await import('@/services/shared/orderCancelGuard')
    await assertNoLiveTerminalCharge(
      tx,
      { venueId: cmd.venueId, orderId: cuenta.id },
      {
        mensaje: `Su cuenta ${cuenta.orderNumber} tiene un cobro en la terminal que todavía no termina. Espera y vuelve a intentar.`,
        detallesExtra: { orderId: cuenta.id },
      },
    )
  }
  if (cmd.sinPermisoDeCancelar && cmd.actor.type === 'HUMAN') {
    // La llegada abre su cuenta un instante después de guardarse: al comprobar el permiso todavía no estaba.
    if (await deshacerCancelaCuentaAjena({ ...cmd, staffId: cmd.actor.staffId }, tx))
      throw new ConflictError('La cuenta de esta llegada se acaba de abrir. Vuelve a intentar.', CHECK_IN_UNDO_NOT_APPLICABLE)
  }

  // El estado previo: `confirmedAt` dice si estaba confirmada (lo escriben todos los que confirman y nadie lo borra; el pago en línea
  // confirma sin anotarlo en la bitácora, Codex r1 #3). Si no lo dice, la última entrada de la bitácora ANTES del CHECKED_IN.
  const entries = Array.isArray(current.statusLog) ? (current.statusLog as StatusLogEntry[]) : []
  const estados = entries.map(e => e.status)
  const llego = estados.lastIndexOf('CHECKED_IN')
  const previous = estados
    .slice(0, llego >= 0 ? llego : undefined)
    .reverse()
    .find(e => (CHECKINABLE as string[]).includes(e))
  const target = (current.confirmedAt ? 'CONFIRMED' : (previous ?? 'CONFIRMED')) as ReservationStatus

  const statusLog: StatusLogEntry[] = [
    ...entries,
    // Sin motivo, el historial de la reserva diría sólo «Confirmada» otra vez.
    {
      status: target,
      at: cmd.now.toISOString(),
      by: actorLabel(cmd.actor),
      source: cmd.source,
      reason: cmd.reason ?? MOTIVO_LLEGADA_DESHECHA,
    },
  ]

  // CAS: sólo gana quien todavía la encuentre en CHECKED_IN y SIN corrección de «No asistió» (red por si la corrección
  // se confirmó entre el chequeo de arriba y aquí).
  const cas = await tx.reservation.updateMany({
    where: { id: cmd.reservationId, venueId: cmd.venueId, status: 'CHECKED_IN', noShowCorrection: { is: null } },
    data: {
      status: target,
      checkedInAt: null,
      checkInMethod: null,
      checkedInByStaffId: null,
      // hz:0e9fdf20:D1: «Le cobramos sólo lo que faltaba» se deshace con su llegada: la pregunta vuelve.
      depositSettledAt: null,
      // Tarjeta de sellos (hz:ca384958:D4): sin llegada no hay sello que dar; el barrido ya no la toma.
      stampEligibleAt: null,
      statusLog: statusLog as unknown as Prisma.InputJsonValue,
    },
  })
  if (cas.count === 0) {
    throw new ConflictError(
      'La reserva cambió mientras se deshacía la llegada. Revísala y vuelve a intentar.',
      CHECK_IN_UNDO_NOT_APPLICABLE,
    )
  }

  const deshecha = [ETIQUETA_LLEGADA_DESHECHA, etiquetaDeSuLlegadaDeshecha(cmd.reservationId)]
  // Una venta cerrada no se cancela (movería reportes ya leídos): queda como historia y la siguiente llegada abre la suya. Ligada, la
  // clienta pasaría sin pagar (Codex código r1 #6).
  if (cerrada)
    await tx.order.update({
      where: { id: cuenta.id, venueId: cmd.venueId },
      data: { reservationId: null, tags: { push: deshecha } },
      select: { id: true },
    })
  const cuentaCancelada =
    conReintento && cuenta && !cerrada ? await cancelarCuentaDeLaLlegadaEnTx(conReintento, cmd, cuenta, anticipo) : null
  // Todo lo ya cancelado es de la llegada que se deshace, también lo que alguien canceló a mano antes (Codex r1 #6): no frena la cuenta de
  // la siguiente.
  if (conReintento)
    await tx.order.updateMany({
      where: {
        reservationId: cmd.reservationId,
        venueId: cmd.venueId,
        status: { in: ALIVE_ORDER_EXCLUDED_STATUSES },
        ...whereCuentaNoAnuladaPorElDeshacer,
      },
      data: { tags: { push: deshecha } },
    })

  const organizationId = await venueOrganizationId(tx, cmd.venueId)
  await tx.activityLog.create({
    data: {
      ...activityActorFields(cmd.actor, organizationId),
      venueId: cmd.venueId,
      action: 'RESERVATION_CHECK_IN_UNDONE',
      entity: 'Reservation',
      entityId: cmd.reservationId,
      data: {
        from: 'CHECKED_IN',
        to: target,
        confirmationCode: current.confirmationCode,
        source: cmd.source,
        reason: cmd.reason ?? null,
        ...(cuentaCancelada ? { cancelledOrderId: cuentaCancelada.orderId, cancelledOrderNumber: cuentaCancelada.orderNumber } : {}),
        ...(cerrada ? { releasedOrderId: cuenta.id, releasedOrderNumber: cuenta.orderNumber } : {}),
      },
    },
  })

  if (!cmd.ensayo)
    logger.info(`↩️ [CHECK_IN] ${current.confirmationCode} CHECKED_IN → ${target} (undo) source=${cmd.source} by=${actorLabel(cmd.actor)}`)

  const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: cmd.reservationId }, include: RESERVATION_INCLUDE })
  const deshecho = {
    queda: target,
    cuenta: cuenta && {
      ...{ orderNumber: cuenta.orderNumber, total: Number(cuenta.total), seCancela: !cerrada, conPagoEnLinea: !!anticipo },
      existencias: [],
    },
  }
  return { outcome: 'UNDONE', reservation, cuentaCancelada, deshecho }
}

type ConLoDeshecho = Omit<UndoCheckInResult, 'deshecho'> & { deshecho?: LoQueSeDeshace }

const cobroRegistrado = (orderId: string) =>
  new ConflictError('Esta reserva ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.', CHECK_IN_UNDO_HAS_PAYMENT, {
    orderId,
  })

type AnticipoDeLaLlegada = { orderId: string; paymentId: string }

const COBROS_DE_LA_CUENTA = {
  where: { status: 'COMPLETED' },
  select: {
    id: true,
    type: true,
    status: true,
    amount: true,
    tipAmount: true,
    processorData: true,
    tenderType: { select: { systemKind: true } },
  },
} satisfies Prisma.Order$paymentsArgs
type CobroDeLaCuenta = Prisma.PaymentGetPayload<typeof COBROS_DE_LA_CUENTA>

/**
 * Los cobros con dinero adentro: los que sus devoluciones no cubren completos (las filas REFUND de la misma cuenta y el acumulado del
 * cobro). Sin importe legible cuenta: nunca se da por devuelto lo que no se puede medir. Uno de $0 («Cerrar cuenta ($0.00)» de una clase
 * pagada con paquete) no movió dinero.
 */
function cobrosConDinero(payments: CobroDeLaCuenta[]): CobroDeLaCuenta[] {
  const devoluciones = payments.filter(p => p.type === 'REFUND')
  return payments.filter(p => {
    if (p.type === 'REFUND') return false
    const total = aCentavos(p.amount) + aCentavos(p.tipAmount)
    if (total === 0 && p.amount != null) return false
    const filas = devoluciones.filter(r => (r.processorData as { originalPaymentId?: unknown } | null)?.originalPaymentId === p.id)
    return total <= 0 || total - centavosYaDevueltos({ processorData: p.processorData, filas }) > 0
  })
}

/**
 * hz:nube0000:na59c6c6 · En qué otra cuenta quedó algo de lo que nació con esta llegada (se separó, o se juntó después con otra), aunque
 * ahí lo hayan anulado (lo dice su lápida). Cuenta quede como quede: a una cancelada todavía le puede entrar el efectivo que una caja sin
 * internet no ha subido, y la llegada siguiente volvería a cobrar lo mismo (Codex r6 #1, r7 #5 y #6, r8 #1). Las que soltó o canceló un
 * deshacer anterior de ESTA reserva son historia.
 */
async function loSuyoEnOtraCuenta(
  db: Pick<Prisma.TransactionClient, 'order' | '$queryRaw'>,
  { venueId, reservationId }: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>,
) {
  const marcas = marcasDeLaLlegada(reservationId)
  const otraQue = (where: Prisma.OrderWhereInput) =>
    db.order.findFirst({
      where: {
        venueId,
        ...where,
        OR: [{ reservationId: null }, { reservationId: { not: reservationId } }],
        NOT: { tags: { has: etiquetaDeSuLlegadaDeshecha(reservationId) } },
      },
      select: { id: true, orderNumber: true },
    })
  const loTrae = await otraQue({ items: { some: { externalId: { in: marcas } } } })
  if (loTrae) return loTrae
  const { consultaDeLapidasDelNegocio } = await import('@/services/tpv/order.tpv.service')
  const anulado = await db.$queryRaw<{ orderId: string }[]>(consultaDeLapidasDelNegocio(venueId, marcas))
  return anulado.length > 0 ? otraQue({ id: { in: anulado.map(a => a.orderId) } }) : null
}

/**
 * hz:fa9494ad:D14 · Los cobros de la cuenta que abrió la llegada, en lo que frena y el anticipo que se anula: un cobro real con dinero
 * adentro frena; el anticipo «Pagado en línea» con algo por anular es `anticipos` (uno ya anulado, en un reintento, ya no cuenta).
 */
async function cobrosDeLaLlegada(
  tx: Pick<Prisma.TransactionClient, 'order'>,
  cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>,
): Promise<{ cobroVivo?: string; anticipos: AnticipoDeLaLlegada[] }> {
  const orders = await tx.order.findMany({
    where: { venueId: cmd.venueId, ...whereCuentaDeLaLlegada(cmd.reservationId) },
    select: { id: true, payments: COBROS_DE_LA_CUENTA },
    take: 100, // Sólo cuida la consulta: son una o dos.
  })
  const anticipos: AnticipoDeLaLlegada[] = []
  for (const order of orders) {
    for (const p of cobrosConDinero(order.payments)) {
      if (!isReservationPrepaymentTenderKind(p.tenderType?.systemKind)) return { cobroVivo: order.id, anticipos }
      anticipos.push({ orderId: order.id, paymentId: p.id })
    }
  }
  return { anticipos }
}

/** hz:nube0000:na59c6c6 · La cuenta viva que abrió la llegada, nunca una venta de la caja ni la que la recibió al juntarse. */
export const cuentaQueAbrioLaLlegada = (db: Pick<Prisma.TransactionClient, 'order'>, a: { reservationId: string; venueId: string }) =>
  db.order.findFirst({
    where: { venueId: a.venueId, ...whereCuentaDeLaLlegada(a.reservationId), status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } },
    select: { id: true, orderNumber: true, paymentStatus: true, total: true },
  })
type CuentaDeLaLlegada = NonNullable<Awaited<ReturnType<typeof cuentaQueAbrioLaLlegada>>>

/**
 * hz:nube0000:na59c6c6 · Esa cuenta, ya TOMADA: comandas → cuenta, el orden de su cancelación. Se relee después del candado: mientras se
 * esperaba, otra persona pudo cobrarla, juntarla o cancelarla.
 */
async function tomarCuentaDeLaLlegadaEnTx(
  tx: TxConReintento,
  cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>,
): Promise<CuentaDeLaLlegada | null> {
  const { venueId } = cmd
  const vista = await cuentaQueAbrioLaLlegada(tx, cmd)
  if (!vista) return null
  const { cuentasDeSusComandas, tomarCandadoDeComandas } = await import('@/services/kds/kitchenTicketAuthoring.service')
  const { lockOrdersForUpdate } = await import('@/services/shared/tableOrderLock')
  for (const id of [...(await cuentasDeSusComandas(tx, venueId, vista.id))].sort()) await tomarCandadoDeComandas(tx, id)
  await lockOrdersForUpdate(tx, { venueId, orderIds: [vista.id] })
  return cuentaQueAbrioLaLlegada(tx, cmd)
}

/**
 * hz:nube0000:na59c6c6 · La cuenta que abrió la llegada se va con ella, en la transacción del deshacer y después de su CAS (reserva →
 * cuenta → cobro). Con el anticipo «Pagado en línea» la cancela `anularAnticipoDeLaLlegadaEnTx`.
 */
async function cancelarCuentaDeLaLlegadaEnTx(
  tx: TxConReintento,
  cmd: UndoCheckInCommand,
  cuenta: CuentaDeLaLlegada,
  anticipo: AnticipoDeLaLlegada | undefined,
): Promise<CuentaDeLaLlegadaCancelada> {
  let cancelada: Omit<CuentaDeLaLlegadaCancelada, 'orderNumber'>
  if (anticipo) {
    cancelada = await anularAnticipoDeLaLlegadaEnTx(tx, cmd, anticipo)
  } else {
    const { cancelOrderInTransaction } = await import('@/services/mobile/order.mobile.service')
    const staffId = cmd.actor.type === 'HUMAN' ? cmd.actor.staffId : undefined
    cancelada = await cancelOrderInTransaction(tx, cmd.venueId, cuenta.id, MOTIVO_LLEGADA_DESHECHA, staffId, undefined, {
      abonosYaDevueltos: true,
    })
  }
  return { ...cancelada, orderNumber: cuenta.orderNumber }
}

type PorQueNoSeAnula = 'COBRO' | 'EN_CURSO' | 'FACTURA' | 'GLOBAL'
const POR_DESHACER = {
  motivo: MOTIVO_LLEGADA_DESHECHA,
  nota: 'Anticipo pagado en línea anulado al deshacer la llegada',
  camino: 'undoCheckIn',
  rechazo: (orderId: string, _porque: PorQueNoSeAnula): ConflictError => cobroRegistrado(orderId),
}
/** `palabra`: «anticipo» o «depósito», según quién lo pidió (hz:0e9fdf20:D4). */
export const motivoDeDevolver = (palabra: string) => `Se devolvió el ${palabra}`
const NO_SE_DEVUELVE_CON: Record<PorQueNoSeAnula, (palabra: string) => string> = {
  COBRO: () => 'Esta cuenta ya tiene un cobro. Haz el reembolso desde la cuenta',
  EN_CURSO: () => 'Esta cuenta tiene un cobro en curso. Espera a que termine',
  FACTURA: () => 'Esta cuenta ya se facturó. Cancela la factura y vuelve a intentarlo',
  // hz:0e9fdf20:D1: la global sigue nombrando a la cuenta aunque se cancele (`cfdiGlobalOrden`): el negocio no tiene cómo soltarla.
  GLOBAL: palabra => `Esta cuenta ya va en una factura global. Escríbenos para devolver el ${palabra}`,
}
const porDevolver = (palabra: string): typeof POR_DESHACER => ({
  motivo: motivoDeDevolver(palabra),
  nota: `${palabra[0].toUpperCase()}${palabra.slice(1)} pagado en línea anulado para devolverlo`,
  camino: 'devolverAnticipo',
  rechazo: (orderId, porque) => new ConflictError(NO_SE_DEVUELVE_CON[porque](palabra), 'DEPOSIT_ORDER_HAS_PAYMENT', { orderId }),
})

/** Lo que todavía no es dinero firme o ya se facturó frena igual que un cobro: un cobro por confirmar y una factura viva. */
async function revisarQueNoTraigaNadaEnCurso(
  db: Prisma.TransactionClient,
  { venueId, orderId }: { venueId: string; orderId: string },
  rechazo: typeof POR_DESHACER.rechazo,
): Promise<void> {
  const enCurso = await db.payment.count({ where: { venueId, orderId, status: { in: ['PENDING', 'PROCESSING'] } } })
  const facturas = await db.cfdi.count({
    where: { venueId, orderId, status: { notIn: ['CANCELLED', 'VALIDATION_FAILED', 'STAMP_FAILED'] } },
  })
  const enGlobal = await db.cfdiGlobalOrden.count({ where: { orderId, cfdi: { venueId } } })
  if (enCurso > 0) throw rechazo(orderId, 'EN_CURSO')
  if (enGlobal > 0) throw rechazo(orderId, 'GLOBAL')
  if (facturas > 0) throw rechazo(orderId, 'FACTURA')
}

/**
 * hz:fa9494ad:D14 · Anula el anticipo «Pagado en línea» que la llegada aplicó a su cuenta y cancela esa cuenta, en la transacción del
 * deshacer. El dinero no sale ni toca caja: una devolución `INHERIT_ORIGINAL` del cobro (sin turno, `EXTERNAL_RECORDED`) que revierte sus
 * efectos (comisión, lealtad, referidos), y el depósito sigue PAGADO en la reserva (cancelarla lo devuelve como hoy). Cualquier rechazo
 * de aquí revierte todo, también el CAS de la reserva. Molde: `returnGiftBalanceAndCancelOrder`.
 */
async function anularAnticipoDeLaLlegadaEnTx(
  tx: TxConReintento,
  cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId' | 'actor'>,
  anticipo: AnticipoDeLaLlegada,
  { motivo, nota, camino, rechazo } = POR_DESHACER,
): Promise<Omit<CuentaDeLaLlegadaCancelada, 'orderNumber'>> {
  const { venueId } = cmd
  const { orderId, paymentId } = anticipo
  const staffId = cmd.actor.type === 'HUMAN' ? cmd.actor.staffId : null
  const { cuentasDeSusComandas, retirarComandasDeVentaAnulada } = await import('@/services/kds/kitchenTicketAuthoring.service')
  const { lockTableOrderScope } = await import('@/services/shared/tableOrderLock')
  const { assertNoLiveTerminalCharge, devolverCanjesDeVentaAnuladaEnTx } = await import('@/services/shared/orderCancelGuard')
  const { bloquearCobroParaReembolso, writeRefundInTx } = await import('@/services/shared/writeRefundInTx')
  const { enqueueRefundPaymentEffectsInTx } = await import('@/services/tpv/paymentEffects.service')
  const { reverseSalePostingEnTx } = await import('@/services/inventory/reverseSalePosting.service')
  const { reconcileTableAfterOrderRemovedInTransaction } = await import('@/services/tpv/table.tpv.service')

  const kdsOrderIds = await cuentasDeSusComandas(tx, venueId, orderId)
  const scope = await lockTableOrderScope(tx, { venueId, orderIds: [orderId], kdsOrderIds })
  await revisarQueNoTraigaNadaEnCurso(tx, { venueId, orderId }, rechazo)

  await retirarComandasDeVentaAnulada(tx, venueId, orderId, { staffId: staffId ?? undefined, reason: motivo })
  await assertNoLiveTerminalCharge(tx, { venueId, orderId })
  // Antes del cobro (Order → Customer/StampReward → Payment). Con un canje en una cuenta pagada lanza: se rechaza todo.
  const canjes = await devolverCanjesDeVentaAnuladaEnTx(tx, { venueId, orderId, staffId, camino })

  const bloqueado = await bloquearCobroParaReembolso(tx, { venueId, paymentId, expectedOrderId: orderId })
  const ventaCents = Math.max(0, aCentavos(bloqueado.original.amount) - bloqueado.refundedSalesCents)
  const propinaCents = Math.max(0, aCentavos(bloqueado.original.tipAmount) - bloqueado.refundedTipsCents)
  const { refundPaymentId } = await writeRefundInTx(tx, {
    originalPaymentId: paymentId,
    venueId,
    salesRefundCents: ventaCents,
    tipRefundCents: propinaCents,
    refundedItems: [],
    reason: 'CANCELLED_ORDER',
    note: nota,
    staffId,
    idempotencyKey: `${PREFIJO_DEL_DESHACER_DEL_ANTICIPO}${orderId}`,
    tenderCommission: 'NONE',
    shift: 'INHERIT_ORIGINAL',
    provenance: 'MANUAL',
    bloqueado,
    // hz:fa9494ad:D14 (Codex c4 #1): con la cuenta todavía debiendo, el anticipo anulado vuelve a deberse (D19), así lo pagado queda
    // en 0. Sin esto, un efectivo de la cola sin red que llega DESPUÉS reabría la cuenta y la cerraba «Pagada» contando el anticipo
    // que ya no está ($880 con $300 de anticipo y $580 reales). Una cuenta que el anticipo cubría entera (PAID) no reabre nada.
    reabreSaldo: true,
    skipNegativeCostObligation: true,
    viaReserva: true,
  })
  await enqueueRefundPaymentEffectsInTx(tx, refundPaymentId, paymentId)
  // La cuenta nunca se consumió: lo que la llegada descontó del inventario regresa (es una cancelación, no un reembolso).
  const inventario = await reverseSalePostingEnTx(tx, { venueId, orderId, reason: motivo, staffId })

  await tx.order.update({
    where: { id: orderId, venueId },
    data: { status: 'CANCELLED', kitchenPendingAt: null, version: { increment: 1 }, specialRequests: `Cancelada: ${motivo}` },
    select: { tableId: true },
  })
  const { tables } = await reconcileTableAfterOrderRemovedInTransaction(tx, scope, orderId)
  await tx.activityLog.create({
    data: {
      ...activityActorFields(cmd.actor, await venueOrganizationId(tx, venueId)),
      venueId,
      action: 'RESERVATION_DEPOSIT_UNAPPLIED',
      entity: 'Order',
      entityId: orderId,
      data: {
        reservationId: cmd.reservationId,
        paymentId,
        refundPaymentId,
        amount: ((ventaCents + propinaCents) / 100).toFixed(2),
        inventario: inventario.outcome,
      },
    },
  })
  // `hadBoundTable: false`: el aviso sale con el estado en que quedó cada mesa, no con «liberada» a secas.
  return {
    orderId,
    table: null,
    tables,
    hadBoundTable: false,
    tpvTableFreed: false,
    affectedRefs: [],
    clientasConPremio: canjes?.clientasConPremio,
    regresoExistencias: inventario.outcome === 'REVERSED',
  }
}

/**
 * La cuenta que hay que anular para devolver lo pagado en línea; lanza por lo que no se puede. `null` = ninguna cuenta viva lo trae
 * (tampoco la que la recibió al juntarse). `cuenta`: la que abrió la llegada.
 */
async function cuentaPorAnular(
  db: Prisma.TransactionClient,
  { reservationId, venueId }: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>,
  cuenta: CuentaDeLaLlegada | null,
  palabra: string,
): Promise<(AnticipoDeLaLlegada & { orderNumber: string }) | null> {
  const orderId = await cuentaVivaDeLaLlegada(db, { reservationId, venueId })
  if (!orderId) return null
  const { payments } = await db.order.findFirstOrThrow({ where: { id: orderId, venueId }, select: { payments: COBROS_DE_LA_CUENTA } })
  const cobros = cobrosConDinero(payments)
  const anticipo = cobros.find(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
  if (!anticipo) return null
  if (cobros.length > 1 || orderId !== cuenta?.id) throw porDevolver(palabra).rechazo(orderId, 'COBRO')
  if (!(await traeSoloLoReservado(db, { venueId, orderId })))
    throw new ConflictError(
      `Su cuenta ${cuenta.orderNumber} ya no trae sólo lo de la reserva: mientras siga así, el ${palabra} no se puede devolver.`,
      'DEPOSIT_ORDER_HAS_ITEMS',
      { orderId, orderNumber: cuenta.orderNumber },
    )
  return { orderId, paymentId: anticipo.id, orderNumber: cuenta.orderNumber }
}

/**
 * hz:0e9fdf20:D4 · ¿`anularCuentaDelAnticipoEnTx` lo aceptaría hoy? Con sus mismas revisiones y sin candados: lo pregunta la ficha para
 * ofrecer «Devolver». Falta una a propósito: puntos o un premio canjeados en una cuenta que el depósito cubrió entera (extremadamente
 * raro). Ahí se ofrece, y al tocarlo contesta por qué no.
 */
export async function seDejaAnularLaCuentaDelAnticipo(cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId'>): Promise<boolean> {
  try {
    const porAnular = await cuentaPorAnular(prisma, cmd, await cuentaQueAbrioLaLlegada(prisma, cmd), 'depósito')
    if (porAnular) {
      const { assertNoLiveTerminalCharge } = await import('@/services/shared/orderCancelGuard')
      const cual = { venueId: cmd.venueId, orderId: porAnular.orderId }
      await revisarQueNoTraigaNadaEnCurso(prisma, cual, porDevolver('depósito').rechazo)
      await assertNoLiveTerminalCharge(prisma, cual)
    }
    return true
  } catch (error) {
    if (error instanceof ConflictError) return false
    throw error
  }
}

/**
 * hz:0e9fdf20:D1 · «Devolver» de una cita que ya llegó, con su fila ya tomada: la cuenta que sólo trae ese pago se anula como en
 * «Deshacer llegada», pero la llegada sigue. `null` = ninguna cuenta viva lo trae: no se toca nada.
 * A propósito sin `ETIQUETA_LLEGADA_DESHECHA`: con ella, otro toque de «Llegó» abriría otra cuenta.
 */
export async function anularCuentaDelAnticipoEnTx(
  tx: TxConReintento,
  cmd: Pick<UndoCheckInCommand, 'reservationId' | 'venueId' | 'actor'>,
  palabra: string,
): Promise<CuentaDeLaLlegadaCancelada | null> {
  const porAnular = await cuentaPorAnular(tx, cmd, await tomarCuentaDeLaLlegadaEnTx(tx, cmd), palabra)
  if (!porAnular) return null
  const { orderNumber, ...anticipo } = porAnular
  return { ...(await anularAnticipoDeLaLlegadaEnTx(tx, cmd, anticipo, porDevolver(palabra))), orderNumber }
}

/**
 * Deshacer la llegada y, si dio su sello, quitarlo en la MISMA operación (tarjeta de sellos, fase 3, hz:ca384958:D4). Es lo que
 * usan el panel y el MCP; el rechazo de un pase sigue con `undoCheckIn` (la reserva de un pase nunca sella).
 *
 * Orden de candados: la clase, el del cliente de la reserva (como `grantStamp`), luego la fila de la reserva (el CAS de
 * `undoCheckIn`) y al final el núcleo de reversa. Tomarlo aunque todavía no se vea un sello cierra la carrera con el barrido: si va
 * a medio sellar, esto espera su commit y ve el EARN; si lo tiene esto, el barrido salta la llegada (nunca espera).
 * Quien llama abre la transacción con `withDeadlockRetry` y `PRESUPUESTO_DEL_SELLO` (`deshacerLlegada`).
 */
export async function undoCheckInConSello(tx: TxConReintento, cmd: UndoCheckInCommand): Promise<ConLoDeshecho> {
  const antes = await tx.reservation.findFirst({
    where: { id: cmd.reservationId, venueId: cmd.venueId },
    select: { customerId: true, status: true, classSessionId: true, aggregatorBooking: { select: { id: true } } },
  })
  if (antes?.status === 'CHECKED_IN') {
    // Su visita ya la validó el pase: regresarla sola a «Confirmada» no la quita de allá. Rechazar el pase entra por `undoCheckIn`.
    if (antes.aggregatorBooking)
      throw new ConflictError(
        'Esta reserva es de un pase (TotalPass/Wellhub): su llegada no se deshace aquí.',
        CHECK_IN_UNDO_NOT_APPLICABLE,
      )
    // Clase → ficha → reserva, como la cancelación: si va a la vez, esto la espera y `frenoParaDeshacer` la ve cancelada.
    if (antes.classSessionId) await tx.$queryRaw`SELECT id FROM "ClassSession" WHERE id = ${antes.classSessionId} FOR SHARE`
  }
  // hz:95925cb6:D13: si la ficha se juntó con otra mientras se esperaba, la reserva ya es de la que quedó: ése es el candado.
  const cliente = antes?.customerId ? (await candadoDeFichaEnTx(tx, cmd.venueId, antes.customerId)).id : null

  const seEnsena = !!cmd.ensayo || cmd.visto !== undefined
  // Con el candado del cliente nadie más se los da ni se los quita: lo que cambie de aquí al final es de esta llegada.
  const porUsar = async () => {
    if (!cliente || !seEnsena) return { puntos: 0, premios: [] }
    const ficha = await tx.customer.findUnique({ where: { id: cliente }, select: { loyaltyPoints: true } })
    const premios = await tx.stampReward.findMany({
      where: { venueId: cmd.venueId, customerId: cliente, status: 'PENDING' },
      select: { id: true, rewardLabel: true },
      orderBy: { id: 'asc' },
      take: 100, // Uno por tarjeta llena sin usar.
    })
    return { puntos: ficha?.loyaltyPoints ?? 0, premios }
  }
  const tenia = await porUsar()

  const result = await undoCheckIn(tx, cmd, tx)
  if (result.outcome !== 'UNDONE') return { ...result, deshecho: undefined }
  // Tras el CAS la fila es nuestra: si el cliente cambió antes de él, el candado que se tomó no era el suyo.
  if ((result.reservation.customerId ?? null) !== cliente)
    throw new ConflictError('La reserva cambió de cliente; vuelve a intentar.', CHECK_IN_UNDO_NOT_APPLICABLE)

  const revertido = await revertirSelloDeLlegadaEnTx(tx, { venueId: cmd.venueId, reservationId: cmd.reservationId, actor: cmd.actor })
  if (revertido && revertido.quitados > 0) {
    // Quitar un sello SÍ se registra (como la devolución): es lo que alguien va a mirar cuando la clienta reclame.
    await tx.activityLog.create({
      data: {
        ...activityActorFields(cmd.actor, await venueOrganizationId(tx, cmd.venueId)),
        venueId: cmd.venueId,
        action: 'STAMP_REVERSED',
        entity: 'StampCard',
        entityId: revertido.stampCardId,
        data: { reservationId: cmd.reservationId, quantity: revertido.quitados, motivo: 'Se deshizo la llegada' },
      },
    })
  }
  if (!seEnsena) return { ...result, deshecho: undefined }
  const tiene = await porUsar()
  const { cuenta } = result.deshecho!
  const regreso = result.cuentaCancelada?.regresoExistencias
    ? await comoQuedaronLasExistencias(tx, cmd.venueId, { venta: result.cuentaCancelada.orderId })
    : null
  const soloEn = (a: typeof tenia, b: typeof tenia) => a.premios.filter(p => !b.premios.some(x => x.id === p.id)).map(p => p.rewardLabel)
  const deshecho: LoQueSeDeshace = {
    queda: result.deshecho!.queda,
    cuenta: cuenta && {
      ...cuenta,
      existencias: (regreso?.seMovieron ?? []).map(({ name, cantidad, unidad }) => ({ name, cantidad, unidad })),
    },
    sellos: revertido?.quitados ?? 0,
    puntosQueRegresan: tiene.puntos - tenia.puntos,
    premiosQueRegresan: soloEn(tiene, tenia),
    premiosQueSeVan: soloEn(tenia, tiene),
  }
  if (cmd.ensayo) throw new EnsayoDeDeshacer(deshecho)
  if (cmd.visto !== undefined && cmd.visto !== operationHash(deshecho)) throw loVistoCambio()
  return { ...result, deshecho }
}

/**
 * hz:39ee10e9:D9 · `deshacerLlegada` completo y sin escribir nada: lo que se iría con la llegada, o el rechazo que daría al guardar. Así lo que
 * se enseña antes de confirmar sale de quien lo guarda, no de una copia de sus reglas. `null`: ya no hay llegada que deshacer.
 */
export async function ensayarDeshacerLlegada(cmd: Omit<UndoCheckInCommand, 'ensayo' | 'visto'>): Promise<LoQueSeDeshace | null> {
  try {
    await deshacerLlegada({ ...cmd, ensayo: true })
  } catch (error) {
    if (error instanceof EnsayoDeDeshacer) return error.deshecho
    throw error
  }
  return null
}

/**
 * hz:nube0000:na59c6c6 (Codex r1 #4) · ¿Deshacer esta llegada borra una cuenta por cobrar que abrió OTRA persona, o la clienta en el
 * kiosco? Entonces pide además el permiso de siempre para cancelar cuentas sin cobrar (`orders:cancel-unpaid`, o el PIN de un gerente).
 * La que marcó uno mismo es corregir su propio toque: basta el de la llegada (D16); la de la lista del kiosco, aunque lleve el nombre de la
 * sesión de ese aparato, la tocó la clienta (r3 #3). Con anticipo en línea no cambia (hz:fa9494ad:D14,
 * 14-dic): ese dinero sigue pagado en la reserva. Un abono devuelto completo la deja PARTIAL debiéndolo todo (Codex código r2 #1); con el
 * abono adentro no se pide: deshacer se niega por el cobro.
 */
export async function deshacerCancelaCuentaAjena(
  a: { venueId: string; reservationId: string; staffId: string },
  db: Pick<Prisma.TransactionClient, 'reservation' | 'order' | '$queryRaw'> = prisma,
): Promise<boolean> {
  const ajena = await db.reservation.findFirst({
    where: {
      id: a.reservationId,
      venueId: a.venueId,
      status: 'CHECKED_IN',
      OR: [{ checkedInByStaffId: null }, { checkedInByStaffId: { not: a.staffId } }, { checkInMethod: 'KIOSK_LIST' }],
      orders: {
        some: {
          ...whereCuentaDeLaLlegada(a.reservationId),
          status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES },
          paymentStatus: { in: ['PENDING', 'PARTIAL'] },
          total: { gt: 0 },
        },
      },
    },
    select: { id: true },
  })
  // Lo que de todas formas se va a negar no pide antes el PIN de un gerente.
  if (!ajena || (await loSuyoEnOtraCuenta(db, a))) return false
  const { cobroVivo, anticipos } = await cobrosDeLaLlegada(db, a)
  return !cobroVivo && anticipos.length === 0
}

/**
 * «Deshacer llegada» del panel, el POS y el MCP (hz:nube0000:na59c6c6): la transacción completa y, ya guardada, el aviso a las cajas de
 * la cuenta que se canceló. Un aviso que falla no convierte en error lo que ya quedó deshecho.
 */
export async function deshacerLlegada(
  cmd: UndoCheckInCommand,
): Promise<Omit<ConLoDeshecho, 'cuentaCancelada'> & { cancelledOrder: { id: string; orderNumber: string } | null }> {
  const { cuentaCancelada, ...result } = await withDeadlockRetry(tx => undoCheckInConSello(tx, cmd), {
    etiqueta: 'undoCheckIn',
    ...PRESUPUESTO_DEL_SELLO,
  })
  if (!cuentaCancelada) return { ...result, cancelledOrder: null }
  try {
    const { publishCancelledOrder } = await import('@/services/mobile/order.mobile.service')
    const staffId = cmd.actor.type === 'HUMAN' ? cmd.actor.staffId : undefined
    await publishCancelledOrder(cmd.venueId, cuentaCancelada, staffId, MOTIVO_LLEGADA_DESHECHA, { reservationId: cmd.reservationId })
  } catch (err) {
    logger.error('[CHECK_IN] La llegada se deshizo, pero falló el aviso de su cuenta cancelada', {
      reservationId: cmd.reservationId,
      orderId: cuentaCancelada.orderId,
      err: (err as Error)?.message,
    })
  }
  return { ...result, cancelledOrder: { id: cuentaCancelada.orderId, orderNumber: cuentaCancelada.orderNumber } }
}
