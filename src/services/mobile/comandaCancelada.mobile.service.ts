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
  // UNA sola consulta, una sola foto: con dos lecturas, cancelar un producto y luego la cuenta entre ellas contestaba una mezcla que
  // nunca existió (el producto vivo y lo demás cancelado), y la cocina recibía justo lo cancelado (Codex r5 #4).
  const filas = await prisma.$queryRaw<{ llave: string }[]>(Prisma.sql`
    WITH marcadas AS (
      SELECT DISTINCT marca.llave
      FROM (${consultaDeLapidasDelNegocio(venueId, pedidas)}) anulacion
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(anulacion.llaves) = 'array' THEN anulacion.llaves ELSE '[]'::jsonb END
      ) marca(llave)
    ), donde AS (
      SELECT copia.llave, bool_or(o."status" NOT IN ('CANCELLED', 'DELETED')) AS viva
      FROM (
        SELECT oi."externalId" AS llave, oi."orderId"
        FROM "OrderItem" oi
        WHERE oi."externalId" = ANY(${pedidas}::text[])
        OFFSET 0
      ) copia
      JOIN "Order" o ON o."id" = copia."orderId"
      WHERE o."venueId" = ${venueId}
      GROUP BY copia.llave
    )
    SELECT pedida.llave
    FROM unnest(${pedidas}::text[]) pedida(llave)
    LEFT JOIN donde ON donde.llave = pedida.llave
    LEFT JOIN marcadas ON marcadas.llave = pedida.llave
    WHERE NOT COALESCE(donde.viva, marcadas.llave IS NULL)`)
  return filas.map(fila => fila.llave)
}
