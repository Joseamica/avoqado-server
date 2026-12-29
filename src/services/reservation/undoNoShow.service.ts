/**
 * D4 — «Sí llegó»: deshacer un «No asistió».
 *
 * Revierte EXACTAMENTE lo que hizo el «No asistió» (`markNoShow` + el trabajo automático), según lo que dejó escrito:
 *   - la clase que se le devolvió (REFUND «No-show refund…») se vuelve a descontar del MISMO saldo, si todavía hay de
 *     dónde (compra ACTIVE, no vencida, con saldo — la regla de `redeemCreditsForReservation`);
 *   - la multa anotada y NO cobrada (`noShowFeeAmount` sin `noShowFeeCapturedAt`) se anula;
 *   - el depósito retenido (`FORFEITED`) vuelve a `PAID`.
 * Lo que no se puede revertir solo queda como pendiente para una persona en la corrección.
 *
 * La reserva queda `CHECKED_IN` y nace UNA `ReservationNoShowCorrection` (su `reservationId` es único): es la
 * idempotencia en la base, el rastro y el pendiente con «Marcar resuelto». No abre cuenta (decisión 2 del plan): la de quien
 * ya pagó su depósito o su anticipo la abre después cada puerta (`abrirCuentaDelAnticipo`, hz:0e9fdf20:D1 y D4).
 * `VALID_TRANSITIONS` no cambia: NO_SHOW → CHECKED_IN sólo existe aquí.
 */
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { Prisma, PrismaClient, type Reservation, ReservationCheckInMethod } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { NO_SHOW_REFUND_REASON_PREFIX, RESERVATION_INCLUDE } from '@/services/dashboard/reservation.dashboard.service'
import {
  activityActorFields,
  actorLabel,
  bloquearClaseYReserva,
  checkInMethodFor,
  ClaseCanceladaError,
  venueOrganizationId,
  type CheckInActor,
  type CheckInSource,
} from './checkIn.service'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { bloquearSaldosYComprasPorId } from './creditRedemption.service'
import { conQueEntraron } from './conQueEntro'
import { ALIVE_ORDER_EXCLUDED_STATUSES, cuentaUnidaDeLaLlegada } from './createOrderFromReservation'
import { laApartaronGratis, totalDeLaLlegada } from './cuentaDeLaLlegada'
import { reservaTraeAnticipoPorAplicar } from './reservationPrepaymentPredicates'
import { llegadaDaElSello } from '@/services/wallet/llegadaDaElSello'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { loVistoCambio } from '@/services/shared/loVistoCambio'
import { operationHash } from '@/utils/operationHash'

export const NO_SHOW_UNDO_NOT_APPLICABLE = 'NO_SHOW_UNDO_NOT_APPLICABLE'
export const NO_SHOW_UNDO_PASS_BOOKING = 'NO_SHOW_UNDO_PASS_BOOKING'

/** El re-descuento de la corrección. Contarlo es lo que impide descontar dos veces. */
const NO_SHOW_UNDO_REASON = 'No-show undo'
/** Depósito que sí pagó la visita. */
const PAID_DEPOSIT = ['PAID', 'FORFEITED']

export type UndoNoShowPending = 'CREDIT_NOT_RECONSUMED' | 'CLASS_UNPAID' | 'FEE_CAPTURED'
export interface UndoNoShowPlan {
  creditToReconsume: number
  clearFee: boolean
  restoreDeposit: boolean
  /** Pesos de la multa que se anula (sólo si `clearFee`); null si no hay. Para que la ventana diga «la multa de $50». */
  feeAmount: number | null
  /** Pesos del depósito que vuelve a ser parte de la visita (sólo si `restoreDeposit`); null si no hay o no se anotó el monto. */
  depositAmount: number | null
  /** Paquete de la clase que se vuelve a descontar (sólo si `creditToReconsume > 0`); con varios, el de menor id de saldo. */
  packName: string | null
  pending: UndoNoShowPending[]
}

