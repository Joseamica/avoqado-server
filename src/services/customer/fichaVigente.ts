/**
 * La ficha donde se escribe, cuando algo llega con el id de una ficha que se juntó con otra o que se eliminó (hz:95925cb6:D13,
 * opción 1 del founder, 18-dic-2026; compartido con «Eliminar cliente», hz:575c6f3a:D1).
 *
 * - VIGENTE: la ficha de siempre.
 * - JUNTADA: se juntó con otra (`juntadaConId`); todo se escribe en la que quedó. Las filas las cambia la base sola
 *   (disparador `ficha_juntada_a_la_que_quedo`); los contadores y las tarjetas de sellos, quien toma el candado con esta función.
 * - ELIMINADA: dada de baja sin apuntador. Conserva su id (el dinero y el historial se guardan) y quien llama no da beneficios.
 *
 * Juntar frena las cadenas (una ficha con juntadas apuntándole no se puede juntar con otra), así que basta un salto.
 */
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'

export type EstadoDeFicha = 'VIGENTE' | 'JUNTADA' | 'ELIMINADA'

/**
 * Toma el candado (negocio, cliente) —el mismo de `grantStamp`, la devolución y la junta— y devuelve la ficha donde se escribe.
 * Si se juntó, toma también el candado de la que quedó: la junta los suelta al hacer commit, así que no se traba con ella. Todo lo de
 * después usa el id que devuelve. Una ficha que no existe en ese negocio se devuelve tal cual: quien llama ya decide qué hacer.
 */
export async function candadoDeFichaEnTx(
  tx: TxConReintento,
  venueId: string,
  customerId: string,
): Promise<{ id: string; estado: EstadoDeFicha }> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${customerId}))`
  const [f] = await tx.$queryRaw<Array<{ active: boolean; juntadaConId: string | null }>>`
    SELECT "active", "juntadaConId" FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId}`
  if (!f?.juntadaConId) return { id: customerId, estado: f && !f.active ? 'ELIMINADA' : 'VIGENTE' }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${f.juntadaConId}))`
  return { id: f.juntadaConId, estado: 'JUNTADA' }
}

/** Para lo que llega con un id viejo sin transacción (la liga del pase): la que quedó; null si no existe o está eliminada. */
export async function fichaVigente(venueId: string, customerId: string): Promise<string | null> {
  const c = await prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { active: true, juntadaConId: true } })
  if (!c) return null
  if (!c.juntadaConId) return c.active ? customerId : null
  const queda = await prisma.customer.findFirst({ where: { id: c.juntadaConId, venueId, active: true }, select: { id: true } })
  return queda?.id ?? null
}
