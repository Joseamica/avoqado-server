import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

/**
 * Huella corta y opaca de la base de datos (Codex f3-código r2 #1, r3, r4 y r6, hz:e255fb63:D3). El SERVIDOR la pone en
 * `/health` como `bd`, sólo si la calculó bien hace menos de un minuto (`crearHuellaDeLaBase`); el script de la fase 3 la calcula
 * con SU conexión, con ESTA misma función y con el MISMO método que dice el valor del servidor, y exige que coincidan: así sabe
 * que el servidor en vivo habla con la MISMA base que va a convertir. No dice nada de la base (ni nombre ni host).
 * El proceso no cambia de base sin reiniciarse (Prisma fija la URL al arrancar): la huella de un servidor vivo sólo cambia si
 * Postgres se reinicia (método `oid`).
 *
 * El valor es `<método>-<12 hex>`, los primeros 12 hex del sha256 de:
 * - `sys`: `sys:<system_identifier>/<current_database()>` (el clúster), si el usuario puede leer `pg_control_system()`;
 * - `oid` (respaldo, cualquier usuario lo lee): `oid:<oid de la base>/<current_database()>/<arranque de Postgres>`. El arranque
 *   (`pg_postmaster_start_time()`, en microsegundos desde 1970: no depende de la zona de la sesión) separa dos clústeres con el
 *   mismo nombre de base y el mismo oid. Si Postgres se reinicia, la huella cambia: `/health` trae la nueva (o nada) en a lo
 *   más un minuto y, mientras tanto, el script se niega («… reintenta en un minuto»): seguro, nunca acepta de más.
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

/** Cuánto vale una huella calculada: pasado esto, ya no sale (Codex f3-código r4 y r6). */
export const VIGENCIA_DE_LA_HUELLA_MS = 60_000
/** `/health` es la revisión de salud de Render: nunca espera a la base más que esto. */
export const ESPERA_MAXIMA_DE_LA_HUELLA_MS = 1_000

type Vuelo = { desde: number; p: Promise<string | undefined> }

/**
 * La huella para `/health` (Codex f3-código r4, r5 y r6): sale SÓLO si se calculó BIEN hace menos de `VIGENCIA_DE_LA_HUELLA_MS`;
 * nunca una vencida.
 * - Vigente: contesta la guardada (o nada, si el último cálculo falló).
 * - Vencida y sin consulta en vuelo: arranca una y la espera a lo más `esperaMaxima`; si no llega, contesta sin huella.
 * - Vencida y con una consulta en vuelo: contesta sin huella al instante. Con la base colgada, a lo más un chequeo por minuto espera.
 * - Una consulta en vuelo por más de `VIGENCIA_DE_LA_HUELLA_MS` se abandona (la siguiente petición arranca otra) y lo que conteste
 *   después no pisa nada.
 * - Si el cálculo falla: `avisar` y sin huella durante el minuto siguiente. Nunca lanza.
 */
export function crearHuellaDeLaBase(
  db: Pick<PrismaClient, '$queryRaw'>,
  o: { avisar?: (e: unknown) => void; ahora?: () => number; esperaMaxima?: number } = {},
): () => Promise<string | undefined> {
  const ahora = o.ahora ?? (() => Date.now())
  let valor: string | undefined
  let calculadaEn = -Infinity
  let enVuelo: Vuelo | undefined
  const avisar = (e: unknown) => {
    try {
      o.avisar?.(e)
    } catch {
      // el aviso tampoco puede tumbar la salud
    }
  }
  // Sólo la consulta vigente escribe el resultado; una abandonada no pisa nada ni contesta.
  const terminar = (vuelo: Vuelo, h?: string) => {
    if (enVuelo !== vuelo) return undefined
    valor = h
    calculadaEn = ahora()
    enVuelo = undefined
    return valor
  }
  return () => {
    if (ahora() - calculadaEn < VIGENCIA_DE_LA_HUELLA_MS) return Promise.resolve(valor)
    if (enVuelo && ahora() - enVuelo.desde < VIGENCIA_DE_LA_HUELLA_MS) return Promise.resolve(undefined)
    const vuelo: Vuelo = {
      desde: ahora(),
      p: calcularHuellaDeLaBase(db).then(
        h => terminar(vuelo, h),
        e => {
          avisar(e)
          return terminar(vuelo)
        },
      ),
    }
    enVuelo = vuelo
    return conTope(vuelo.p, o.esperaMaxima ?? ESPERA_MAXIMA_DE_LA_HUELLA_MS, () => undefined)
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
