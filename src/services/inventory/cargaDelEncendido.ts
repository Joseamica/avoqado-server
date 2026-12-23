/**
 * El encendido de «lotes con importe» (hz:77bc0e80:D41, F1 y F1b). El modo (apagado o prendido) lo dice la BASE, en
 * `ValuationSwitch`.
 *
 *  - Quien toca lotes lee el modo en su transacción antes de calcular (`modoDeLotesEnTx`), con la fila tomada `FOR SHARE`. La carga cierra
 *    las dos tablas un instante: quien llega entonces la espera y calcula ya con la cuenta nueva.
 *  - 🔴 La carga nunca espera a nadie: si alguien va a medias con un lote o con el modo, se quita al instante, sin cambiar nada, y lo
 *    intenta un cuarto de segundo después. Como no espera con una tabla tomada, no puede ser parte de un bloqueo mutuo.
 *  - Al arrancar, el servidor sólo LEE (`fijarModoAlArrancar`): para `/health`, y para no arrancar si la base trae cargado algo que
 *    esta versión no conoce.
 *  - La carga corre con el servidor vivo, sin reiniciar: la tarea de cada minuto (`src/jobs/encendido-de-lotes.job.ts`) llama a
 *    `cargarSiYaEsHora`, y sólo carga en los 10 minutos antes de la hora que alguien escribió la víspera en la fila `lotes:hora`. Va en
 *    su propia fila para que escribirla, en horario de venta, no toque la que leen las ventas.
 *  - Si algún escritor olvidara leer el modo, la base rechaza (40001) mover la cantidad de un lote sin su importe (migración
 *    `20261215200000_lotes_la_base_exige_el_importe`): falla en voz alta en vez de descuadrar.
 *
 * Es de un solo sentido: con `loadedAt` ya no hay apagado. Sin efectos al importarse.
 */
import { Prisma, type PrismaClient } from '@prisma/client'

import logger from '@/config/logger'
import { isRetryableDbError } from '@/utils/serializableRetry'
import { fijarInterruptorDeLotes } from './importeDelLote'

type Tx = Prisma.TransactionClient
type Base = Pick<PrismaClient, '$transaction' | '$queryRaw'>

/** Un interruptor que este binario conoce: su fila, su carga y dónde guarda su modo en memoria. */
export interface InterruptorConocido {
  id: string
  /** Lo que escribe la carga, dentro de la transacción. Corre una sola vez en la vida de la fila; si lanza, no se carga nada. */
  cargar: (tx: Tx) => Promise<void>
  /** Fija el modo en la memoria del proceso: con fecha, prendido. */
  fijar: (loadedAt: Date | null) => void
}

/**
 * Los datos con los que la regla de centavos no se probó: cantidades de seis cifras, miligramos, costos de menos de una diezmilésima y
 * compras con precio negativo. Se miden la víspera y otra vez AQUÍ, dentro de la carga: con uno solo no se carga, porque después no hay
 * vuelta atrás. Sólo cuentan los lotes que pueden volver a venderse (en venta y retenidos): un lote caducado ya no mueve su cantidad.
 */
async function revisarLimites(tx: Tx): Promise<void> {
  const [l] = await tx.$queryRaw<Array<{ grandes: number; enMg: number; costoBajo: number; renglonesNegativos: number }>>`
    SELECT count(*) FILTER (WHERE "remainingQuantity" >= 100000)::int AS grandes,
           count(*) FILTER (WHERE unit = 'MILLIGRAM')::int AS "enMg",
           count(*) FILTER (WHERE "costPerUnit" > 0 AND "costPerUnit" < 0.0001)::int AS "costoBajo",
           (SELECT count(*)::int FROM "PurchaseOrderItem" WHERE total < 0 OR "unitPrice" < 0) AS "renglonesNegativos"
      FROM "StockBatch"
     WHERE status IN ('ACTIVE', 'QUARANTINED') AND "remainingQuantity" > 0`
  if (l.grandes || l.enMg || l.costoBajo || l.renglonesNegativos) {
    throw new Error(`Lotes con importe: hay datos fuera de los límites probados, no se carga: ${JSON.stringify(l)}`)
  }
}

/**
 * La carga de la fila `lotes`: el importe de TODOS los lotes con la regla de `importeInicial` (`importeDelLote.ts`), en una sola
 * sentencia sobre toda la tabla, sin mirar fechas ni qué los tocó. Puede recalcular todo porque sólo corre sin `loadedAt`: nada ha
 * escrito nunca con las reglas prendidas. No toca los regresos (`cogsCredit*`) ni ninguna otra columna.
 *
 * Por cada lote, lo mismo que `importeInicial(lote, movimientosLigados)`:
 *  - cantidad 0 → 0 (aunque su entrada traiga dinero);
 *  - un solo movimiento ligado (`batchId`), con `costImpact`, y su cantidad igual a la que le queda al lote → `ROUND(costImpact, 2)`;
 *  - si no → `ROUND(remainingQuantity × costPerUnit, 2)`.
 * `ROUND` de Postgres sobre `numeric` redondea la mitad lejos de cero, igual que `centavos` (`ROUND_HALF_UP` de decimal.js), también en
 * negativos; el producto es exacto en `numeric`.
 */
