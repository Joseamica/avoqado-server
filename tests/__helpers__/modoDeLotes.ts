/**
 * Pone el modo de «lotes con importe» en la BASE y deja la memoria del proceso en APAGADO: el peor caso real, un proceso que no se
 * enteró de la carga (otra instancia, el MCP de desarrollo, una operación que empezó un instante antes). Así toda prueba con los lotes
 * prendidos exige dos cosas más: que el escritor lea el modo en su propia transacción (`modoDeLotesEnTx`) y que nombre el importe (los
 * disparadores rechazan si no). Es una fila global: quien prende, apaga al terminar (`afterEach(() => ponerModoDeLotes(null))`).
 */
import type { Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

export async function ponerModoDeLotes(loadedAt: Date | null): Promise<void> {
  await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = null WHERE id = 'lotes:hora'`
  await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = ${loadedAt} WHERE id = 'lotes'`
  fijarInterruptorDeLotes(null)
}

/** La víspera: hasta cuándo se puede cargar (carga en los 10 minutos de antes). `null` es arrepentirse. Igual que en producción. */
export const ponerBoletoDeLotes = (intervalo: string | null, db: Pick<Prisma.TransactionClient, '$executeRaw'> = prisma) =>
  db.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + ${intervalo}::interval WHERE id = 'lotes:hora'`

/** La marca de la carga y la hora de la víspera, cada una en su fila. */
export async function filaDeLotes(): Promise<{ loadedAt: Date | null; boletoHasta: Date | null }> {
  const [fila] = await prisma.$queryRaw<Array<{ loadedAt: Date | null; boletoHasta: Date | null }>>`
    SELECT i."loadedAt", h."boletoHasta" FROM "ValuationSwitch" i JOIN "ValuationSwitch" h ON h.id = 'lotes:hora' WHERE i.id = 'lotes'`
  return fila
}

/** Siembra lo que una base ya cargada no deja escribir (un lote sin importe, de antes de la carga) y la deja como estaba. */
export async function sembrarDeAntesDeLaCarga<T>(sembrar: () => Promise<T>): Promise<T> {
  const [{ loadedAt }] = await prisma.$queryRaw<Array<{ loadedAt: Date | null }>>`
    SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes'`
  await ponerModoDeLotes(null)
  try {
    return await sembrar()
  } finally {
    await ponerModoDeLotes(loadedAt)
  }
}

// ── para cruzar la carga con quien mueve lotes ───────────────────────────────

/** Una promesa que se resuelve desde afuera (para sostener una transacción abierta). */
export function compuerta() {
  let abrir!: () => void
  const promesa = new Promise<void>(r => (abrir = r))
  return { promesa, abrir }
}

/** Espera a que `condicion` se cumpla (consultando la base), con tope. Devuelve si se cumplió. */
export async function hasta(condicion: () => Promise<boolean>, ms = 20_000): Promise<boolean> {
  const limite = Date.now() + ms
  while (Date.now() < limite) {
    if (await condicion()) return true
    await new Promise(r => setTimeout(r, 50))
  }
  return false
}

/** Si alguna sesión de ESTA base está esperando un candado: el cruce se OBSERVA, no se supone por tiempo. */
export async function alguienEspera(): Promise<boolean> {
  const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
  return n > 0
}

/** Cierra las dos tablas como la carga. */
export const cerrarComoLaCarga = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`LOCK TABLE "ValuationSwitch", "StockBatch" IN EXCLUSIVE MODE`
