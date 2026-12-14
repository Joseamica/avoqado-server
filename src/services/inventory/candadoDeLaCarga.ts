/**
 * El candado de la carga del encendido de «lotes con importe» (hz:77bc0e80:D41, F1; R26 de la bitácora).
 *
 * UNA sola llave para todo el que escribe lotes y la carga: `hashtextextended('importe-de-lotes:carga', 0)`, como los demás candados
 * del repo (`ventasApagadas.ts`, `admisionIva.ts`). Sus dos modos:
 *  - COMPARTIDO: las semillas y demos (E24). Toman el candado y, ya con él, leen la marca `loadedAt` de la fila `lotes` de
 *    `ValuationSwitch`: si la carga está corriendo la esperan, y si ya terminó la leen puesta. Entre ellas no se estorban.
 *  - EXCLUSIVO: la carga (T11) y el rescate. Esperan a que termine toda semilla en curso y ninguna empieza mientras corren.
 *
 * Son candados de TRANSACCIÓN (`pg_advisory_xact_*`): se sueltan solos al terminar, y quien los toma escribe sus lotes dentro de la
 * MISMA transacción. Este archivo no escribe lotes ni columnas de importe: sólo toma el candado y lee la marca.
 *
 * El `tx` es el de la transacción de quien llama (nunca el cliente global), en READ COMMITTED: cada consulta ve lo que ya confirmó la
 * carga mientras esperaba. En un nivel más estricto la foto de la transacción pudo tomarse ANTES de esa espera y la marca saldría
 * vieja, así que la lectura se niega en voz alta en vez de dejar escribir lotes con la regla equivocada.
 */
import type { Prisma } from '@prisma/client'

/** El texto que se hashea: una llave fija, no una por fila ni por sucursal. */
export const LLAVE_DE_LA_CARGA = 'importe-de-lotes:carga'

type Tx = Pick<Prisma.TransactionClient, '$queryRaw'>

/**
 * Las opciones de la transacción de una semilla. Esperar el candado cuenta contra el reloj de la transacción (5 s por omisión), y una
 * carga en curso puede tardar más: la semilla espera hasta 2 min a que termine, en vez de fallar por reloj a media espera.
 */
export const TRANSACCION_DE_SEMILLA = { timeout: 120_000, maxWait: 10_000 } as const

/**
 * Modo COMPARTIDO: toma el candado y devuelve `ValuationSwitch.loadedAt` de la fila `lotes` (`null` si la fila no existe o no tiene
 * marca: la carga no se ha hecho, se escribe como hoy). El resultado es la decisión del interruptor: con fecha, prendido.
 */
export async function leerMarcaConCandadoCompartido(tx: Tx): Promise<Date | null> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${LLAVE_DE_LA_CARGA}::text, 0))::text AS candado`
  const filas = await tx.$queryRaw<{ nivel: string; loadedAt: Date | null }[]>`
    SELECT current_setting('transaction_isolation') AS nivel,
           (SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes') AS "loadedAt"`
  const fila = filas[0]
  if (!fila) return null
  if (fila.nivel !== 'read committed') {
    throw new Error(`Lotes con importe: la marca de la carga se lee en READ COMMITTED (esta transacción es ${fila.nivel})`)
  }
  return fila.loadedAt ?? null
}

/** Modo EXCLUSIVO: sólo toma el candado (la carga y el rescate llevan su propia lógica, T11). */
export async function tomarCandadoExclusivoDeLaCarga(tx: Tx): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LLAVE_DE_LA_CARGA}::text, 0))::text AS candado`
}