type PlanCreditTx = { type: string; quantity: number; reason: string | null; creditItemBalanceId: string | null }
type PlanBalance = { id: string; remainingQuantity: number; purchaseStatus: string; expiresAt: Date | null; packName?: string | null }
type PlanInput = {
  reservation: {
    /** Sólo una reserva de CLASE puede quedar «clase no pagada»; una mesa o una cita no tiene clase que cobrar. */
    classSessionId?: string | null
    depositStatus: string | null
    /** Lo que la reserva guardó al reservar (también «paga en sucursal», con `depositStatus` null). Si existe, manda sobre el precio de hoy. */
    depositAmount?: unknown | null
    /** Con la devolución pedida, hecha o fallida, el depósito ya no paga la clase. */
    refundStatus: string | null
    noShowFeeAmount: unknown | null
    noShowFeeCapturedAt: Date | null
    /** Sin `depositAmount`: una clase cuyo producto cuesta $0 o menos hoy no se debe. Sin producto no se sabe ⇒ no es gratis. */
    product?: { price: unknown } | null
  }
  /** Tampoco si la apartó cuando no costaba (`laApartaronGratis`), aunque hoy cueste. */
  eraGratis?: boolean
  /** Hay una venta VIVA ligada a la reserva ya cobrada (PAID o PARTIAL) y su clase no se devolvió: «Inscribir y cobrar» del POS. */
  paidOrder?: boolean
  creditTxs: PlanCreditTx[]
  balances: PlanBalance[]
  now: Date
}

/** Por saldo: Σ devoluciones del «No asistió» − Σ re-descuentos ya hechos. Sólo los que siguen debiendo (> 0). */
function owedByBalance(creditTxs: PlanCreditTx[]): Map<string, number> {
  const owed = new Map<string, number>()
  for (const t of creditTxs) {
    if (!t.creditItemBalanceId) continue
    const noShowRefund = t.type === 'REFUND' && (t.reason ?? '').startsWith(NO_SHOW_REFUND_REASON_PREFIX)
    const undo = t.type === 'REDEEM' && t.reason === NO_SHOW_UNDO_REASON // quantity negativa
    if (noShowRefund || undo) owed.set(t.creditItemBalanceId, (owed.get(t.creditItemBalanceId) ?? 0) + t.quantity)
  }
  for (const [id, n] of owed) if (n <= 0) owed.delete(id)
  return owed
}

/** Decimal de Prisma (o número) → número con 2 decimales; null si no hay monto. Sólo para mostrar: nada se suma con esto. */
const pesos = (v: unknown): number | null => (v == null ? null : Math.round(Number(v) * 100) / 100)

/**
 * Una clase se paga con paquete, con depósito o con una venta en caja; una de $0 no se debe. Si no, «cóbrala en caja».
 * «De $0» lo dice primero lo que la reserva guardó al reservar (`depositAmount`, p. ej. «paga en sucursal» con
 * `depositStatus` null), no el catálogo de hoy (Codex r4 #1). Sin monto guardado, lo más bajo entre lo que costaba al apartarla y hoy.
 */
export function clasePagada(
  r: Pick<PlanInput['reservation'], 'depositStatus' | 'depositAmount' | 'refundStatus' | 'product'>,
  creditTxs: { type: string }[],
  paidOrder?: boolean,
  eraGratis?: boolean,
): boolean {
  const free = r.depositAmount != null ? Number(r.depositAmount) <= 0 : !!eraGratis || (r.product != null && Number(r.product.price) <= 0)
  const deposito = PAID_DEPOSIT.includes(r.depositStatus ?? '') && r.refundStatus == null
  return creditTxs.some(t => t.type === 'REDEEM') || deposito || !!paidOrder || free
}

