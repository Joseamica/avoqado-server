import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

/**
 * Huella corta y opaca de la base de datos (Codex f3-código r2 #1 y r3, hz:e255fb63:D3). El SERVIDOR la calcula UNA vez al arrancar
 * y la pone en `/health` como `bd`; el script de la fase 3 la calcula con SU conexión, con ESTA misma función y con el MISMO método
 * que dice el valor del servidor, y exige que coincidan: así sabe que el servidor en vivo habla con la MISMA base que va a
 * convertir. No dice nada de la base (ni nombre ni host).
 *
 * El valor es `<método>-<12 hex>`, los primeros 12 hex del sha256 de:
 * - `sys`: `sys:<system_identifier>/<current_database()>` (el clúster), si el usuario puede leer `pg_control_system()`;
 * - `oid` (respaldo, cualquier usuario lo lee): `oid:<oid de la base>/<current_database()>/<arranque de Postgres>`. El arranque
 *   (`pg_postmaster_start_time()`, en microsegundos desde 1970: no depende de la zona de la sesión) separa dos clústeres con el
 *   mismo nombre de base y el mismo oid. Si Postgres se reinicia DESPUÉS de que arrancó el SERVIDOR, la huella del servidor queda
 *   vieja y el script se niega («otra base»): es seguro (nunca acepta de más) y se arregla volviendo a desplegar el SERVIDOR.
 * El prefijo `sys:`/`oid:` dentro del hash evita que los dos métodos coincidan por accidente. Sin dependencias que lleguen a Prisma
 * en ejecución: el script la importa.
 */
export type MetodoDeHuella = 'sys' | 'oid'

type Fila = Array<{ id: string; bd: string; arranque?: string }>

async function leerIdentidad(db: Pick<PrismaClient, '$queryRaw'>, metodo: MetodoDeHuella): Promise<string> {
  const [fila] =
    metodo === 'sys'
      ? await db.$queryRaw<Fila>`SELECT system_identifier::text AS id, current_database() AS bd FROM pg_control_system()`
      : await db.$queryRaw<Fila>`
          SELECT (SELECT oid FROM pg_database WHERE datname = current_database())::text AS id, current_database() AS bd,
                 (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text AS arranque`
  if (!fila?.id || !fila?.bd || (metodo === 'oid' && !fila.arranque)) throw new Error('La base no devolvió con qué identificarse.')
  const entrada = metodo === 'sys' ? `sys:${fila.id}/${fila.bd}` : `oid:${fila.id}/${fila.bd}/${fila.arranque}`
  return `${metodo}-${createHash('sha256').update(entrada).digest('hex').slice(0, 12)}`
}

/**
 * Con `metodo`, calcula SÓLO ese (lanza si esta conexión no puede): lo usa el script con el método que reporta el servidor. Sin él
 * (el arranque del SERVIDOR), `sys` y, si esa consulta falla, `oid`.
 */
export async function calcularHuellaDeLaBase(db: Pick<PrismaClient, '$queryRaw'>, metodo?: MetodoDeHuella): Promise<string> {
  if (metodo) return leerIdentidad(db, metodo)
  try {
    return await leerIdentidad(db, 'sys')
  } catch {
    return leerIdentidad(db, 'oid')
  }
}

/** El método de un valor `bd` bien formado (`sys-<12 hex>` u `oid-<12 hex>`), o `null`. */
export function metodoDeHuella(bd: unknown): MetodoDeHuella | null {
  const m = typeof bd === 'string' ? /^(sys|oid)-[0-9a-f]{12}$/.exec(bd) : null
  return m ? (m[1] as MetodoDeHuella) : null
}

let huella: string | undefined

/** La huella calculada al arrancar, o `undefined` si la consulta falló (entonces `/health` no trae `bd`). */
export const huellaDeLaBase = (): string | undefined => huella

/** Al arrancar, sin esperarla: nunca lanza ni frena el arranque; si falla, `avisar` y `/health` sigue sin `bd`. */
export function iniciarHuellaDeLaBase(db: Pick<PrismaClient, '$queryRaw'>, avisar: (e: unknown) => void = () => undefined): Promise<void> {
  return calcularHuellaDeLaBase(db).then(
    h => {
      huella = h
    },
    e => {
      try {
        avisar(e)
      } catch {
        // el aviso tampoco puede tumbar el arranque
      }
    },
  )
}
