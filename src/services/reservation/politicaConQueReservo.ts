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
import type { Prisma, Reservation } from '@prisma/client'
import type { ReservationConfig } from '@/services/dashboard/reservationSettings.service'
import prisma from '@/utils/prismaClient'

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

/** Se reserva hasta con 365 días (`maxAdvanceDays`): pasado eso, ninguna reserva viva usa esa versión. */
const DIAS_QUE_SE_GUARDAN = 400

const leer = (json: unknown) => (Array.isArray(json) ? (json as Anterior[]) : [])

/** Las versiones con la de antes agregada; `undefined` si ningún ajuste cambió de valor (el panel reenvía todos cada vez que guarda). */
export function agregarPoliticaAnterior(
  json: unknown,
  antes: AjustesDeCancelacion,
  despues: AjustesDeCancelacion,
  ahora: Date,
): Anterior[] | undefined {
  if (AJUSTES.every(a => antes[a] === despues[a])) return undefined
  const suyos = Object.fromEntries(AJUSTES.map(a => [a, antes[a]])) as unknown as AjustesDeCancelacion
  const desde = ahora.getTime() - DIAS_QUE_SE_GUARDAN * 86_400_000
  return [...leer(json).filter(v => Date.parse(v.hasta) >= desde), { ...suyos, hasta: ahora.toISOString() }]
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
 * Con la política de hoy ya leída, la de cada reserva del negocio que ya existe. `deHoy` se lee ANTES: si el dueño guarda en medio, la
 * anterior ya viene aquí.
 */
export async function politicasConQueReservaron<T extends AjustesDeCancelacion>(
  deHoy: T,
  venueId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<(reserva: Reservada) => T> {
  const fila = await client.reservationSettings.findUnique({ where: { venueId }, select: { politicasAnteriores: true } })
  return reserva => {
    const suya = laVigenteAlReservar(fila?.politicasAnteriores, reserva)
    if (!suya || leConvieneLaDeHoy(suya, deHoy)) return deHoy
    return { ...deHoy, ...Object.fromEntries(AJUSTES.map(a => [a, suya[a]])) }
  }
}

/** La de una sola. */
export const politicaConQueReservo = async <T extends AjustesDeCancelacion>(
  deHoy: T,
  reserva: Reservada & Pick<Reservation, 'venueId'>,
  client?: Prisma.TransactionClient | typeof prisma,
): Promise<T> => (await politicasConQueReservaron(deHoy, reserva.venueId, client))(reserva)
