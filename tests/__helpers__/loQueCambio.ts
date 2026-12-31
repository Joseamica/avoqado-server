/**
 * hz:39ee10e9:D9 · Qué cambió en la base entre dos momentos: así una prueba compara lo que el asistente ENSEÑÓ antes del «sí» con lo que ese
 * «sí» GUARDÓ, sin que nadie tenga que acordarse de qué tablas toca el servicio.
 */
import { Prisma } from '@prisma/client'
import { Client } from 'pg'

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

/**
 * VERSIÓN DE REGRESO: las filas se leen crudas de Postgres y la base ya trae las columnas de la versión nueva. Este código no las conoce ni las
 * puede enseñar, así que no cuentan.
 */
const COLUMNAS = new Map(Prisma.dmmf.datamodel.models.map(m => [m.dbName ?? m.name, new Set(m.fields.map(f => f.dbName ?? f.name))]))
const conLoQueConoce = (tabla: string, fila: Fila): Fila => {
  const conocidas = COLUMNAS.get(tabla)
  return conocidas ? Object.fromEntries(Object.entries(fila).filter(([k]) => conocidas.has(k))) : fila
}

/**
 * Una sola conexión para todas las fotos. Cada conexión que lee las ~550 tablas se queda con unos 130 MB: repartidas entre las de Prisma, y
 * con cuatro procesos a la vez, dejaban sin memoria a la máquina del CI.
 */
let conexion: Promise<Client> | undefined
const conectada = () =>
  (conexion ??= (async () => {
    const c = new Client({ connectionString: process.env.DATABASE_URL })
    await c.connect()
    return c
  })())
afterAll(async () => {
  await (await conexion)?.end()
  conexion = ultima = undefined
})

/** La foto anterior: lo que no se ha escrito desde entonces se reusa y ni se vuelve a leer. */
let ultima: { foto: Foto; tablas: Set<string>; desde: string } | undefined

/**
 * Todas las filas de la base, cada una con su tabla y su llave primaria (o la fila entera si no tiene). Una fila cuyo `xmin` es anterior a la
 * foto pasada no ha cambiado: de ella sólo viaja su llave, para saber que sigue ahí.
 * ponytail: compara `xmin` de 32 bits; en un Postgres con más de 4 mil millones de transacciones haría falta la época.
 */
export async function fotoDeLaBase(): Promise<Foto> {
  const c = await conectada()
  const { rows: tablas } = await c.query<{ tabla: string; llave: string[] | null }>(`
    SELECT c.relname AS tabla,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = c.oid AND i.indisprimary) AS llave
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> '_prisma_migrations' AND pg_relation_size(c.oid) > 0
    ORDER BY c.relname`)
  const antes = ultima
  const partes = tablas.map(({ tabla, llave }) => {
    const id = llave ? `concat_ws('·', ${llave.map(k => `t."${k}"::text`).join(', ')})` : 'to_jsonb(t)::text'
    const fila = antes?.tablas.has(tabla) ? `CASE WHEN t.xmin::text::bigint >= ${antes.desde} THEN to_jsonb(t) END` : 'to_jsonb(t)'
    return `SELECT '${tabla}' AS tabla, ${id} AS id, ${fila} AS fila FROM "${tabla}" t`
  })
  // El corte va en la misma consulta: así es de la misma foto que las filas.
  const corte = `SELECT NULL AS tabla, pg_snapshot_xmin(pg_current_snapshot())::text AS id, NULL::jsonb AS fila`
  const { rows } = await c.query<{ tabla: string | null; id: string; fila: Fila | null }>([corte, ...partes].join(' UNION ALL '))
  let desde = '0'
  const foto: Foto = new Map()
  for (const { tabla, id, fila } of rows) {
    if (tabla === null) desde = id
    else foto.set(`${tabla}|${id}`, fila ? { tabla, id, fila: conLoQueConoce(tabla, fila) } : antes!.foto.get(`${tabla}|${id}`)!)
  }
  ultima = { foto, tablas: new Set(tablas.map(t => t.tabla)), desde }
  return foto
}

/** Algunas bitácoras se escriben sin esperarlas (la custodia de un SIM): la foto que cuenta es la que lleva 0.2 s sin moverse. */
export async function fotoQuieta(): Promise<Foto> {
  let foto = await fotoDeLaBase()
  for (let i = 0, iguales = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 50))
    const otra = await fotoDeLaBase()
    iguales = loQueCambio(foto, otra).length ? 0 : iguales + 1
    if (iguales === 4) return otra
    foto = otra
  }
  throw new Error('La base siguió cambiando 3 segundos después de contestar: no se puede comparar.')
}

export function loQueCambio(antes: Foto, despues: Foto): Cambio[] {
  const cambios: Cambio[] = []
  for (const [llave, { tabla, id, fila }] of despues) {
    const vieja = antes.get(llave)?.fila ?? null
    if (vieja === fila) continue
    const distintas = Object.keys(fila).filter(k => (vieja ? JSON.stringify(fila[k]) !== JSON.stringify(vieja[k]) : fila[k] !== null))
    if (!distintas.length) continue
    const solo = (f: Fila) => Object.fromEntries(distintas.map(k => [k, f[k]]))
    cambios.push({ tabla, id, fila, antes: vieja && solo(vieja), despues: solo(fila) })
  }
  for (const [llave, { tabla, id, fila }] of antes) if (!despues.has(llave)) cambios.push({ tabla, id, fila, antes: fila, despues: null })
  return cambios
}