function computePlan({ reservation: r, eraGratis, paidOrder, creditTxs, balances, now }: PlanInput) {
  // En orden de id de saldo: así «el primer paquete» no depende del orden de las transacciones.
  const takes = [...owedByBalance(creditTxs)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, owed]) => {
      const b = balances.find(x => x.id === id)
      const usable = b && b.purchaseStatus === 'ACTIVE' && !(b.expiresAt && b.expiresAt < now) ? Math.max(0, b.remainingQuantity) : 0
      return { id, owed, take: Math.min(owed, usable) }
    })
  const pending: UndoNoShowPending[] = []
  if (takes.some(t => t.take < t.owed)) pending.push('CREDIT_NOT_RECONSUMED')
  if (r.classSessionId && !clasePagada(r, creditTxs, paidOrder, eraGratis)) pending.push('CLASS_UNPAID')
  if (r.noShowFeeCapturedAt) pending.push('FEE_CAPTURED')
  const clearFee = r.noShowFeeAmount != null && !r.noShowFeeCapturedAt
  const restoreDeposit = r.depositStatus === 'FORFEITED'
  const taken = takes.filter(t => t.take > 0)
  const plan: UndoNoShowPlan = {
    creditToReconsume: takes.reduce((s, t) => s + t.take, 0),
    clearFee,
    restoreDeposit,
    feeAmount: clearFee ? pesos(r.noShowFeeAmount) : null,
    depositAmount: restoreDeposit ? pesos(r.depositAmount) : null,
    packName: (taken[0] && balances.find(b => b.id === taken[0].id)?.packName) || null,
    pending,
  }
  return { plan, takes: taken }
}

/** Qué revertiría la corrección, sin escribir nada. */
export function planUndoNoShow(input: PlanInput): UndoNoShowPlan {
  return computePlan(input).plan
}

type Client = Prisma.TransactionClient | PrismaClient

/** Transacciones de clases de la reserva y los saldos que se deben re-descontar (con `FOR UPDATE` si `lock`). */
async function readCredits(client: Client, venueId: string, reservationId: string, lock: boolean) {
  // ponytail: take 100 — una reserva junta 1 REDEEM, sus devoluciones y a lo más 1 re-descuento; 100 no se alcanza.
  const creditTxs = await client.creditTransaction.findMany({
    where: { venueId, reservationId },
    select: { type: true, quantity: true, reason: true, creditItemBalanceId: true },
    orderBy: { createdAt: 'asc' },
    take: 100,
  })
  const ids = [...owedByBalance(creditTxs).keys()].sort()
  if (ids.length === 0) return { creditTxs, rows: [], balances: [] }
  // Después del candado de la reserva, los saldos y sus compras por id: los mismos del canje, la cancelación y la devolución.
  if (lock) await bloquearSaldosYComprasPorId(client, ids)
  const rows = await client.creditItemBalance.findMany({
    where: { id: { in: ids }, creditPackPurchase: { venueId } },
    select: {
      id: true,
      remainingQuantity: true,
      unlimited: true,
      creditPackPurchaseId: true,
      // Una sola lectura: el nombre del paquete viaja con el saldo (sin consulta aparte).
      creditPackPurchase: { select: { status: true, expiresAt: true, customerId: true, creditPack: { select: { name: true } } } },
    },
    take: ids.length,
  })
  const balances = rows.map(b => ({
    id: b.id,
    remainingQuantity: b.remainingQuantity,
    purchaseStatus: b.creditPackPurchase.status as string,
    expiresAt: b.creditPackPurchase.expiresAt,
    packName: b.creditPackPurchase.creditPack.name,
  }))
  return { creditTxs, rows, balances }
}

/**
 * ¿Se cobró la clase en caja? Una venta VIVA ligada a la reserva (el criterio del índice `Order_reservationId_alive_or_merged_key`:
 * hay a lo más una) pagada o con abono. Si se juntó con otra, cuenta la que la recibió (hz:e1c9f36f:D3): ahí va su servicio. Sólo se
 * pregunta para una clase: lo demás no puede quedar «clase no pagada».
 */
export async function hasPaidOrder(client: Client, venueId: string, reservationId: string, classSessionId: string | null) {
  if (!classSessionId) return false
  const unida = await cuentaUnidaDeLaLlegada(client, { reservationId, venueId })
  if (unida) {
    const d = unida.destino
    return d != null && !ALIVE_ORDER_EXCLUDED_STATUSES.includes(d.status) && (d.paymentStatus === 'PAID' || d.paymentStatus === 'PARTIAL')
  }
  const order = await client.order.findFirst({
    where: { venueId, reservationId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES }, paymentStatus: { in: ['PAID', 'PARTIAL'] } },
    select: { id: true },
  })
  return order != null
}

/** Lo que `conQueEntraron` necesita de la reserva y de su clase. */
const PARA_VER_SI_SE_DEVOLVIO = { id: true, price: true, requireCreditForBooking: true } satisfies Prisma.ProductSelect
type ReservaDeClase = {
  classSessionId: string | null
  partySize: number
  depositStatus: string | null
  depositAmount: Prisma.Decimal | null
  refundStatus: string | null
  depositSettledAt: Date | null
  product: { id: string; price: Prisma.Decimal; requireCreditForBooking: boolean } | null
}

