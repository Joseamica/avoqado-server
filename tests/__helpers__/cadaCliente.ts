import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'

type Cliente = Prisma.TransactionClient

/**
 * Prepara (espías, cruces) el cliente de siempre y el `tx` de cada transacción que se abra desde ahora: un espía puesto sólo en `prisma`
 * no ve lo que se lee dentro de una. Lo deshace `jest.restoreAllMocks()`, o `mockRestore()` de lo que regresa más el del propio espía.
 */
export function enCadaCliente(preparar: (db: Cliente) => void): jest.SpyInstance {
  // Llamado dos veces se suman: `spyOn` regresa el mismo espía, y ligarlo a sí mismo lo haría llamarse sin fin.
  const abrir: unknown = prisma.$transaction
  const anterior = jest.isMockFunction(abrir) ? abrir.getMockImplementation() : undefined
  const deVerdad = (anterior ?? prisma.$transaction.bind(prisma)) as (...a: unknown[]) => Promise<unknown>
  preparar(prisma)
  return jest.spyOn(prisma, '$transaction').mockImplementation(((trabajo: unknown, o?: unknown) =>
    typeof trabajo === 'function'
      ? deVerdad((tx: Cliente) => {
          preparar(tx)
          return trabajo(tx)
        }, o)
      : deVerdad(trabajo, o)) as never)
}
