/**
 * hz:2790c379:D2 · El dueño cambia la política de cancelación y ya había reservas. Antes se aplicaba la de HOY: la clienta que reservó con
 * «se devuelve si cancelas con 12 h» perdía su clase del paquete si el dueño la cambiaba a «nunca».
 *
 * Regla general (founder, 28-dic): lo acordado conserva sus condiciones; el cambio vale para lo nuevo. Quien ya reservó conserva la SUYA
 * completa, salvo que la de hoy le convenga igual o más en todo: entonces vale la de hoy. Nunca se mezclan ajustes de las dos: juntar el
 * «puede cambiar» de una con el plazo de la otra da un derecho que el negocio nunca ofreció (Codex r1 #3).
 *
 * La reserva no copia su política: el negocio guarda cómo estaba antes de cada cambio (`ReservationSettings.politicasAnteriores`) y aquí se
 * busca la que regía cuando reservó. Todo lo que decide sobre una reserva que YA existe pasa por aquí.
 */
import type { Reservation } from '@prisma/client'
import type { AjustesConHistorial, ReservationConfig } from '@/services/dashboard/reservationSettings.service'

/** Lo que se le prometió a quien reservó. La multa por no llegar no está: sólo se anota, nadie la cobra. */
const AJUSTES = [
  'allowCustomerCancel',
  'allowCustomerReschedule',
  'minHoursBeforeStart',
  'forfeitDeposit',
  'creditRefundMode',
  'creditFreeRefundHoursBefore',
  'creditLateRefundPercent',
  'creditNoShowRefund',
] as const
export type AjustesDeCancelacion = Pick<ReservationConfig['cancellation'], (typeof AJUSTES)[number]>
type Anterior = AjustesDeCancelacion & { hasta: string }

const leer = (json: unknown) => (Array.isArray(json) ? (json as Anterior[]) : [])

/**
 * Las versiones con la de antes agregada; `undefined` si ningún ajuste cambió de valor (el panel reenvía todos cada vez que guarda).
 * Ninguna se olvida: el personal agenda sin tope de anticipación, y sin la suya esa reserva tomaría la siguiente (Codex r1 del código, #1).
 */
export function agregarPoliticaAnterior(
  json: unknown,
  antes: AjustesDeCancelacion,
  despues: AjustesDeCancelacion,
  ahora: Date,
): Anterior[] | undefined {
  if (AJUSTES.every(a => antes[a] === despues[a])) return undefined
  const suyos = Object.fromEntries(AJUSTES.map(a => [a, antes[a]])) as unknown as AjustesDeCancelacion
  return [...leer(json), { ...suyos, hasta: ahora.toISOString() }]
}

/** `politicaDesde`: cuándo aceptó, si fue antes de que existiera esta fila (cambió de clase, o pagó y la cita se creó después). */
type Reservada = Pick<Reservation, 'createdAt' | 'politicaDesde'>
export const cuandoAcepto = (r: Reservada) => r.politicaDesde ?? r.createdAt

/** La que regía cuando reservó, si después cambió; `null`, la de hoy. */
export const laVigenteAlReservar = (json: unknown, reserva: Reservada): AjustesDeCancelacion | null =>
  leer(json).find(v => Date.parse(v.hasta) >= cuandoAcepto(reserva).getTime()) ?? null

const MODO = { NEVER: 0, TIME_BASED: 1, ALWAYS: 2 }

/** ¿La de hoy le conviene igual o más en TODO? */
export function leConvieneLaDeHoy(suya: AjustesDeCancelacion, deHoy: AjustesDeCancelacion): boolean {
  // `null` = sin mínimo: todavía mejor que 0 (hasta que empieza).
  const horas = (p: AjustesDeCancelacion) => p.minHoursBeforeStart ?? -1
  const clases =
    suya.creditRefundMode === 'TIME_BASED' && deHoy.creditRefundMode === 'TIME_BASED'
      ? deHoy.creditFreeRefundHoursBefore <= suya.creditFreeRefundHoursBefore &&
        deHoy.creditLateRefundPercent >= suya.creditLateRefundPercent
      : MODO[deHoy.creditRefundMode] >= MODO[suya.creditRefundMode]
  return (
    clases &&
    horas(deHoy) <= horas(suya) &&
    (deHoy.allowCustomerCancel || !suya.allowCustomerCancel) &&
    (deHoy.allowCustomerReschedule || !suya.allowCustomerReschedule) &&
    (deHoy.creditNoShowRefund || !suya.creditNoShowRefund) &&
    (suya.forfeitDeposit || !deHoy.forfeitDeposit)
  )
}

/**
 * La política de una reserva que ya existe. `ajustes` se piden con su historial (`getReservationSettings(venueId, client, true)`): una sola
 * lectura, y el tipo lo exige.
 */
export function politicaConQueReservo(
  { cancellation: deHoy, politicasAnteriores }: Pick<AjustesConHistorial, 'cancellation' | 'politicasAnteriores'>,
  reserva: Reservada,
): ReservationConfig['cancellation'] {
  const suya = laVigenteAlReservar(politicasAnteriores, reserva)
  if (!suya || leConvieneLaDeHoy(suya, deHoy)) return deHoy
  return { ...deHoy, ...Object.fromEntries(AJUSTES.map(a => [a, suya[a]])) }
}