/**
 * Pagada en caja y sin devolver. Una devolución no cambia `paymentStatus`: la cuenta sigue PAID y «Sí llegó» callaba «clase sin pagar»
 * (hz:2d212ea6:D5). La regla de qué se devolvió es la de la lista de la clase. Una cortesía no se vuelve a cobrar: cuenta como pagada.
 */
async function claseCobradaEnCaja(client: Client, venueId: string, reservationId: string, r: ReservaDeClase) {
  if (!(await hasPaidOrder(client, venueId, reservationId, r.classSessionId))) return false
  if (!r.product) return true
  const entro = await conQueEntraron(venueId, [{ ...r, id: reservationId, aggregatorBooking: null }], r.product, client)
  return entro.get(reservationId)?.kind !== 'REFUNDED'
}

/** Sólo una reserva de clase sin monto guardado lo pregunta (`clasePagada`). */
const eraGratisAlApartarla = async (client: Client, venueId: string, reservationId: string, r: ReservaDeClase) =>
  !!r.classSessionId &&
  !!r.product &&
  r.depositAmount == null &&
  (await laApartaronGratis(client, venueId, r.product, [reservationId])).size > 0

function notApplicable(status: string) {
  return new ConflictError(
    `«Sí llegó» sólo corrige una cita marcada como «No se presentó»: ${laCitaEsta(status)}.`,
    NO_SHOW_UNDO_NOT_APPLICABLE,
  )
}
async function assertNotPassBooking(client: Client, reservationId: string) {
  if (await client.aggregatorBooking.findUnique({ where: { reservationId }, select: { id: true } })) {
    throw new ConflictError('Esta reserva vino de un pase (TotalPass/Wellhub); corrígela desde su app', NO_SHOW_UNDO_PASS_BOOKING)
  }
}

/**
 * Para la ventana de confirmación: sólo lee (sin `FOR UPDATE`). Con los mismos 409 que el POST: si no es NO_SHOW
 * (también una llegada ya corregida; sólo el POST contesta ALREADY_UNDONE) o si vino de un pase.
 */
export async function previewUndoNoShow(client: Client, venueId: string, reservationId: string, now: Date): Promise<UndoNoShowPlan> {
  const r = await client.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      status: true,
      classSessionId: true,
      partySize: true,
      depositStatus: true,
      depositAmount: true,
      refundStatus: true,
      depositSettledAt: true,
      noShowFeeAmount: true,
      noShowFeeCapturedAt: true,
      product: { select: PARA_VER_SI_SE_DEVOLVIO },
    },
  })
  if (!r) throw new NotFoundError('Reservación no encontrada')
  if (r.status !== 'NO_SHOW') throw notApplicable(r.status)
  // hz:a029cb6b:D17 — la ventana no promete un re-descuento que el POST va a rechazar.
  if (r.classSessionId) {
    const clase = await client.classSession.findFirst({ where: { id: r.classSessionId, venueId }, select: { status: true } })
    if (clase?.status === 'CANCELLED') throw new ClaseCanceladaError()
  }
  await assertNotPassBooking(client, reservationId)
  const { creditTxs, balances } = await readCredits(client, venueId, reservationId, false)
  const paidOrder = await claseCobradaEnCaja(client, venueId, reservationId, r)
  const eraGratis = await eraGratisAlApartarla(client, venueId, reservationId, r)
  return planUndoNoShow({ reservation: r, eraGratis, paidOrder, creditTxs, balances, now })
}

export interface UndoNoShowCommand {
  reservationId: string
  venueId: string
  actor: CheckInActor
  source: CheckInSource | 'MCP'
  now: Date
  /** Hora del toque del kiosco; a mano es la hora de la corrección (`now`). */
  arrivedAt?: Date
  reason?: string
  /** Cómo se demostró la llegada (asistencia verificada). Sin él, `checkInMethodFor` lo deriva del `source`. */
  method?: ReservationCheckInMethod
  byStaffId?: string | null
  /** Id de la operación de una cola sin red (ver `CheckInCommand.opId`). */
  opId?: string
  /** hz:0e9fdf20:D1: acaban de contestar que en la caja ya se cobró. */
  yaCobrada?: boolean
  /** Correrlo y deshacerlo (`ensayarSiLlego`). */
  ensayo?: true
  /** `operationHash` del `corregido` que enseñó `ensayarSiLlego`. Si al guardar no es eso mismo, no se guarda nada. */
  visto?: string
}

