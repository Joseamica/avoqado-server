/**
 * El periodo del panel de varios negocios: qué días de negocio (4:00 → 4:00) se leen en la zona de cada sucursal, contra cuáles se
 * comparan y con qué barras se pinta. «Hoy» y «ayer» los decide el SERVIDOR: hoy, zona por zona; ayer, una sola fecha para todas.
 */
import { BadRequestError } from '@/errors/AppError'
import { MENSAJES_DE_COMPARAR, rangoComparado } from '@/services/dashboard/salesSummaryComparar'
import type { Cubeta } from '@/services/negocios/ventasPorSucursal'
import { diaDeNegocioDe, finDelDiaDeNegocio, horasDesdeElCorte, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

/** `from` y `to`: 'YYYY-MM-DD', días de negocio, los dos incluidos. */
export type PeriodoPedido = { period: 'today' | 'yesterday' } | { period: 'custom'; from: string; to: string }
/** El que ya se puede leer. Sólo «hoy» va sin fechas, porque cada zona lee el suyo; las demás son las mismas en todas las zonas. */
export type PeriodoFijado = { period: 'today' } | { period: 'yesterday' | 'custom'; from: string; to: string }

interface Tramo {
  desde: Date
  hasta: Date
}
export interface RangoDeZona {
  zona: string
  /** Hasta el instante de la lectura si el periodo va a la mitad. */
  actual: Tramo
  comparado: Tramo
  untilSameTime: boolean
}

function diasPedidos(p: PeriodoFijado, zona: string, T: Date): { from: string; to: string } {
  if (p.period !== 'today') return p
  const hoy = hoyDeNegocio(zona, T)
  return { from: hoy, to: hoy }
}

/** `null` si el periodo todavía no empieza en esa zona. Un día suelto va contra el mismo día de la semana pasada. */
export function periodoDelPanel(p: PeriodoFijado, zona: string, T: Date): RangoDeZona | null {
  const { from, to } = diasPedidos(p, zona, T)
  const inicio = inicioDelDiaDeNegocio(from, zona).toISOString()
  const fin = finDelDiaDeNegocio(to, zona).toISOString()
  if (to < from) throw new BadRequestError('La fecha final va antes que la inicial.')

  const rango = rangoComparado(inicio, fin, from === to ? 'same_weekday' : 'previous_period', zona, T)
  if (rango.status === 'tooLong') throw new BadRequestError(MENSAJES_DE_COMPARAR.tooLong)
  if (rango.status !== 'ok') return null
  const tramo = (r: { startDate: string; endDate: string }): Tramo => ({ desde: new Date(r.startDate), hasta: new Date(r.endDate) })
  return { zona, actual: tramo(rango.base), comparado: tramo(rango.comparado), untilSameTime: rango.untilSameTime }
}

/** Un `custom` que es sólo el día de hoy es `today`, y uno que es sólo ayer, `yesterday`. Qué fecha es ayer lo dice `zona`, la principal. */
export function normalizarPeriodo(p: PeriodoPedido, zona: string, T: Date): PeriodoFijado {
  const hoy = hoyDeNegocio(zona, T)
  const ayer = addCivilDays(hoy, -1)
  const esSolo = (dia: string) => p.period === 'custom' && p.from === dia && p.to === dia
  if (p.period === 'today' || esSolo(hoy)) return { period: 'today' }
  if (p.period === 'yesterday' || esSolo(ayer)) return { period: 'yesterday', from: ayer, to: ayer }
  return p
}

/** Un día, por hora; hasta 62, por día; más, por mes. */
export function cubetaDe(p: PeriodoFijado): Cubeta {
  if (p.period === 'today' || p.from === p.to) return 'hour'
  return p.to < addCivilDays(p.from, 62) ? 'day' : 'month'
}

/**
 * Las barras, en orden, y con cuál se compara cada una: por posición, el primer día con el primer día. Si el periodo comparado trae más
 * días que el actual (enero contra febrero), los que sobran no tienen barra; el total comparado sí los cuenta.
 */
export function barrasDe(rangos: RangoDeZona[], cubeta: Cubeta): { key: string; compareKey: string | null }[] {
  if (cubeta === 'hour') {
    return horasDesdeElCorte().map(h => {
      const key = String(h).padStart(2, '0')
      return { key, compareKey: key }
    })
  }
  const llaves = (lado: 'actual' | 'comparado') => {
    const todas = new Set<string>()
    for (const r of rangos) {
      const ultimo = diaDeNegocioDe(r[lado].hasta, r.zona)
      for (let dia = diaDeNegocioDe(r[lado].desde, r.zona); dia <= ultimo; dia = addCivilDays(dia, 1)) {
        todas.add(cubeta === 'day' ? dia : dia.slice(0, 7))
      }
    }
    return [...todas].sort()
  }
  // Si alguno no empieza en día 1, un mes saldría contra un pedazo de otro (enero completo contra 3 días de octubre): barras sin comparar.
  const enDia1 = rangos.every(r => [r.actual, r.comparado].every(t => diaDeNegocioDe(t.desde, r.zona).endsWith('-01')))
  const comparadas = cubeta === 'day' || enDia1 ? llaves('comparado') : []
  return llaves('actual').map((key, i) => ({ key, compareKey: comparadas[i] ?? null }))
}
