import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

/**
 * Huella corta y opaca de la base de datos (Codex f3-código r2 #1, hz:e255fb63:D3). El SERVIDOR la calcula UNA vez al arrancar y la
 * pone en `/health` como `bd`; el script de la fase 3 la calcula con SU conexión, con ESTA misma función, y exige que coincidan:
 * así sabe que el servidor en vivo habla con la MISMA base que va a convertir. No dice nada de la base (ni nombre ni host).
 *
 * Primeros 12 hex del sha256 de:
 * - `sys:<system_identifier>/<current_database()>` (el clúster), si el usuario puede leer `pg_control_system()`;
 * - si esa consulta falla (permiso), `oid:<oid de la base>/<current_database()>`, que cualquier usuario lee.
 * El prefijo evita que los dos caminos coincidan por accidente. Sin dependencias que lleguen a Prisma en ejecución: el script la
 * importa.
 */
export async function calcularHuellaDeLaBase(db: Pick<PrismaClient, '$queryRaw'>): Promise<string> {
  type Fila = Array<{ id: string; bd: string }>
  let metodo = 'sys'
  let filas: Fila
  try {
    filas = await db.$queryRaw<Fila>`SELECT system_identifier::text AS id, current_database() AS bd FROM pg_control_system()`
  } catch {
    metodo = 'oid'
    filas = await db.$queryRaw<Fila>`
      SELECT (SELECT oid FROM pg_database WHERE datname = current_database())::text AS id, current_database() AS bd`
  }
  const [fila] = filas
  if (!fila?.id || !fila?.bd) throw new Error('La base no devolvió con qué identificarse.')
  return createHash('sha256').update(`${metodo}:${fila.id}/${fila.bd}`).digest('hex').slice(0, 12)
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
