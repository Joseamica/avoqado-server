import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

/**
 * Huella corta y opaca de la base de datos (Codex f3-código r2 #1, r3 y r4, hz:e255fb63:D3). El SERVIDOR la pone en `/health`
 * como `bd`, recalculada a lo más cada minuto (`crearHuellaDeLaBase`); el script de la fase 3 la calcula con SU conexión, con
 * ESTA misma función y con el MISMO método que dice el valor del servidor, y exige que coincidan: así sabe que el servidor en
 * vivo habla con la MISMA base que va a convertir. No dice nada de la base (ni nombre ni host).
 *
 * El valor es `<método>-<12 hex>`, los primeros 12 hex del sha256 de:
 * - `sys`: `sys:<system_identifier>/<current_database()>` (el clúster), si el usuario puede leer `pg_control_system()`;
 * - `oid` (respaldo, cualquier usuario lo lee): `oid:<oid de la base>/<current_database()>/<arranque de Postgres>`. El arranque
 *   (`pg_postmaster_start_time()`, en microsegundos desde 1970: no depende de la zona de la sesión) separa dos clústeres con el
 *   mismo nombre de base y el mismo oid. Si Postgres se reinicia, la huella cambia: `/health` trae la nueva en a lo más un
 *   minuto y, mientras tanto, el script se niega («otra base… reintenta en un minuto»): seguro, nunca acepta de más.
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

/** Cuánto vale la huella guardada antes de volver a calcularla (Codex f3-código r4: un reinicio de Postgres cambia la `oid`). */
export const VIGENCIA_DE_LA_HUELLA_MS = 60_000
/** `/health` es la revisión de salud de Render: nunca espera a la base más que esto (si no, contesta con la última buena). */
export const ESPERA_MAXIMA_DE_LA_HUELLA_MS = 1_000

/**
 * La huella para `/health`: se calcula al pedirla, se guarda en memoria a lo más `VIGENCIA_DE_LA_HUELLA_MS` y luego se recalcula.
 * - Una sola consulta en vuelo: las peticiones que llegan mientras tanto esperan la misma.
 * - Si el cálculo falla, `avisar` y se queda la última buena (o ninguna) otro minuto. Nunca lanza.
 * - Si la base tarda más de `esperaMaxima`, contesta con la última buena y el cálculo sigue solo: la salud nunca se cuelga.
 */
export function crearHuellaDeLaBase(
  db: Pick<PrismaClient, '$queryRaw'>,
  o: { avisar?: (e: unknown) => void; ahora?: () => number; esperaMaxima?: number } = {},
): () => Promise<string | undefined> {
  const ahora = o.ahora ?? (() => Date.now())
  let valor: string | undefined
  let calculadaEn = -Infinity
  let enVuelo: Promise<string | undefined> | undefined
  const avisar = (e: unknown) => {
    try {
      o.avisar?.(e)
    } catch {
      // el aviso tampoco puede tumbar la salud
    }
  }
  return () => {
    if (ahora() - calculadaEn < VIGENCIA_DE_LA_HUELLA_MS) return Promise.resolve(valor)
    enVuelo ??= calcularHuellaDeLaBase(db)
      .then(
        h => (valor = h),
        e => {
          avisar(e)
          return valor
        },
      )
      .finally(() => {
        calculadaEn = ahora()
        enVuelo = undefined
      })
    return conTope(enVuelo, o.esperaMaxima ?? ESPERA_MAXIMA_DE_LA_HUELLA_MS, () => valor)
  }
}

function conTope<T>(p: Promise<T>, ms: number, siNo: () => T): Promise<T> {
  let reloj: ReturnType<typeof setTimeout> | undefined
  const tope = new Promise<T>(r => {
    reloj = setTimeout(() => r(siNo()), ms)
    reloj.unref?.()
  })
  return Promise.race([p, tope]).finally(() => clearTimeout(reloj))
}