async function cargarImporteDeLotes(tx: Tx): Promise<void> {
  await revisarLimites(tx)
  await tx.$executeRaw`
    UPDATE "StockBatch" sb
       SET "remainingValue" = CASE
             WHEN sb."remainingQuantity" = 0 THEN 0
             WHEN m.n = 1 AND m."costImpact" IS NOT NULL AND m.quantity = sb."remainingQuantity" THEN ROUND(m."costImpact", 2)
             ELSE ROUND(sb."remainingQuantity" * sb."costPerUnit", 2)
           END
      FROM "StockBatch" b
      LEFT JOIN (
        SELECT "batchId", count(*) AS n, min(quantity) AS quantity, min("costImpact") AS "costImpact"
          FROM "RawMaterialMovement"
         WHERE "batchId" IS NOT NULL
         GROUP BY "batchId"
      ) m ON m."batchId" = b.id
     WHERE b.id = sb.id`
}

/** Los interruptores que conoce ESTE binario (R31): hasta F3, sólo `lotes`. La fila `deuda` es de F4. */
export const INTERRUPTORES_DEL_BINARIO: readonly InterruptorConocido[] = [
  { id: 'lotes', cargar: cargarImporteDeLotes, fijar: fijarInterruptorDeLotes },
]

/** Lo que `/health` publica como `interruptoresQueConoce`. */
export const INTERRUPTORES_QUE_CONOCE: readonly string[] = INTERRUPTORES_DEL_BINARIO.map(i => i.id)

/**
 * Lee el modo de la base y lo fija en memoria. LANZA si la base trae cargado un interruptor que este binario no conoce: no arranca, y
 * Render deja corriendo la versión que ya corría. Una fila que no conoce y no está cargada se ignora.
 */
export async function fijarModoAlArrancar(prisma: Base, interruptores = INTERRUPTORES_DEL_BINARIO): Promise<void> {
  const filas = await prisma.$queryRaw<Array<{ id: string; loadedAt: Date | null }>>`SELECT id, "loadedAt" FROM "ValuationSwitch"`
  const desconocidas = filas.filter(f => f.loadedAt && !interruptores.some(i => i.id === f.id)).map(f => `«${f.id}»`)
  if (desconocidas.length > 0) {
    const mensaje =
      `Lotes con importe: este binario no conoce ${desconocidas.join(', ')}, ya cargada en la base ` +
      `(conoce: ${interruptores.map(i => i.id).join(', ')}). No arranca: hay que publicar una versión que la conozca.`
    logger.error(`🚨 ${mensaje}`)
    throw new Error(mensaje)
  }
  for (const i of interruptores) {
    const loadedAt = filas.find(f => f.id === i.id)?.loadedAt ?? null
    i.fijar(loadedAt)
    logger.info(`Lotes con importe: interruptor «${i.id}» ${loadedAt ? 'prendido' : 'apagado'}`, { interruptor: i.id, loadedAt })
  }
}

/**
 * READ COMMITTED explícito. Los topes (éste y los de `cargar`) son por quien llega mientras carga y la espera: un reembolso que repone
 * tiene 5 s para TODA su transacción. Lo peor: la última sentencia sale justo antes de vencer la transacción (1 s), sus dos viajes
 * (prepararla y ejecutarla) llegan casi a los 0.3 s de inactividad, tarda su máximo (1 s) y ahí se pierde la conexión, que Postgres corta
 * a los 0.3 s: 2.9 s. Normalmente tarda ~50 ms.
 */
