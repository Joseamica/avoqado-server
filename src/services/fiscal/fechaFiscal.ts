import { BadRequestError } from '../../errors/AppError'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 'AAAA-MM-DD' → mediodía UTC (así el día no se corre por zona horaria); si no es un día de calendario, 400. Un día desbordado (31-feb)
 * NO es NaN: V8 lo corre al mes siguiente, y la póliza quedaba en otro mes que su periodo y su declaración.
 */
export function fechaFiscal(texto: string, nombre = 'La fecha'): Date {
  if (!DATE_RE.test(texto)) throw new BadRequestError(`${nombre} debe tener formato AAAA-MM-DD.`)
  const fecha = new Date(`${texto}T12:00:00.000Z`)
  if (Number.isNaN(fecha.getTime()) || fecha.toISOString().slice(0, 10) !== texto) {
    throw new BadRequestError(`${nombre} '${texto}' no es válida.`)
  }
  return fecha
}