/** hz:39ee10e9:D9 · Lo que cambia con «Sí llegó»: se enseña antes de confirmar y se compara al guardar. */
export interface LoQueSeCorrige {
  plan: UndoNoShowPlan
  /** Paquete por paquete, cómo queda con lo que se le vuelve a descontar. */
  paquetes: Array<{
    paquete: string
    vuelven: number
    ilimitado: boolean
    /** De ese servicio; `null` si le descuenta de varios. */
    quedan: number | null
    seAcaba: boolean
    vence: Date | null
    cambiaDeVigencia: boolean
  }>
  lugares: { tenia: number; quitados: number }
}
/** Lo que pasa DESPUÉS de guardar, con lo que hay hoy: la cuenta que se abre con lo que pagó en línea y el sello de su llegada. */
export interface LoQueVieneAlLlegar {
  cuenta: { total: number; pagado: number } | null
  sello: boolean
}
/** Lo que lanza un ensayo al terminar: deshace su transacción. */
class EnsayoDeSiLlego extends Error {
  constructor(
    readonly corregido: LoQueSeCorrige,
    readonly despues: LoQueVieneAlLlegar,
  ) {
    super('Ensayo de «Sí llegó»: no se escribió nada')
  }
}

export interface UndoNoShowResult {
  outcome: 'UNDONE' | 'ALREADY_UNDONE'
  reservation: Reservation
  plan: UndoNoShowPlan
  correction: { id: string; pending: string[]; resolvedAt: Date | null }
  /** Lugares que tenía y ya ocupa otra reserva de la clase: la corrección no se los regresa (el panel lo dice; Codex r2 #5). */
  lugaresQuitados?: string[]
  /** Cómo quedó, sólo con `visto`: el panel y las apps no lo usan. */
  corregido?: LoQueSeCorrige
}

/**
 * Aplica la corrección dentro de la transacción del caller.
 *
 * 🔴 Esa transacción debe ser READ COMMITTED (el default de `prisma.$transaction`): cada lectura después del candado ve
 * lo que la devolución o la retención de `markNoShow` ya confirmaron. En REPEATABLE READ la foto se tomaría antes de
 * esperar el candado y no vería una devolución recién escrita.
 *
 *   NO_SHOW                       → CHECKED_IN + corrección (UNDONE)
 *   CHECKED_IN con corrección     → la misma, sin escribir (ALREADY_UNDONE)
 *   CHECKED_IN sin corrección y el resto → 409 NO_SHOW_UNDO_NOT_APPLICABLE
 *   reserva de un pase            → 409 NO_SHOW_UNDO_PASS_BOOKING
 *   NO_SHOW de una clase cancelada → 409 RESERVATION_NOT_CHECKINABLE (`ClaseCanceladaError`), desde cualquier camino
 */
