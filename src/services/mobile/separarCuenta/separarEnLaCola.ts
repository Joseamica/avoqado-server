// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Prisma, SeparacionDeCuenta } from '@prisma/client'
import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'
import { esErrorTransitorio } from '@/services/shared/erroresTransitorios'
import type { RespuestaDeSeparar } from '../order.mobile.service'
import type { SyncIntentAck, SyncIntentInput } from '../sync.mobile.service'
import { desenlaceDeLaLlave, llaveDeSepararSchema } from './desenlaceDeLaLlave'

/**
 * «Separar cuenta» sin red (SPLIT_ORDER con la llave del aparato): lo que la cola necesita alrededor del escritor de siempre
 * (`splitOrderItemsInTransaction`) para entregar UN desenlace por llave (R6-6, R6-7). El orden y los permisos los pone
 * `sync.mobile.service`; aquí está cómo se reconoce lo que ya pasó, cómo se contesta y cómo se cierra un rechazo.
 */

/** El candado de la llave, el primero de los tres (llave → mesa → `Discount`). */
export async function tomarLlaveDeSeparar(tx: Prisma.TransactionClient, venueId: string, llave: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`separar:${venueId}:${llave}`}))::text`
}

/** La llave de un SPLIT_ORDER; null si no es una separación, no trae llave o la llave no sirve (la columna es VARCHAR(64)). */
export function llaveDeLaCola(intent: SyncIntentInput): string | null {
  if (intent.type !== 'SPLIT_ORDER') return null
  return llaveDeSepararSchema.safeParse(intent.payload?.newLocalOrderId).data ?? null
}

export const itemsSinResolver = () =>
  new BadRequestError(
    'No se pudieron identificar todos los productos a separar (pudieron eliminarse o moverse). ' +
      'Revisa la cuenta y vuelve a separarla manualmente.',
    'ITEMS_NOT_RESOLVED',
  )

export const llaveConOtrosProductos = (newOrderId: string) =>
  new ConflictError(
    'Esta separación ya se hizo con otros productos. Revisa la cuenta antes de volver a separarla.',
    'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS',
    { newOrderId },
  )

// ─── Los renglones que pide ─────────────────────────────────────────────────

/**
 * `itemRefs`: `"id"`, `{ id }` o `{ externalId }` (el que la tableta conoce antes de sincronizar). null = no trae ninguno, o uno no se puede
 * leer: separar sólo los demás dejaría la cuenta partida a medias.
 */
export function leerReferencias(refs: unknown): { directIds: string[]; externalIds: string[] } | null {
  if (!Array.isArray(refs) || refs.length === 0) return null
  const directIds: string[] = []
  const externalIds: string[] = []
  for (const raw of refs) {
    const r = (typeof raw === 'string' ? { id: raw } : raw) as { id?: unknown; externalId?: unknown } | null
    if (typeof r?.id === 'string' && r.id) directIds.push(r.id)
    else if (typeof r?.externalId === 'string' && r.externalId) externalIds.push(r.externalId)
    else return null
  }
  return { directIds, externalIds }
}

/** `externalId` es único por cuenta, no por negocio: con más filas que éstas por referencia no se adivina cuál es. */
const CUENTAS_POR_REFERENCIA = 10

/**
 * Los ids del servidor de lo que se pide, sin exigir la cuenta (otro aparato pudo mover un renglón): el `id` tal cual y el `externalId`
 * dentro del negocio. Si un `externalId` está en varias cuentas gana la fila que `prefiere`; si sigue la duda, queda sin resolver.
 */
export async function renglonesDelNegocio(
  db: Pick<Prisma.TransactionClient, 'orderItem'>,
  venueId: string,
  refs: unknown,
  prefiere: (fila: { id: string; orderId: string }) => boolean,
): Promise<{ ids: string[]; sinResolver: number } | null> {
  const leidas = leerReferencias(refs)
  if (!leidas) return null
  const { directIds, externalIds } = leidas
  if (externalIds.length === 0) return { ids: directIds, sinResolver: 0 }
  const tope = externalIds.length * CUENTAS_POR_REFERENCIA
  const filas = await db.orderItem.findMany({
    where: { externalId: { in: externalIds }, order: { venueId } },
    select: { id: true, externalId: true, orderId: true },
    take: tope,
  })
  const porReferencia = externalIds.map(externalId => {
    const suyas = filas.length < tope ? filas.filter(f => f.externalId === externalId) : []
    const candidatas = suyas.length > 1 ? suyas.filter(prefiere) : suyas
    return candidatas.length === 1 ? candidatas[0].id : null
  })
  const ids = porReferencia.filter((id): id is string => id !== null)
  return { ids: [...directIds, ...ids], sinResolver: externalIds.length - ids.length }
}

/**
 * S13 (hz:14c40593:D4): la cuenta donde están hoy TODOS los productos que pedía una separación rechazada, si es una sola. null = están
 * repartidos, falta alguno o la fila no guardó cuáles eran. `sinLosBorrados` (S7): los que cancelaron ya no cuentan; basta con los que quedan.
 */
export async function dondeEstanJuntos(
  db: Pick<Prisma.TransactionClient, 'orderItem'>,
  venueId: string,
  refs: unknown,
  originalId: string,
  sinLosBorrados = false,
): Promise<string | null> {
  const pedidos = await renglonesDelNegocio(db, venueId, refs, fila => fila.orderId === originalId)
  if (!pedidos || pedidos.sinResolver > 0) return null
  const ids = [...new Set(pedidos.ids)]
  const filas = await db.orderItem.findMany({ where: { id: { in: ids }, order: { venueId } }, select: { orderId: true }, take: ids.length })
  return (sinLosBorrados || filas.length === ids.length) && filas.length > 0 && filas.every(f => f.orderId === filas[0].orderId)
    ? filas[0].orderId
    : null
}

// ─── Lo que ya pasó con la llave ────────────────────────────────────────────

/** Lo que `splitOrderItems` devuelve, armado de la respuesta que se guardó: el de la primera vez y el de cada repetición son el mismo. */
export function resultadoDeSeparar(r: Pick<RespuestaDeSeparar, 'source' | 'newOrder' | 'sourceTotals' | 'newTotals'>) {
  return {
    source: { id: r.source.id, orderNumber: r.source.orderNumber, total: r.sourceTotals.total, version: r.sourceTotals.version },
    created: { id: r.newOrder.id, orderNumber: r.newOrder.orderNumber, total: r.newTotals.total, version: r.newTotals.version },
  }
}
export const respuestaGuardada = (fila: Pick<SeparacionDeCuenta, 'respuesta'>) => fila.respuesta as unknown as RespuestaDeSeparar

/** El ÚNICO armador del ack de SPLIT_ORDER (su forma la leen las apps instaladas); deja apuntada la cuenta nueva para lo que sigue del lote. */
export function ackDeSeparar(
  intentId: string,
  { source, created }: ReturnType<typeof resultadoDeSeparar>,
  llave: string | null | undefined,
  localRefMap: Map<string, string>,
): SyncIntentAck {
  if (llave) localRefMap.set(llave, created.id)
  return {
    id: intentId,
    status: 'ACKED',
    result: {
      orderId: source.id,
      sourceVersion: source.version,
      createdOrderId: created.id,
      createdOrderNumber: created.orderNumber,
      createdVersion: created.version,
      ...(llave ? { newLocalOrderId: llave } : {}),
    },
  }
}

/**
 * La separación que ya se hizo con esta llave, y si es la misma que se pide: tantos productos distintos como los que se movieron y todos los
 * que se encuentran son de ellos (uno que después se borró no la vuelve otra). Se lee sin candado: una separación aplicada nunca deja de estarlo.
 */
export async function separacionYaHecha(
  db: Pick<Prisma.TransactionClient, 'separacionDeCuenta' | 'posSyncIntent' | 'orderItem'>,
  venueId: string,
  llave: string,
  itemRefs: unknown,
): Promise<{ esLaMisma: boolean; resultado: ReturnType<typeof resultadoDeSeparar> } | null> {
  const desenlace = await desenlaceDeLaLlave(db, venueId, llave)
  if (!desenlace || !('aplicada' in desenlace)) return null
  const movidos = new Set(desenlace.aplicada.movidos)
  const pedidos = await renglonesDelNegocio(db, venueId, itemRefs, fila => movidos.has(fila.id))
  const distintos = new Set(pedidos?.ids)
  return {
    esLaMisma: !!pedidos && distintos.size + pedidos.sinResolver === movidos.size && [...distintos].every(id => movidos.has(id)),
    resultado: resultadoDeSeparar(respuestaGuardada(desenlace.aplicada)),
  }
}

/**
 * 8-l: la app de hoy separa directo SIN llave y, si se pierde la respuesta, la cola manda el mismo toque con una. Con la mesa tomada, si lo
 * que se pide ya no está en la cuenta, se busca la separación sin llave que movió exactamente eso: se le pone la llave y ésa es la respuesta
 * (antes decía «1 operación necesita revisión» de algo que sí pasó). Una deshecha no cuenta, ni una cuya cuenta nueva ya se juntó con otra o
 * se canceló: ahí ya no están esos productos. Sin una idéntica, `ITEMS_NOT_RESOLVED`. null = todo sigue en la cuenta: se separa.
 */
export async function adoptarSeparacionSinLlave(
  tx: Prisma.TransactionClient,
  { venueId, orderId, itemIds, llave }: { venueId: string; orderId: string; itemIds: string[]; llave: string },
): Promise<SeparacionDeCuenta | null> {
  const pedidos = [...new Set(itemIds)].sort()
  if ((await tx.orderItem.count({ where: { id: { in: pedidos }, orderId } })) === pedidos.length) return null
  const sinLlave = await tx.separacionDeCuenta.findFirst({
    where: { venueId, sourceOrderId: orderId, newLocalOrderId: null, deshechaAt: null, movidos: { equals: pedidos } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  if (!sinLlave) throw itemsSinResolver()
  const sigueViva = await tx.order.count({
    where: { id: sinLlave.newOrderId, venueId, mergedIntoOrderId: null, status: { notIn: ['CANCELLED', 'DELETED'] } },
  })
  if (!sigueViva) throw itemsSinResolver()
  const { count } = await tx.separacionDeCuenta.updateMany({
    where: { id: sinLlave.id, newLocalOrderId: null },
    data: { newLocalOrderId: llave },
  })
  if (count !== 1) throw itemsSinResolver()
  return sinLlave
}

// ─── El rechazo, con su separación ──────────────────────────────────────────

/** Los que deciden fuera de la transacción (`applyIntent`): lo transitorio y el cobro de la terminal en curso, que espera hasta 5 min. */
const esRechazoDefinitivo = (error: unknown): error is AppError =>
  error instanceof AppError && !esErrorTransitorio(error) && error.code !== 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE'

/**
 * Separa y, si el negocio lo rechaza, cierra la reserva en ESTA transacción (como `http_op_dominio` de `executeHttpOperation`): el SAVEPOINT
 * deshace lo que escribió separar y el rechazo commitea con la llave tomada, así que nadie decide en medio. La llave va ANTES del SAVEPOINT:
 * volver a él suelta los candados que se tomaron después.
 */
export async function conRechazoEnSuReserva<T>(
  tx: Prisma.TransactionClient,
  { venueId, llave, cerrarRechazo }: { venueId: string; llave: string; cerrarRechazo: CerrarRechazo },
  separar: () => Promise<T>,
): Promise<{ hecha: T } | { rechazo: AppError }> {
  await tomarLlaveDeSeparar(tx, venueId, llave)
  await tx.$executeRaw`SAVEPOINT separar_en_la_cola`
  try {
    return { hecha: await separar() }
  } catch (error) {
    if (!esRechazoDefinitivo(error)) throw error
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT separar_en_la_cola`
    await cerrarRechazo(tx, error)
    return { rechazo: error }
  }
}

/** Cierra en REJECTED la reserva de quien corre, sólo si sigue siendo su turno (si no, lanza y no queda nada escrito). */
export type CerrarRechazo = (tx: Prisma.TransactionClient, error: AppError) => Promise<void>
