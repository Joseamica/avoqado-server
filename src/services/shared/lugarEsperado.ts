/**
 * Ola 4 (founder 28-nov, «B»): el SERVIDOR es el juez de «Anular» y «Unir». El POS decide con la foto de su plano; si otra caja movió,
 * cobró o cerró la cuenta entre la foto y la petición, actuaría sobre la cuenta equivocada. Por eso manda `esperado` (dónde la vio) y
 * aquí, bajo los candados que ya toma cada operación, se compara. Sin `esperado`, todo como antes (apps viejas).
 */
import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { esCuentaVivaSinPagar } from './cuentaEnLaMesa'
import { OrderTableTopologyChanged } from './tableOrderLock'

const id = z.string().min(1).max(64)
/** `null` = cuenta sin mesa (mostrador). Una cuenta en ficha lleva el id de la ficha. */
const mesa = id.nullable()

export const esperadoDeAnularSchema = z.object({ tableId: mesa }).strict()
export const esperadoDeUnirSchema = z
  .object({
    destino: z.object({ tableId: mesa }).strict(),
    // Ola 6: exactamente uno (la fusión es de a una); una lista no dispara consultas sin tope.
    origenes: z.array(z.object({ orderId: id, tableId: mesa }).strict()).length(1),
  })
  .strict()

export type EsperadoDeAnular = z.infer<typeof esperadoDeAnularSchema>
export type EsperadoDeUnir = z.infer<typeof esperadoDeUnirSchema>
export type LugarEsperado = { orderId: string; tableId: string | null }

const malFormado = () => new BadRequestError('`esperado` mal formado', 'INVALID_PAYLOAD')

/** «Anular»: `esperado?: { tableId }`. Ausente ⇒ undefined; mal formado ⇒ 400 INVALID_PAYLOAD. */
export function esperadoDeAnular(valor: unknown): EsperadoDeAnular | undefined {
  if (valor === undefined) return undefined
  const r = esperadoDeAnularSchema.safeParse(valor)
  if (!r.success) throw malFormado()
  return r.data
}

/** «Unir», sólo la forma: `esperado?: { destino: { tableId }, origenes: [{ orderId, tableId }] }`. Mal formado ⇒ 400 INVALID_PAYLOAD. */
export function formaDeEsperadoDeUnir(valor: unknown): EsperadoDeUnir | undefined {
  if (valor === undefined) return undefined
  const r = esperadoDeUnirSchema.safeParse(valor)
  if (!r.success) throw malFormado()
  return r.data
}

/**
 * La fusión es de a una (destino + un origen) y sólo esas dos órdenes están bajo su candado: `origenes` nombra sólo el origen de ESTA
 * petición (ya traducido, en la cola). Otro ⇒ 400 (nunca se ignora en silencio).
 */
export function exigirQueNombreAlOrigen(esperado: EsperadoDeUnir | undefined, sourceOrderId: string): EsperadoDeUnir | undefined {
  if (esperado?.origenes.some(o => o.orderId !== sourceOrderId)) throw malFormado()
  return esperado
}

/** Rutas HTTP: la forma y el origen de una vez. */
export const esperadoDeUnir = (valor: unknown, sourceOrderId: string) =>
  exigirQueNombreAlOrigen(formaDeEsperadoDeUnir(valor), sourceOrderId)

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

/**
 * Ola 5 (r9 #4): el candado falló ANTES del juez: la cuenta ya no existe (404) o cambió de mesa mientras se tomaban los candados
 * (`ORDER_TABLE_TOPOLOGY_CHANGED`, 503/RETRY). Con `esperado`, si la cuenta ya no está viva donde se vio ⇒ `ORDER_MOVED` definitivo.
 * Si sí está (otro cambio de la mesa) o el error es otro, no lanza: quien llama sigue con el error de siempre.
 */
export async function juzgarFalloDelCandado(
  tx: Prisma.TransactionClient,
  venueId: string,
  esperados: LugarEsperado[],
  error: unknown,
): Promise<void> {
  const delCandado = error instanceof OrderTableTopologyChanged || (error instanceof NotFoundError && error.message === 'Order not found')
  if (delCandado) await exigirLugarEsperado(tx, venueId, esperados)
}