export async function undoNoShow(tx: Prisma.TransactionClient, cmd: UndoNoShowCommand): Promise<UndoNoShowResult> {
  const { reservationId, venueId, actor, source, now } = cmd

  // 🔴 El candado de la reserva va PRIMERO: `markNoShow` devuelve la clase en la misma transacción en que marca, así que aquí ya
  // se ve; la retención del depósito y la multa sólo escriben si la fila sigue en NO_SHOW bajo este mismo candado: o ya
  // escribieron, o esperan y ya no escriben. Después, los saldos (en orden de id): el mismo orden que la devolución.
  // Antes la clase (como la cancelación) y nunca en una clase cancelada, venga de donde venga: hz:d46b99a0:D1 lo hizo en el
  // kiosco, y hz:a029cb6b:D17 en el panel, el POS y el MCP, que re-descontaban la clase del paquete de una clase cancelada.
  await bloquearClaseYReserva(tx, venueId, reservationId, { escribirClase: true })

  const current = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    include: { product: { select: PARA_VER_SI_SE_DEVOLVIO } },
  })
  if (!current) throw new NotFoundError('Reservación no encontrada')
  const existing = await tx.reservationNoShowCorrection.findUnique({ where: { reservationId } })

  if (current.status === 'CHECKED_IN' && existing) {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: RESERVATION_INCLUDE })
    return {
      outcome: 'ALREADY_UNDONE',
      reservation,
      plan: existing.plan as unknown as UndoNoShowPlan,
      correction: { id: existing.id, pending: existing.pending, resolvedAt: existing.resolvedAt },
    }
  }
  if (current.status !== 'NO_SHOW') throw notApplicable(current.status)
  if (existing) throw new ConflictError('Esta reservación ya se corrigió una vez', NO_SHOW_UNDO_NOT_APPLICABLE)
  await assertNotPassBooking(tx, reservationId)

  const { creditTxs, rows, balances } = await readCredits(tx, venueId, reservationId, true)
  const paidOrder = cmd.yaCobrada || (await claseCobradaEnCaja(tx, venueId, reservationId, current))
  const eraGratis = await eraGratisAlApartarla(tx, venueId, reservationId, current)
  const { plan, takes } = computePlan({ reservation: current, eraGratis, paidOrder, creditTxs, balances, now })

  // hz:ea4f509b:D2 (Codex r1 #3): mientras estuvo «No asistió», su lugar quedó libre y otra reserva pudo tomarlo (una reserva nueva de
  // la página, del panel o de un cambio de clase). La corrección no se lo vuelve a quitar: conserva sólo los lugares que nadie más tiene ahí (la clase va bloqueada).
  let lugaresLibres: string[] | null = null
  const previos = current.spotIds ?? []
  if (current.classSessionId && previos.length > 0) {
    // La clase va tomada en exclusiva desde arriba (`escribirClase`): otro «Sí llegó», un alta o un cambio de clase en ella esperan o
    // se repiten, así que lo que se lee aquí ya no cambia antes de guardar (Codex r2 #4, r3 #2).
    const ocupados = await tx.reservation.findMany({
      where: {
        venueId,
        classSessionId: current.classSessionId,
        id: { not: reservationId },
        status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
        spotIds: { hasSome: previos },
      },
      select: { spotIds: true },
      take: previos.length, // cada lugar lo tiene a lo más una reserva
    })
    if (ocupados.length > 0) {
      const tomados = new Set(ocupados.flatMap(r => r.spotIds))
      lugaresLibres = previos.filter(id => !tomados.has(id))
    }
  }

  const metodo = checkInMethodFor(cmd)
  const entries = Array.isArray(current.statusLog) ? (current.statusLog as Prisma.JsonArray) : []
  const statusLog = [
    ...entries,
    {
      status: 'CHECKED_IN',
      at: now.toISOString(),
      by: actorLabel(actor),
      source,
      method: metodo.checkInMethod,
      ...(cmd.opId ? { opId: cmd.opId } : {}),
      correctionOf: 'NO_SHOW',
      ...(cmd.reason ? { reason: cmd.reason } : {}),
    },
  ]
  // CAS (con el candado puesto no puede perder; queda como red).
  const cas = await tx.reservation.updateMany({
    where: { id: reservationId, venueId, status: 'NO_SHOW' },
    data: {
      status: 'CHECKED_IN',
      noShowAt: null,
      checkedInAt: cmd.arrivedAt ?? now,
      // Tarjeta de sellos (hz:ca384958:D4): la marca del sello (la hora del SERVIDOR la ordena en la fila) y su generación, que es su
      // identidad (código r3 #2).
      stampEligibleAt: current.customerId ? new Date() : null,
      stampProcessedAt: null,
      stampGeneration: { increment: 1 },
      checkInMethod: metodo.checkInMethod,
      checkedInByStaffId: metodo.checkedInByStaffId,
      statusLog,
      ...(plan.clearFee ? { noShowFeeAmount: null } : {}),
      ...(plan.restoreDeposit ? { depositStatus: 'PAID' as const } : {}),
      ...(lugaresLibres ? { spotIds: lugaresLibres } : {}),
    },
  })
  if (cas.count === 0) throw new ConflictError('La reservación cambió mientras se corregía', NO_SHOW_UNDO_NOT_APPLICABLE)

  const agotadas = new Set<string>()
  let vigencias = new Map<string, Date | null>()
  if (takes.length > 0) {
    // `CreditTransaction.createdById` apunta a StaffVenue; el kiosco no tiene.
    const createdById =
      actor.type === 'HUMAN'
        ? ((await tx.staffVenue.findFirst({ where: { staffId: actor.staffId, venueId }, select: { id: true } }))?.id ?? null)
        : null
    for (const t of takes) {
      const row = rows.find(r => r.id === t.id)!
      await tx.creditItemBalance.update({ where: { id: t.id }, data: { remainingQuantity: { decrement: t.take } } })
      await tx.creditTransaction.create({
        data: {
          venueId,
          customerId: row.creditPackPurchase.customerId,
          creditPackPurchaseId: row.creditPackPurchaseId,
          creditItemBalanceId: t.id,
          type: 'REDEEM',
          quantity: -t.take,
          reservationId,
          reason: NO_SHOW_UNDO_REASON,
          createdById,
        },
      })
      const left = await tx.creditItemBalance.count({
        where: { creditPackPurchaseId: row.creditPackPurchaseId, remainingQuantity: { gt: 0 } },
      })
      if (left === 0) {
        agotadas.add(row.creditPackPurchaseId)
        await tx.creditPackPurchase.updateMany({ where: { id: row.creditPackPurchaseId, status: 'ACTIVE' }, data: { status: 'EXHAUSTED' } })
      }
    }
    // hz:79185340:D6: la clase vuelve a contar como uso, y con ella la fecha de una vigencia desde la primera clase.
    vigencias = await recalcularVigencia(tx, [...new Set(takes.map(t => rows.find(r => r.id === t.id)!.creditPackPurchaseId))])
  }

  const paquetes = new Map<string, LoQueSeCorrige['paquetes'][number]>()
  for (const { id, take } of takes) {
    const { creditPackPurchaseId: compra, creditPackPurchase: p, remainingQuantity, unlimited } = rows.find(r => r.id === id)!
    const otro = paquetes.get(compra)
    const vence = vigencias.has(compra) ? vigencias.get(compra)! : p.expiresAt
    paquetes.set(compra, {
      paquete: p.creditPack.name,
      vuelven: (otro?.vuelven ?? 0) + take,
      ilimitado: unlimited,
      quedan: otro ? null : remainingQuantity - take,
      seAcaba: agotadas.has(compra),
      vence,
      cambiaDeVigencia: vence?.getTime() !== p.expiresAt?.getTime(),
    })
  }
  const corregido: LoQueSeCorrige = {
    plan,
    paquetes: [...paquetes.values()],
    lugares: { tenia: previos.length, quitados: lugaresLibres ? previos.length - lugaresLibres.length : 0 },
  }
  if (cmd.ensayo) throw new EnsayoDeSiLlego(corregido, await loQueViene(tx, venueId, reservationId))
  if (cmd.visto !== undefined && cmd.visto !== operationHash(corregido)) throw loVistoCambio()

  const correction = await tx.reservationNoShowCorrection.create({
    data: {
      venueId,
      reservationId,
      source,
      actorStaffId: actor.type === 'HUMAN' ? actor.staffId : null,
      plan: { ...plan },
      pending: plan.pending,
    },
  })

  const organizationId = await venueOrganizationId(tx, venueId)
  await tx.activityLog.create({
    data: {
      ...activityActorFields(actor, organizationId),
      venueId,
      action: 'RESERVATION_NO_SHOW_UNDONE',
      entity: 'Reservation',
      entityId: reservationId,
      data: {
        from: 'NO_SHOW',
        to: 'CHECKED_IN',
        confirmationCode: current.confirmationCode,
        source,
        method: metodo.checkInMethod,
        reason: cmd.reason ?? null,
        correctionId: correction.id,
        ...plan,
        ...(lugaresLibres ? { lugaresQuitados: previos.filter(id => !lugaresLibres!.includes(id)) } : {}),
      },
    },
  })

  logger.info(
    `↩️ [NO_SHOW_UNDO] ${current.confirmationCode} NO_SHOW → CHECKED_IN source=${source} by=${actorLabel(actor)} ` +
      `credits=${plan.creditToReconsume} fee=${plan.clearFee} deposit=${plan.restoreDeposit} pending=${plan.pending.join(',') || '-'}`,
  )

  const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: RESERVATION_INCLUDE })
  return {
    outcome: 'UNDONE',
    reservation,
    plan,
    correction: { id: correction.id, pending: correction.pending, resolvedAt: correction.resolvedAt },
    ...(cmd.visto !== undefined ? { corregido } : {}),
    ...(lugaresLibres ? { lugaresQuitados: previos.filter(id => !lugaresLibres!.includes(id)) } : {}),
  }
}

