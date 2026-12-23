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
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'

export type EstadoDeFicha = 'VIGENTE' | 'JUNTADA' | 'ELIMINADA'

/** Lo que ve quien tenía abierta una ficha que se juntó con otra y quiere cambiarla a mano (409 `CUSTOMER_MERGED`). */
export const TEXTO_FICHA_JUNTADA = 'Esta ficha se juntó con otra. Ábrela de nuevo.'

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
  const f = (
    await tx.$queryRaw<Array<{ active: boolean; juntadaConId: string | null }>>`
    SELECT "active", "juntadaConId" FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId}`
  )?.[0]
  if (!f?.juntadaConId) return { id: customerId, estado: f && !f.active ? 'ELIMINADA' : 'VIGENTE' }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${f.juntadaConId}))`
  // La que quedó pudo eliminarse después: entonces cuenta como eliminada (su dinero se guarda, sin beneficios nuevos; D1).
  const queda = (
    await tx.$queryRaw<Array<{ active: boolean }>>`
    SELECT "active" FROM "Customer" WHERE "id" = ${f.juntadaConId} AND "venueId" = ${venueId}`
  )?.[0]
  return { id: f.juntadaConId, estado: queda?.active ? 'JUNTADA' : 'ELIMINADA' }
}

/**
 * La ficha donde se decide, para quien ya tomó el candado de la CUENTA (el orden es cliente → venta: tomar aquí el candado
 * consultivo de la clienta lo invertiría). Lee el apuntador con `FOR KEY SHARE`, como el disparador: espera a una junta en curso
 * (que toma la ficha `FOR UPDATE`) y ve su resultado. Dirección 1 del founder (parada 2): se resuelve antes de decidir, dentro de
 * la transacción que guarda. Una ficha que no existe en ese negocio se devuelve tal cual.
 */
export async function fichaVigenteEnTx(
  tx: TxConReintento,
  venueId: string,
  customerId: string,
): Promise<{ id: string; estado: EstadoDeFicha }> {
  const f = (
    await tx.$queryRaw<Array<{ active: boolean; juntadaConId: string | null }>>`
    SELECT "active", "juntadaConId" FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId} FOR KEY SHARE`
  )?.[0]
  if (!f?.juntadaConId) return { id: customerId, estado: f && !f.active ? 'ELIMINADA' : 'VIGENTE' }
  const queda = (
    await tx.$queryRaw<Array<{ active: boolean }>>`
    SELECT "active" FROM "Customer" WHERE "id" = ${f.juntadaConId} AND "venueId" = ${venueId} FOR KEY SHARE`
  )?.[0]
  return { id: f.juntadaConId, estado: queda?.active ? 'JUNTADA' : 'ELIMINADA' }
}

/**
 * El id con el que se DECIDE, para quien recibe un id de afuera (la tablet, su cola sin red, el panel) antes de abrir su transacción:
 * el de la ficha que quedó si se juntó; si no, el mismo. No toma candado: quien escribe puntos o sellos vuelve a resolver con
 * `candadoDeFichaEnTx`, y las filas las cambia la base.
 */
export async function idVigente(venueId: string, customerId: string): Promise<string>
export async function idVigente(venueId: string, customerId: string | null | undefined): Promise<string | null | undefined>
export async function idVigente(venueId: string, customerId: string | null | undefined) {
  if (!customerId) return customerId
  try {
    const c = await prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { juntadaConId: true } })
    return c?.juntadaConId ?? customerId
  } catch (error) {
    // Como el filtro de la entrada: si no se puede revisar, sigue con el mismo id (la base y el candado todavía lo resuelven al guardar).
    logger.warn('[ficha juntada] no se pudo revisar el id; sigue igual', { venueId, error: String(error) })
    return customerId
  }
}

/** Para lo que llega con un id viejo sin transacción (la liga del pase): la que quedó; null si no existe o está eliminada. */
export async function fichaVigente(venueId: string, customerId: string): Promise<string | null> {
  const c = await prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { active: true, juntadaConId: true } })
  if (!c) return null
  if (!c.juntadaConId) return c.active ? customerId : null
  const queda = await prisma.customer.findFirst({ where: { id: c.juntadaConId, venueId, active: true }, select: { id: true } })
  return queda?.id ?? null
}
