import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { diaDeNegocioDe } from '@/utils/diaDeNegocio'
import { SALIDA_MARGEN_DESPUES_MIN, SALIDA_PAGO_ANTES_MIN } from '../constants'
import { closesAt } from '../hours'

const MIN = 60_000

/** Cuándo ponerse a prepararlo: su salida menos lo que tarda, nunca antes de que empiece la clase. */
export const horaDePreparar = (p: { empieza: Date; salida: Date; prepMinutes: number }): Date =>
  new Date(Math.max(p.salida.getTime() - p.prepMinutes * MIN, p.empieza.getTime()))

/**
 * Shake al salir de clase (hz:a5bfc2b4:D1): ¿la barra sirve para la salida de esta clase? `prepararDesde` = `horaDePreparar`;
 * `cierre` = cuándo cierra la barra esa vez. `null` si no está abierta de corrido desde SALIDA_PAGO_ANTES_MIN antes de la clase (paga
 * antes de entrar) hasta SALIDA_MARGEN_DESPUES_MIN después de la salida, o si el día de negocio cambia (4:00) entre que se prepara y que
 * se recoge. Las franjas pegadas cuentan como una (R32, `closesAt`).
 */
export function ventanaDeSalida(p: {
  hours: HorarioSemanal | null
  timezone: string
  empieza: Date
  salida: Date
  prepMinutes: number
}): { prepararDesde: Date; cierre: Date } | null {
  const { hours, timezone, empieza, salida } = p
  // `closesAt` ya da null sin horario o si a esa hora está cerrada.
  const cierre = closesAt(hours, new Date(empieza.getTime() - SALIDA_PAGO_ANTES_MIN * MIN), timezone)
  const recogeHasta = new Date(salida.getTime() + SALIDA_MARGEN_DESPUES_MIN * MIN)
  if (!cierre || cierre < recogeHasta) return null

  const prepararDesde = horaDePreparar(p)
  if (diaDeNegocioDe(prepararDesde, timezone) !== diaDeNegocioDe(recogeHasta, timezone)) return null
  return { prepararDesde, cierre }
}