/** Lo que harían después `abrirCuentaDelAnticipo` y el barrido de sellos con la reserva ya marcada «Llegó». */
async function loQueViene(tx: Prisma.TransactionClient, venueId: string, reservationId: string): Promise<LoQueVieneAlLlegar> {
  const [r, config, suya, unida] = await Promise.all([
    tx.reservation.findUniqueOrThrow({
      where: { id: reservationId },
      select: { customerId: true, depositStatus: true, depositAmount: true, refundStatus: true, depositSettledAt: true },
    }),
    tx.loyaltyConfig.findUnique({ where: { venueId } }),
    tx.order.findFirst({ where: { venueId, reservationId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } }, select: { id: true } }),
    cuentaUnidaDeLaLlegada(tx, { reservationId, venueId }),
  ])
  const total = reservaTraeAnticipoPorAplicar(r) && !suya && !unida ? await totalDeLaLlegada(tx, { venueId, reservationId }) : null
  return {
    cuenta: total && { total: Number(total), pagado: Number(Prisma.Decimal.min(r.depositAmount!, total)) },
    sello: !!config?.stampsEnabled && !!r.customerId && (await llegadaDaElSello(tx, { venueId, reservationId, config })).da,
  }
}

/**
 * hz:39ee10e9:D9 · `undoNoShow` de verdad y sin escribir nada: lo que cambiaría, o el rechazo que daría al guardar. `null`: ya estaba
 * corregida.
 */
