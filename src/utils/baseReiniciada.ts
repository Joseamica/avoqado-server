/**
 * La base se reinicia y el SERVIDOR saca las conexiones muertas al primer error (hz:17c2d399:D1).
 *
 * Prisma 6 sólo revisa una conexión al prestarla si lleva 15 s sin revisarla, y una consulta suelta que falla la REGRESA al juego: tras un
 * corte corto (<15 s) de la base, con ella ya arriba, lo que tomaba una muerta contestaba P1017 hasta ~14 s (medido el 16-dic-2026). En
 * cambio, una transacción que no puede ni empezar en ella SÍ la saca. Así que al primer P1017 se abren transacciones vacías, de una en una,
 * hasta topar con una conexión sana (~20 ms para 18).
 *
 * 🔴 No repite NADA: lo que falló contesta su error como siempre. Repetir, aunque sea una lectura, dejaba escribir a una petición del MCP ya
 * cancelada (Codex r1 y r2).
 * 🔴 De una en una a propósito: todas a la vez ocupaban el juego, y con la base congelada fallaban más cobros que sin esto (medido).
 * 🔴 Ni `$disconnect()` (corta transacciones sanas) ni un cliente nuevo (un lote preparado a medias se parte en dos).
 */
import type { PrismaClient } from '@prisma/client'
import logger from '../config/logger'

/** Con el juego lleno, la limpieza suelta su turno pronto: lo que espera es trabajo de verdad. */
const TURNO_MS = 250

let cliente: Pick<PrismaClient, '$transaction'> | undefined
let conexiones = 0
let limpiando = false
let limpiezas = 0

/** Con qué cliente se limpia (el base, sin extensiones) y cuántas conexiones caben en su juego. Lo llama `prismaClient.ts` al crearlo. */
export function limpiarCon(base: Pick<PrismaClient, '$transaction'>, url: string | undefined): void {
  cliente = base
  conexiones = Number(url?.match(/[?&]connection_limit=(\d+)/)?.[1] ?? 18)
}

/** Cuántas veces se ha limpiado en este proceso. */
export const vecesLimpiado = (): number => limpiezas

const esConexionMuerta = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'P1017'

/** Una sola limpieza a la vez y nunca lanza. Se detiene en la primera sana, o en cualquier otro error (la base sigue abajo, juego lleno). */
async function sacarLasMuertas(): Promise<void> {
  if (limpiando || !cliente) return
  limpiando = true
  limpiezas++
  let muertas = 0
  while (muertas < conexiones) {
    const error = await cliente
      .$transaction(async () => undefined, { maxWait: TURNO_MS })
      .then(
        () => undefined,
        e => e,
      )
    if (!esConexionMuerta(error)) break
    muertas++
  }
  limpiando = false
  logger.warn('[base-reiniciada] la base cerró conexiones: se sacaron las muertas', { muertas, limpiezas })
}

interface Operacion {
  args: unknown
  query: (args: unknown) => Promise<unknown>
}

/** Sólo mira el error de cada operación: no la cambia, no la repite y no la hace esperar. */
export const extensionBaseReiniciada = {
  name: 'base-reiniciada',
  query: {
    async $allOperations({ args, query }: Operacion) {
      try {
        return await query(args)
      } catch (error) {
        if (esConexionMuerta(error)) void sacarLasMuertas()
        throw error
      }
    },
  },
} as const
