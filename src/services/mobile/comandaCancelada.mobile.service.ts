/**
 * hz:ffa5d034:D6 — una comanda de mesa que no salió en la impresora se guarda en la caja y se reintenta. Antes de imprimirla, la
 * caja pregunta aquí qué renglones de esa hoja se cancelaron mientras tanto (en esta caja o en otra) para no mandarlos a cocina.
 *
 * Por llave de ronda y no por cuenta: separar, juntar o mover cambian la cuenta del renglón y conservan su llave, así que «ya no
 * está en la cuenta» NO quiere decir que se canceló. Está cancelado sólo lo que consta: su marca de anulación (`VOID`) o que su
 * cuenta de hoy esté cancelada o borrada. Y lo que siga vivo en cualquier cuenta del negocio nunca se contesta como cancelado.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { consultaDeLapidasDelNegocio } from '../tpv/order.tpv.service'

/** `sync:<ronda>:<n>` y la de una pieza de combo, `sync:<ronda>:<n>:g:<grupo>`. Las de Mostrador (UUID) se repiten: no entran. */
const LLAVE_DE_COMANDA = /^sync:[^:\s]+:\d+(:g:[^:\s]+)?$/

export async function llavesCanceladas(venueId: string, llaves: string[]): Promise<string[]> {
  const pedidas = [...new Set(llaves.filter(llave => LLAVE_DE_COMANDA.test(llave)))]
  if (pedidas.length === 0) return []
  // El orden importa: primero las marcas, que no se borran; después dónde vive cada renglón, en UNA lectura. Al revés, un renglón
  // podría verse «en ninguna cuenta» con la foto vieja y darse por cancelado.
  const buscadas = new Set(pedidas)
  const canceladas = new Set<string>()
  for (const { llaves: anuladas } of await prisma.$queryRaw<{ llaves: unknown }[]>(consultaDeLapidasDelNegocio(venueId, pedidas))) {
    if (!Array.isArray(anuladas)) continue
    for (const llave of anuladas) if (typeof llave === 'string' && buscadas.has(llave)) canceladas.add(llave)
  }
  const donde = await prisma.$queryRaw<{ llave: string; viva: boolean }[]>(Prisma.sql`
    SELECT copia.llave, bool_or(o."status" NOT IN ('CANCELLED', 'DELETED')) AS viva
    FROM (
      SELECT oi."externalId" AS llave, oi."orderId"
      FROM "OrderItem" oi
      WHERE oi."externalId" = ANY(${pedidas}::text[])
      OFFSET 0
    ) copia
    JOIN "Order" o ON o."id" = copia."orderId"
    WHERE o."venueId" = ${venueId}
    GROUP BY copia.llave`)
  for (const { llave, viva } of donde) {
    if (viva) canceladas.delete(llave)
    else canceladas.add(llave)
  }
  return [...canceladas]
}
