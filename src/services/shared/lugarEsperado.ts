/**
 * Ola 4 (founder 28-nov, «B»): el SERVIDOR es el juez de «Anular» y «Unir». El POS decide con la foto de su plano; si otra caja movió,
 * cobró o cerró la cuenta entre la foto y la petición, actuaría sobre la cuenta equivocada. Por eso manda `esperado` (dónde la vio) y
 * aquí, bajo los candados que ya toma cada operación, se compara. Sin `esperado`, todo como antes (apps viejas).
 */
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { esCuentaVivaSinPagar } from './cuentaEnLaMesa'

const id = z.string().min(1).max(64)
/** `null` = cuenta sin mesa (mostrador). Una cuenta en ficha lleva el id de la ficha. */
const mesa = id.nullable()

const anularSchema = z.object({ tableId: mesa }).strict()
const unirSchema = z
  .object({
    destino: z.object({ tableId: mesa }).strict(),
    origenes: z.array(z.object({ orderId: id, tableId: mesa }).strict()).min(1),
  })
  .strict()

export type EsperadoDeAnular = z.infer<typeof anularSchema>
export type EsperadoDeUnir = z.infer<typeof unirSchema>
export type LugarEsperado = { orderId: string; tableId: string | null }

const malFormado = () => new BadRequestError('`esperado` mal formado', 'INVALID_PAYLOAD')

/** «Anular»: `esperado?: { tableId }`. Ausente ⇒ undefined; mal formado ⇒ 400 INVALID_PAYLOAD. */
export function esperadoDeAnular(valor: unknown): EsperadoDeAnular | undefined {
  if (valor === undefined) return undefined
  const r = anularSchema.safeParse(valor)
  if (!r.success) throw malFormado()
  return r.data
}

/**
 * «Unir»: `esperado?: { destino: { tableId }, origenes: [{ orderId, tableId }] }`. La fusión es de a una (destino + un origen) y sólo
 * esas dos órdenes están bajo su candado: `origenes` nombra sólo el origen de ESTA petición. Otro ⇒ 400 (nunca se ignora en silencio).
 * `otrosIdsDelOrigen`: en la cola, el id local con que el aparato conoce al origen (cuenta abierta sin red); se traduce al del servidor.
 */
export function esperadoDeUnir(
  valor: unknown,
  sourceOrderId: string,
  otrosIdsDelOrigen: readonly string[] = [],
): EsperadoDeUnir | undefined {
  if (valor === undefined) return undefined
  const r = unirSchema.safeParse(valor)
  if (!r.success) throw malFormado()
  const origenes = r.data.origenes.map(o => (otrosIdsDelOrigen.includes(o.orderId) ? { ...o, orderId: sourceOrderId } : o))
  if (origenes.some(o => o.orderId !== sourceOrderId)) throw malFormado()
  return { ...r.data, origenes }
}

/**
 * Bajo el candado que la operación YA tomó sobre estas órdenes: cada una sigue viva (ni cerrada, ni anulada, ni cobrada) y en su
 * `tableId`. Si alguna no ⇒ 409 `ORDER_MOVED` con `orderIds` y no se hace nada (quien llama aún no escribió).
 */
export async function exigirLugarEsperado(tx: Prisma.TransactionClient, venueId: string, esperados: LugarEsperado[]): Promise<void> {
  const filas = await tx.order.findMany({
    where: { id: { in: esperados.map(e => e.orderId) }, venueId },
    select: { id: true, status: true, paymentStatus: true, tableId: true },
    take: esperados.length,
  })
  const porId = new Map(filas.map(f => [f.id, f]))
  const orderIds = esperados
    .filter(e => {
      const f = porId.get(e.orderId)
      return !f || !esCuentaVivaSinPagar(f) || f.tableId !== e.tableId
    })
    .map(e => e.orderId)
  if (orderIds.length) throw new ConflictError('Esa cuenta cambió de lugar; vuelve a elegirla.', 'ORDER_MOVED', { orderIds })
}
