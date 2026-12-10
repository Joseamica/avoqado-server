/**
 * La carga del encendido de «lotes con importe» (hz:77bc0e80:D41, F1, T11). Corre al EMPEZAR cada arranque del servidor, esperada,
 * antes de todo lo demás: el modo (apagado o prendido) lo dice la base, no la variable (spec §4, «El interruptor»).
 *
 * En UNA transacción, con el candado EXCLUSIVO de la carga (`candadoDeLaCarga.ts`, el mismo que toma el rescate) y el reloj de la base
 * (`clock_timestamp()`, ya con el candado: `now()` sería la hora en que empezó a esperarlo):
 *  1. lee TODAS las filas de `ValuationSwitch`. Una que este binario no conoce y ya tiene `loadedAt` lo detiene: no arranca, y Render
 *     deja corriendo la versión que ya corría;
 *  2. por cada interruptor que conoce: con `loadedAt`, arranca prendido sin recalcular (ya no hay apagado); sin `loadedAt`, carga sólo
 *     si su variable la pide y su boleto (`boletoHasta`) sigue vigente; si no, arranca apagado, como hoy, sin escribir nada;
 *  3. la carga confirma con un `UPDATE` que exige el boleto vigente EN ESE INSTANTE: si venció mientras cargaba, se deshace todo y
 *     arranca apagado.
 * La memoria (`fijarInterruptorDeLotes`) se fija sólo DESPUÉS de confirmar: `/health` no dice «prendido» antes.
 *
 * Si algo falla (la base, el reloj de 60 s, una fila desconocida), la función LANZA y Postgres deshace la transacción entera: el
 * arranque falla como cualquier error fatal de `startApplication`, y el siguiente arranque, con el boleto vigente, la repite.
 *
 * Sin efectos al importarse: nada corre hasta que el arranque llama a `encenderAlArrancar`.
 */
import { Prisma, type PrismaClient } from '@prisma/client'

import logger from '@/config/logger'
import { tomarCandadoExclusivoDeLaCarga } from './candadoDeLaCarga'
import { fijarInterruptorDeLotes } from './importeDelLote'

type Tx = Prisma.TransactionClient

