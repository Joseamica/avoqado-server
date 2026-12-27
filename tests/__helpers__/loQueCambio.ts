/**
 * hz:39ee10e9:D9 · Qué cambió en la base entre dos momentos: así una prueba compara lo que el asistente ENSEÑÓ antes del «sí» con lo que ese
 * «sí» GUARDÓ, sin que nadie tenga que acordarse de qué tablas toca el servicio.
 */
import prisma from '@/utils/prismaClient'

export type Fila = Record<string, unknown>
export type Foto = Map<string, { tabla: string; id: string; fila: Fila }>
export interface Cambio {
  tabla: string
  id: string
  /** La fila entera, para saber de quién es aunque eso no haya cambiado. */
  fila: Fila
  /** Sólo las columnas que cambiaron. `null`: la fila es nueva. */
  antes: Fila | null
  /** Sólo las columnas que cambiaron. `null`: la fila se borró. */
  despues: Fila | null
}

let consulta: string | undefined

/** Una sola consulta con todas las tablas: cada fila con su nombre de tabla y su llave primaria (o la fila entera si no tiene). */
async function consultaDeTodo(): Promise<string> {
  const tablas = await prisma.$queryRaw<Array<{ tabla: string; llave: string[] | null }>>`
    SELECT c.relname AS tabla,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = c.oid AND i.indisprimary) AS llave
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> '_prisma_migrations'`
  return tablas
    .map(({ tabla, llave }) => {
      const id = llave ? `concat_ws('·', ${llave.map(k => `t."${k}"::text`).join(', ')})` : 'to_jsonb(t)::text'
      return `SELECT '${tabla}' AS tabla, ${id} AS id, to_jsonb(t) AS fila FROM "${tabla}" t`
    })
    .join(' UNION ALL ')
}

export async function fotoDeLaBase(): Promise<Foto> {
  consulta ??= await consultaDeTodo()
  const filas = await prisma.$queryRawUnsafe<Array<{ tabla: string; id: string; fila: Fila }>>(consulta)
  return new Map(filas.map(f => [`${f.tabla}|${f.id}`, f]))
}

/** Algunos avisos se escriben sin esperarlos: la foto que cuenta es la primera que ya no se mueve. */
export async function fotoQuieta(): Promise<Foto> {
  let foto = await fotoDeLaBase()
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 50))
    const otra = await fotoDeLaBase()
    if (!loQueCambio(foto, otra).length) return otra
    foto = otra
  }
  throw new Error('La base siguió cambiando 2 segundos después de contestar: no se puede comparar.')
}

export function loQueCambio(antes: Foto, despues: Foto): Cambio[] {
  const cambios: Cambio[] = []
  for (const [llave, { tabla, id, fila }] of despues) {
    const vieja = antes.get(llave)?.fila ?? null
    const distintas = Object.keys(fila).filter(k => (vieja ? JSON.stringify(fila[k]) !== JSON.stringify(vieja[k]) : fila[k] !== null))
    if (!distintas.length) continue
    const solo = (f: Fila) => Object.fromEntries(distintas.map(k => [k, f[k]]))
    cambios.push({ tabla, id, fila, antes: vieja && solo(vieja), despues: solo(fila) })
  }
  for (const [llave, { tabla, id, fila }] of antes) if (!despues.has(llave)) cambios.push({ tabla, id, fila, antes: fila, despues: null })
  return cambios
}
