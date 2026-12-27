import { AsyncLocalStorage } from 'node:async_hooks'
import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'

/**
 * Lo que el asistente (MCP) crea sin pedir confirmación aparta antes un recibo (`crearUnaVez`, hz:39ee10e9:D5). El recibo se marca «hecho»
 * en la MISMA transacción que crea: si se pierde la respuesta, la base dice si quedó y nadie lo adivina por el error (founder, 27-dic).
 */
const enCurso = new AsyncLocalStorage<{ id: string; herramienta: string }>()

export const conRecibo = <T>(recibo: { id: string; herramienta: string }, crear: () => Promise<T>): Promise<T> => enCurso.run(recibo, crear)

/**
 * Va dentro de la transacción que crea. Sin asistente (el panel, el POS) no hace nada, y tampoco si quien crea es otra herramienta: la
 * póliza de alta de un activo no marca el recibo del activo.
 */
export async function quedaHecho(tx: Pick<Prisma.TransactionClient, 'mcpConfirmationReceipt'>, herramienta: string): Promise<void> {
  const recibo = enCurso.getStore()
  if (recibo?.herramienta !== herramienta) return
  const { count } = await tx.mcpConfirmationReceipt.updateMany({ where: { id: recibo.id, outcome: null }, data: { outcome: 'ok' } })
  // Se tardó tanto que se volvió a pedir, o un intento anterior sí había quedado: crear ahora sería la segunda vez.
  if (count === 0) throw new ConflictError('Este pedido ya se había atendido o se volvió a pedir: no se guardó otra vez.')
}

/**
 * Lo que se crea con una sola escritura. Sin asistente (el panel) se guarda directo, como siempre: una transacción nueva le pondría el tope
 * de 5 s de Prisma y una base lenta tiraría lo que antes sí guardaba (Codex r5 #2).
 */
export async function crearYMarcar<T>(herramienta: string, crear: (db: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  if (enCurso.getStore()?.herramienta !== herramienta) return crear(prisma)
  return prisma.$transaction(async tx => {
    const nuevo = await crear(tx)
    await quedaHecho(tx, herramienta)
    return nuevo
  })
}