export async function ensayarSiLlego(
  cmd: Omit<UndoNoShowCommand, 'ensayo' | 'visto'>,
): Promise<{ corregido: LoQueSeCorrige; despues: LoQueVieneAlLlegar } | null> {
  try {
    await prisma.$transaction(tx => undoNoShow(tx, { ...cmd, ensayo: true }))
  } catch (error) {
    if (!(error instanceof EnsayoDeSiLlego)) throw error
    const { corregido, despues } = error
    return { corregido, despues: { ...despues, sello: despues.sello && (await venueHasFeatureAccess(cmd.venueId, 'LOYALTY_PROGRAM')) } }
  }
  return null
}

/** «Marcar resuelto»: cierra el pendiente con quién, cuándo y una nota. Repetirlo devuelve la fecha de la primera vez. */
export async function resolveNoShowCorrection(
  venueId: string,
  reservationId: string,
  staffId: string,
  note?: string,
  source?: CheckInSource | 'MCP',
): Promise<{ resolvedAt: Date }> {
  const resolvedAt = new Date()
  return prisma.$transaction(async tx => {
    const { count } = await tx.reservationNoShowCorrection.updateMany({
      where: { venueId, reservationId, resolvedAt: null },
      data: { resolvedAt, resolvedByStaffId: staffId, resolvedNote: note ?? null },
    })
    if (count === 0) {
      const existing = await tx.reservationNoShowCorrection.findFirst({ where: { venueId, reservationId }, select: { resolvedAt: true } })
      if (!existing?.resolvedAt) throw new NotFoundError('Esta reservación no tiene una corrección de «No se presentó»')
      return { resolvedAt: existing.resolvedAt }
    }
    const organizationId = await venueOrganizationId(tx, venueId)
    await tx.activityLog.create({
      data: {
        ...activityActorFields({ type: 'HUMAN', staffId }, organizationId),
        venueId,
        action: 'RESERVATION_NO_SHOW_CORRECTION_RESOLVED',
        entity: 'Reservation',
        entityId: reservationId,
        data: { note: note ?? null, source: source ?? null },
      },
    })
    return { resolvedAt }
  })
}
