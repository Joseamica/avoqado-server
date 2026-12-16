/**
 * Carreras con traslape forzado en las suites del paquete en el folio (hz:433063d4:D18): un `Promise.all` a secas casi nunca hace que dos
 * operaciones se esperen; aquí otra transacción tiene el candado y no lo suelta hasta que Postgres dice que todas están esperando.
 */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { REINTENTO_POR_INTERBLOQUEO } from '@/utils/serializableRetry'
import type { Folio } from './sembrarFolioConPaquete'

/** En este `describe`, un solo intento por bloqueo mutuo: si dos operaciones se traban, la prueba lo ve en vez de taparlo. */
export function sinReintentoPorInterbloqueo() {
  let intentos = 0
  beforeAll(() => {
    intentos = REINTENTO_POR_INTERBLOQUEO.intentos
    REINTENTO_POR_INTERBLOQUEO.intentos = 1
  })
  afterAll(() => {
    REINTENTO_POR_INTERBLOQUEO.intentos = intentos
  })
}

export const asentar = (p: Promise<unknown>) =>
  p.then(
    () => ({ ok: true, error: null }),
    (error: { code?: string; message?: string }) => ({ ok: false, error: { code: error.code, message: error.message } }),
  )

/** Cuántas sesiones esperan el candado que tiene `pid` (en cadena). */
const esperan = async (pid: number, n: number) => {
  for (let i = 0; i < 400; i++) {
    const [{ total }] = await prisma.$queryRaw<Array<{ total: number }>>`
      WITH RECURSIVE cola AS (
        SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN cola c ON c.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
      ) SELECT count(*)::int AS total FROM cola`
    if (total >= n) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`no llegaron a esperar ${n} sesiones`)
}

/** Otra transacción tiene `tomar`; con todas las `llamadas` esperando en ese orden, se suelta (antes puede escribir). */
export async function enFila(tomar: (tx: Prisma.TransactionClient) => Promise<unknown>, llamadas: Array<() => Promise<any>>) {
  const corriendo: Array<Promise<any>> = []
  await prisma.$transaction(
    async tx => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      await tomar(tx)
      for (const llamar of llamadas) {
        corriendo.push(llamar())
        await esperan(pid, corriendo.length)
      }
    },
    { timeout: 60_000 },
  )
  return Promise.all(corriendo)
}

export const laCuenta = (f: Folio) => (tx: Prisma.TransactionClient) =>
  tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${f.orderId} FOR UPDATE`
export const elSaldo = (saldoId: string | null) => (tx: Prisma.TransactionClient) =>
  tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id = ${saldoId} FOR UPDATE`
