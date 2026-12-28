import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { formatInVenueTimezone, inicioDeVigencia, venueStartOfDay } from '@/utils/datetime'

/**
 * Costos de proveedor y plazos de depósito: una versión por fecha de inicio. Rige la más nueva que ya empezó y no ha terminado, que es
 * como las leen el cobro y el calendario de depósitos. Por eso programar otra no toca a la de hoy: sigue sola hasta que empieza la
 * siguiente, aunque ésa se mueva o se quite (founder, 28-dic: hz:a2645786:D1; misma regla que la tarifa del negocio, D3).
 */
type Version = { id: string; effectiveFrom: Date; effectiveTo: Date | null }

export const sinTerminar = (en: Date) => ({ OR: [{ effectiveTo: null }, { effectiveTo: { gte: en } }] })

/** Un guardado a la vez por cuenta: el mismo candado, y en el mismo orden, que la tarjeta de costo del panel (`guardarCostoDeLaCuenta`). */
export async function enFilaPorCuenta(tx: Prisma.TransactionClient, que: 'costo' | 'plazo', merchantAccountId: string) {
  await tx.$queryRaw`SELECT 1 FROM "MerchantAccount" WHERE id = ${merchantAccountId} FOR KEY SHARE`
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`version-de-${que}:${merchantAccountId}`}, 0))::text`
}

/** De la lista ordenada de la más nueva a la más vieja, una por posición: la que rige; si ninguna, la próxima; y si no hay, la última. */
export function unaPorPosicion<T extends Omit<Version, 'id'>>(filas: T[], posicion: (fila: T) => string, ahora = new Date()): T[] {
  const programada = (f: T) => f.effectiveFrom > ahora
  const sirve = (f: T) => !f.effectiveTo || f.effectiveTo >= (programada(f) ? f.effectiveFrom : ahora)
  const elegida = new Map<string, T>()
  for (const f of filas) {
    const previa = elegida.get(posicion(f))
    if (!previa || (sirve(f) && (!sirve(previa) || programada(previa)))) elegida.set(posicion(f), f)
  }
  return filas.filter(f => elegida.get(posicion(f)) === f)
}

/**
 * La fecha nueva al editar, o `undefined` si no cambia. De una que ya empezó se conserva el instante si el día es el mismo, también el de una
 * vieja a medianoche UTC: el panel devuelve la medianoche UTC del día guardado, y moverla retrasaría una que ya rigió.
 */
export function fechaQueCambia(guardada: Date, pedida: Date | undefined, ahora: Date): Date | undefined {
  if (!pedida) return undefined
  const desde = guardada.getTime()
  if (guardada <= ahora && [desde, desde - (desde % 86_400_000)].includes(pedida.getTime())) return undefined
  const inicio = inicioDeVigencia(pedida)
  return inicio.getTime() === desde ? undefined : inicio
}

/** Con fecha de fin, al llegar ese día volvería uno viejo o no quedaría ninguno. Ninguna pantalla la manda; la tarjeta del panel tampoco la acepta. */
export function rechazarFechaDeFin(que: 'costo' | 'plazo', fin?: Date | null) {
  if (fin) throw new BadRequestError(`Un ${que} no lleva fecha de fin. Para cambiarlo desde otro día, guarda uno nuevo con esa fecha.`)
}

export function avisarFechaRepetida(que: 'costo' | 'plazo', repetida: unknown) {
  if (repetida)
    throw new ConflictError(
      `Ya hay un ${que} que empieza en esa fecha${que === 'costo' ? ' (puede estar desactivado)' : ''}. Corrige ése o elige otra fecha.`,
    )
}

export function avisarOtroEnMedio(que: 'costo' | 'plazo', otro: { effectiveFrom: Date } | null) {
  if (!otro) return
  const dia = formatInVenueTimezone(otro.effectiveFrom, undefined, 'dd/MM/yyyy')
  throw new BadRequestError(`Otro ${que} empezó el ${dia} y seguiría rigiendo. Elige una fecha posterior a ésa.`)
}

/** Uno programado se corrige libremente. De los que ya empezaron, sólo el que rige, y no se retrasa: quedarían días con otro o sin nada. */
export function exigirCorregible(que: 'costo' | 'plazo', esta: Version, rige: Version | null, desde: Date | undefined, ahora: Date) {
  if (rige?.id === esta.id) {
    if (desde && desde > esta.effectiveFrom && desde >= venueStartOfDay()) {
      throw new BadRequestError(`Este ${que} ya rige: no se puede retrasar. Para cambiarlo desde otro día, guarda uno nuevo con esa fecha.`)
    }
  } else if (rige && esta.effectiveFrom <= ahora) {
    throw new BadRequestError(`Este ${que} ya no es el que rige: hay otro más nuevo. Actualiza la página y corrige el de hoy.`)
  }
}
