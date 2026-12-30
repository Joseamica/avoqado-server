import prisma from '@/utils/prismaClient'
import { sqlDeNombresRepetidos } from '@/services/shared/customerSearch'

/** `nombreRepetido: true` en los clientes que se ven igual que otro del negocio (hz:e255fb63:D1); los demás salen como estaban. */
export async function conNombreRepetido<T extends { id: string }>(
  venueId: string,
  clientes: T[],
): Promise<(T & { nombreRepetido?: true })[]> {
  if (clientes.length === 0) return clientes
  const filas = await prisma.$queryRaw<{ id: string }[]>(
    sqlDeNombresRepetidos(
      venueId,
      clientes.map(c => c.id),
    ),
  )
  const repetidos = new Set(filas.map(f => f.id))
  return clientes.map(c => (repetidos.has(c.id) ? { ...c, nombreRepetido: true as const } : c))
}
