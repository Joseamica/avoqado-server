/**
 * hz:fa9494ad:D11: el EXCLUDE `reservation_staff_no_overlap` (la misma persona del equipo con dos citas que se cruzan) es el
 * respaldo de la revisión de disponibilidad. Si dispara (p. ej. reagendar en un negocio sin «elegir especialista», donde la
 * revisión no cuenta a la persona), Prisma lo envuelve en un error crudo y salía 500: el POS lo tomaba como «no sabemos si se
 * guardó». El handler global lo traduce UNA vez a 409 con este texto. Sin efectos secundarios: lo importan `app.ts` y pruebas.
 */
export const CHOQUE_DE_ESPECIALISTA = 'STAFF_TIME_CONFLICT'
export const MENSAJE_CHOQUE_DE_ESPECIALISTA = 'Este horario ya está reservado para este miembro del equipo. Elige otro horario.'

/** La forma de un error de Postgres 23P01 de ESA restricción; no basta con que un texto mencione su nombre. */
const VIOLACION = /code: "23P01"[\s\S]*reservation_staff_no_overlap/

export function esChoqueDeEspecialista(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return VIOLACION.test(message)
}