/** Un interruptor que este binario conoce: su fila, la variable que pide su carga, su carga y dónde guarda su modo en memoria. */
export interface InterruptorConocido {
  id: string
  /** El nombre de la variable de entorno que pide la carga, y el valor exacto que la pide. */
  variable: string
  pide: string
  /** Lo que escribe la carga, dentro de la transacción con el candado. Corre una sola vez en la vida de la fila. */
  cargar: (tx: Tx) => Promise<void>
  /** Fija el modo en la memoria del proceso: con fecha, prendido. */
  fijar: (loadedAt: Date | null) => void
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

/** Los interruptores que conoce ESTE binario (R31): en F1, sólo `lotes`. La fila `deuda` y su variable son de F4. */
export const INTERRUPTORES_DEL_BINARIO: readonly InterruptorConocido[] = [
  { id: 'lotes', variable: 'IMPORTE_DE_LOTES', pide: 'prendido', cargar: cargarImporteDeLotes, fijar: fijarInterruptorDeLotes },
]

/** Lo que `/health` publica como `interruptoresQueConoce`. */
export const INTERRUPTORES_QUE_CONOCE: readonly string[] = INTERRUPTORES_DEL_BINARIO.map(i => i.id)

export type Accion = 'prendido' | 'cargar' | 'apagado'
export type MotivoDeLaDecision = 'ya-cargado' | 'boleto-vigente' | 'sin-variable' | 'sin-boleto' | 'boleto-vencido'

export type Decision =
  | { arranca: false; desconocidas: string[] }
  | { arranca: true; interruptores: Array<{ id: string; accion: Accion; motivo: MotivoDeLaDecision }> }

/**
 * La regla pura del modo. `ahora` es el `clock_timestamp()` de la base leído ya con el candado. Una fila que el binario conoce y no
 * existe cuenta como sin marca ni boleto. Una fila que no conoce y no tiene `loadedAt` no es de este binario ni está cargada: se ignora.
 */
export function decidirModo(e: {
  filas: ReadonlyArray<{ id: string; loadedAt: Date | null; boletoHasta: Date | null }>
  conocidos: ReadonlyArray<{ id: string; pideLaCarga: boolean }>
  ahora: Date
}): Decision {
  const conocidos = new Set(e.conocidos.map(c => c.id))
  const desconocidas = e.filas.filter(f => !conocidos.has(f.id) && f.loadedAt !== null).map(f => f.id)
  if (desconocidas.length > 0) return { arranca: false, desconocidas }
  return {
    arranca: true,
    interruptores: e.conocidos.map(({ id, pideLaCarga }) => {
      const f = e.filas.find(x => x.id === id)
      if (f?.loadedAt) return { id, accion: 'prendido', motivo: 'ya-cargado' }
      if (!pideLaCarga) return { id, accion: 'apagado', motivo: 'sin-variable' }
      if (!f?.boletoHasta) return { id, accion: 'apagado', motivo: 'sin-boleto' }
      if (f.boletoHasta.getTime() <= e.ahora.getTime()) return { id, accion: 'apagado', motivo: 'boleto-vencido' }
      return { id, accion: 'cargar', motivo: 'boleto-vigente' }
    }),
  }
}

export type Motivo = MotivoDeLaDecision | 'cargo' | 'boleto-vencio-a-media-carga' | 'base-anterior-a-f1'
export type ModoAlArrancar = { id: string; modo: 'prendido' | 'apagado'; motivo: Motivo; loadedAt: Date | null }

/** El boleto venció entre la decisión y la confirmación: se deshace la carga y se arranca apagado (no es un error de arranque). */
class BoletoVencioAMediaCarga extends Error {}

/** La base trae una fila cargada que este binario no conoce. Ya salió su 🚨 en el log: quien la atrapa no la vuelve a registrar. */
class NoConoceUnInterruptorCargado extends Error {}

/**
 * La base no tiene la tabla del interruptor: es anterior a F1 (Ruling R34). Así llega por Prisma 6 un `$queryRaw` dentro de la
 * transacción (medido contra Postgres, T11b r1): `P2010` con el código de Postgres `42P01` en `meta.code`, y el nombre de la tabla en
 * el mensaje (en el idioma que sea, el nombre va). Cualquier otro error NO es esto.
 */
function esBaseSinElInterruptor(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2010') return false
  const meta = error.meta as { code?: unknown; message?: unknown } | undefined
  return meta?.code === '42P01' && typeof meta.message === 'string' && meta.message.includes('ValuationSwitch')
}

/**
 * Esperar el candado cuenta contra el reloj de la transacción; la carga tiene 60 s explícitos (no los 5 s por omisión de Prisma). READ
 * COMMITTED explícito: en REPEATABLE READ la foto se tomaría en la primera sentencia (la que espera el candado) y `boletoHasta` y
 * `loadedAt` saldrían viejos.
 */
export const TRANSACCION_DE_LA_CARGA = {
  timeout: 60_000,
  maxWait: 10_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const

const POR_QUE: Record<Motivo, string> = {
  'ya-cargado': 'ya estaba cargado',
  cargo: 'cargó ahora',
  // Inalcanzable: una decisión «cargar» se registra como `cargo` (o `boleto-vencio-a-media-carga`); la llave existe sólo porque
  // `Motivo` incluye los motivos de `decidirModo`.
  'boleto-vigente': 'cargó ahora',
  'sin-variable': 'no cargó: sin la variable que la pide',
  'sin-boleto': 'no cargó: sin boleto',
  'boleto-vencido': 'no cargó: el boleto ya venció',
  'boleto-vencio-a-media-carga': 'no cargó: el boleto venció mientras cargaba (se deshizo)',
  'base-anterior-a-f1': 'la base no tiene el interruptor: es anterior a F1',
}

/**
 * Decide y, si toca, carga. Devuelve el modo de cada interruptor que conoce y ya lo fijó en memoria. LANZA si no debe arrancar.
 *
 * `variables`: de dónde leer la variable de cada interruptor (en el servidor, `process.env`). `interruptores`: el registro que conoce
 * el binario (las pruebas pasan otro). `antesDeConfirmar`: SÓLO PRUEBAS — corre dentro de la transacción después de cargar y antes de
 * confirmar, para aparcarla o hacerla fallar a media carga.
 */
export async function encenderAlArrancar(prisma: Pick<PrismaClient, '$transaction'>, o: OpcionesDelEncendido): Promise<ModoAlArrancar[]> {
  try {
    return await decidirCargarYFijar(prisma, o)
  } catch (error) {
    // El arranque reintenta sin decir por qué; aquí queda el porqué de CADA intento (salvo la fila desconocida, que ya dijo el suyo).
    if (!(error instanceof NoConoceUnInterruptorCargado)) {
      logger.error('Lotes con importe: la carga del encendido falló (no arranca; el siguiente intento la repite)', { error })
    }
    throw error
  }
}

type OpcionesDelEncendido = {
  variables: Readonly<Record<string, string | undefined>>
  interruptores?: readonly InterruptorConocido[]
  antesDeConfirmar?: (tx: Tx) => Promise<void>
}

/** El cuerpo común del arranque y de `fijarModoDesdeLaBase`: decide, carga si toca y fija la memoria. Lanza sin registrar (cada quien dice lo suyo). */
async function decidirCargarYFijar(prisma: Pick<PrismaClient, '$transaction'>, o: OpcionesDelEncendido): Promise<ModoAlArrancar[]> {
  const interruptores = o.interruptores ?? INTERRUPTORES_DEL_BINARIO
  const conocidos = interruptores.map(i => ({ id: i.id, pideLaCarga: o.variables[i.variable] === i.pide }))

  // Lo decidido, visible fuera de la transacción: si el boleto vence a media carga, lo que iba a cargar queda apagado y lo demás igual.
  let modos: ModoAlArrancar[] = []
  try {
    await prisma.$transaction(async tx => {
      await tomarCandadoExclusivoDeLaCarga(tx)
      const filas = await tx.$queryRaw<Array<{ id: string; loadedAt: Date | null; boletoHasta: Date | null }>>`
        SELECT id, "loadedAt", "boletoHasta" FROM "ValuationSwitch"`
      const [{ ahora }] = await tx.$queryRaw<Array<{ ahora: Date }>>`SELECT clock_timestamp() AS ahora`
      const decision = decidirModo({ filas, conocidos, ahora })
      if (!decision.arranca) {
        const mensaje =
          `Lotes con importe: este binario no conoce ${decision.desconocidas.map(id => `«${id}»`).join(', ')}, ya cargada en la base ` +
          `(conoce: ${interruptores.map(i => i.id).join(', ')}). No arranca: hay que publicar una versión que la conozca.`
        logger.error(`🚨 ${mensaje}`)
        throw new NoConoceUnInterruptorCargado(mensaje)
      }

      modos = decision.interruptores.map(
        ({ id, accion, motivo }): ModoAlArrancar => ({
          id,
          modo: accion === 'apagado' ? 'apagado' : 'prendido',
          motivo: accion === 'cargar' ? 'cargo' : motivo,
          loadedAt: filas.find(f => f.id === id)?.loadedAt ?? null,
        }),
      )
      const aCargar = modos.filter(m => m.motivo === 'cargo')
      for (const m of aCargar) await interruptores.find(i => i.id === m.id)!.cargar(tx)
      if (aCargar.length > 0 && o.antesDeConfirmar) await o.antesDeConfirmar(tx)
      for (const m of aCargar) {
        // Confirma con el reloj de la base EN ESTE INSTANTE: si el boleto venció mientras cargaba, no cambia ninguna fila y se
        // deshace todo.
        const confirmada = await tx.$queryRaw<Array<{ loadedAt: Date }>>`
          UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp(), "boletoHasta" = null
           WHERE id = ${m.id} AND "loadedAt" IS NULL AND "boletoHasta" > clock_timestamp()
          RETURNING "loadedAt"`
        if (confirmada.length !== 1) throw new BoletoVencioAMediaCarga(m.id)
        m.loadedAt = confirmada[0].loadedAt
      }
    }, TRANSACCION_DE_LA_CARGA)
  } catch (error) {
    if (!(error instanceof BoletoVencioAMediaCarga)) throw error
    // Postgres deshizo la carga entera: lo ya cargado antes sigue prendido (su marca no cambió); lo que iba a cargar, apagado como hoy.
    modos = modos.map(
      (m): ModoAlArrancar => (m.motivo === 'cargo' ? { ...m, modo: 'apagado', motivo: 'boleto-vencio-a-media-carga', loadedAt: null } : m),
    )
  }

  for (const m of modos) {
    interruptores.find(i => i.id === m.id)!.fijar(m.modo === 'prendido' ? m.loadedAt : null)
    logger.info(`Lotes con importe: interruptor «${m.id}» ${m.modo} (${POR_QUE[m.motivo]})`, {
      interruptor: m.id,
      modo: m.modo,
      cargo: m.motivo === 'cargo',
      motivo: m.motivo,
    })
  }
  return modos
}

/**
 * Para un proceso que NO es el servidor (un script, el sandbox, el MCP de desarrollo; Ruling R32): lee las filas con el candado y fija
 * la memoria, con la misma regla del arranque, ANTES de tocar inventario. NUNCA carga: no lee ninguna variable, así que ni con
 * `IMPORTE_DE_LOTES=prendido` en el entorno y un boleto vigente un script puede disparar la carga. Con una fila que el binario no
 * conoce y ya cargada, lanza: el script falla antes de tocar nada.
 *
 * Una base SIN la tabla del interruptor es anterior a F1 (Ruling R34): ahí nada está cargado, así que se trabaja como hoy (apagado) y
 * el script sigue. Se decide FUERA de la transacción, ya cerrada (un error de SQL la aborta). Cualquier otro error lanza. El arranque
 * del servidor (`encenderAlArrancar`) NO hace esto: sin la tabla no arranca.
 */
export async function fijarModoDesdeLaBase(prisma: Pick<PrismaClient, '$transaction'>): Promise<ModoAlArrancar[]> {
  try {
    return await decidirCargarYFijar(prisma, { variables: {} })
  } catch (error) {
    if (esBaseSinElInterruptor(error)) {
      for (const i of INTERRUPTORES_DEL_BINARIO) i.fijar(null)
      logger.info('Lotes con importe: la base no tiene el interruptor de lotes: es anterior a F1; se trabaja como hoy (apagado)')
      return INTERRUPTORES_DEL_BINARIO.map(
        (i): ModoAlArrancar => ({ id: i.id, modo: 'apagado', motivo: 'base-anterior-a-f1', loadedAt: null }),
      )
    }
    if (!(error instanceof NoConoceUnInterruptorCargado)) logger.error('Lotes con importe: no se pudo fijar el modo de lotes', { error })
    throw error
  }
}
