/**
 * SQL del día de negocio (hz:117e7d39:D6): el texto SQL que agrupa por el mismo corte de `diaDeNegocio.ts`. Va APARTE de ese módulo
 * porque usa `sqlDates.ts` (que importa `@prisma/client` como valor) y `diaDeNegocio.ts` tiene que quedar puro: `datetime.ts` lo
 * importa y las capacidades del bot de soporte alcanzan `datetime.ts` sin tocar la base.
 */
import { zonaDelCalculo } from './sanitizeTimezone'
import { HORA_DE_CORTE, horaValida } from './diaDeNegocio'
import { localInstantRaw, localWallClockRaw } from './sqlDates'

/** SQL: el día de negocio (`date`) de una columna DateTime (UTC), `(<hora local> - INTERVAL 'h hours')::date`. */
export function diaDeNegocioSqlRaw(tz: string, colExpr: string, hora = HORA_DE_CORTE): string {
  return `(${localWallClockRaw(zonaDelCalculo(tz), colExpr)} - INTERVAL '${horaValida(hora)} hours')::date`
}

const UNIDADES = ['day', 'week', 'month']

/**
 * SQL: el inicio (`timestamptz`) del día, semana (desde el lunes) o mes de negocio de una columna DateTime: se trunca la hora
 * local menos el corte y se le regresa el corte. Para agrupar ventas por día de negocio con la etiqueta en el instante real.
 */
export function truncarAlNegocioSqlRaw(tz: string, colExpr: string, unidad: 'day' | 'week' | 'month', hora = HORA_DE_CORTE): string {
  if (!UNIDADES.includes(unidad)) throw new Error(`Unidad inválida: ${String(unidad)}`)
  const zona = zonaDelCalculo(tz)
  const h = horaValida(hora)
  return localInstantRaw(
    zona,
    `(DATE_TRUNC('${unidad}', ${localWallClockRaw(zona, colExpr)} - INTERVAL '${h} hours') + INTERVAL '${h} hours')`,
  )
}