const TRANSACCION_DE_LA_CARGA = {
  timeout: 1_000,
  maxWait: 10_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const

/** Intentos de la tarea en su minuto cuando alguien va a medias, y la pausa entre uno y otro: ~50 s, sin encimarse con el siguiente. */
const INTENTOS = 200
const PAUSA_MS = 250

/** Si ya es hora, con el reloj de la BASE: los 10 minutos antes de que venza el boleto. `h` es la fila `<id>:hora`. */
const ES_HORA = Prisma.sql`(clock_timestamp() >= h."boletoHasta" - interval '10 minutes' AND clock_timestamp() < h."boletoHasta")`

/** La fila de un interruptor y si ya es su hora. */
async function leerFila(db: Pick<Tx, '$queryRaw'>, id: string) {
  const [fila] = await db.$queryRaw<Array<{ loadedAt: Date | null; esHora: boolean | null }>>`
    SELECT i."loadedAt", ${ES_HORA} AS "esHora"
      FROM "ValuationSwitch" i LEFT JOIN "ValuationSwitch" h ON h.id = i.id || ':hora'
     WHERE i.id = ${id}`
  return fila
}

/** Carga UN interruptor, todo o nada. Devuelve su `loadedAt` (el de otra instancia si ganó) o `null` si ya no era hora. */
async function cargar(prisma: Base, i: InterruptorConocido, antesDeConfirmar?: (tx: Tx) => Promise<void>): Promise<Date | null> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '1s'`
    // Si este proceso desaparece con las tablas tomadas, las suelta Postgres y no el aviso de red, que puede tardar horas.
    await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '300ms'`
    // Con las dos tablas tomadas tampoco espera nada más: si un mantenimiento tiene cerrada otra tabla o un índice que lee, se quita.
    await tx.$executeRaw`SET LOCAL lock_timeout = '10ms'`
    // 🔴 NOWAIT: las dos tablas o ninguna, sin esperar. Una carga que esperaba la segunda con la primera tomada cerraba un círculo y
    // Postgres podía matar a la caja (Codex r4 #1). Ya con las dos, no hay a quién esperar: EXCLUSIVE deja leer, y frena a quien lee el
    // modo o toma un lote lo que dura la carga.
    await tx.$executeRaw`LOCK TABLE "ValuationSwitch", "StockBatch" IN EXCLUSIVE MODE NOWAIT`
    const fila = await leerFila(tx, i.id)
    if (fila?.loadedAt) return fila.loadedAt
    if (!fila?.esHora) return null
    await i.cargar(tx)
    if (antesDeConfirmar) await antesDeConfirmar(tx)
    // La hora es la de ESTE proceso, la misma con que Prisma pone el `createdAt` de los movimientos: un regreso decide si su venta es de
    // antes comparando las dos. Con el reloj de la base, unos milisegundos de diferencia podían cruzarlas.
    const loadedAt = new Date()
    // Sin `utcTs`: `loadedAt` es `timestamptz` (guarda el instante), no una de las columnas sin zona de los movimientos.
    const marcadas = await tx.$executeRaw`
      UPDATE "ValuationSwitch" i SET "loadedAt" = CAST(${loadedAt} AS timestamptz)
        FROM "ValuationSwitch" h
       WHERE i.id = ${i.id} AND h.id = i.id || ':hora' AND ${ES_HORA}`
    if (!marcadas) throw new Error(`Lotes con importe: «${i.id}» dejó de ser hora mientras cargaba: se deshizo`)
    return loadedAt
  }, TRANSACCION_DE_LA_CARGA)
}

/** La carga, sin estorbar: si alguien va a medias se quita, no cambió nada, y lo intenta otra vez enseguida. */
async function cargarSinEstorbar(...a: Parameters<typeof cargar>): Promise<Date | null> {
  for (let intento = 1; ; intento++) {
    try {
      return await cargar(...a)
    } catch (error) {
      if (intento >= INTENTOS || !isRetryableDbError(error)) throw error
      await new Promise(listo => setTimeout(listo, PAUSA_MS))
    }
  }
}

/**
 * Un minuto de la tarea: por cada interruptor, si la base ya lo tiene cargado lo fija en memoria (lo cargó otra instancia, o esta y se
 * perdió la respuesta); si ya es hora, lo carga; si no, nada. La memoria se fija SÓLO después de confirmar. Devuelve si ya están todos
 * prendidos: no hay nada más que esperar. LANZA si una carga falla: Postgres la deshizo entera y el minuto siguiente la repite.
 *
 * `interruptores` y `antesDeConfirmar` (corre dentro de la transacción, ya cargado y sin confirmar) son SÓLO para pruebas.
 */
export async function cargarSiYaEsHora(
  prisma: Base,
  o: { interruptores?: readonly InterruptorConocido[]; antesDeConfirmar?: (tx: Tx) => Promise<void> } = {},
): Promise<boolean> {
  let todos = true
  for (const i of o.interruptores ?? INTERRUPTORES_DEL_BINARIO) {
    const fila = await leerFila(prisma, i.id)
    const loadedAt = fila?.loadedAt ?? (fila?.esHora ? await cargarSinEstorbar(prisma, i, o.antesDeConfirmar) : null)
    if (!loadedAt) {
      todos = false
      continue
    }
    i.fijar(loadedAt)
    logger.info(`Lotes con importe: interruptor «${i.id}» prendido`, { interruptor: i.id, loadedAt })
  }
  return todos
}
