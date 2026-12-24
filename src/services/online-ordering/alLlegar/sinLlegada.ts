import { OnlineOrderChargeStatus, OnlineOrderRejectReason, OnlineOrderStatus, PaymentStatus, type Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { SYNC_BATCH_SIZE } from '../constants'
import { rejectOnlineOrder } from '../transitions.service'
import type { ReadCandidates, Reloj } from '../types'

/**
 * hz:be9ff982:D1 — la clienta pagó con tarjeta y no llegó a tiempo. El trabajo de folios sólo lo MARCA (`noArrivalAt`): el pedido sigue en
 * `AWAITING_ARRIVAL`, con su dinero, sin tocar inventario ni cocina, hasta que el dueño lo resuelva. Nunca `EXPIRED`: `syncPaidClosedFolios`
 * lo reviviría y saldría a cocina. Si nadie lo resuelve, `moneyCases/pagadosSinLlegada.ts` abre su caso.
 */
type Alcance = { venueId?: string }
/** `!== undefined`: un venueId vacío filtra (y no encuentra nada); nunca se vuelve «todos los negocios». El de salida no es de aquí. */
const enEspera = (scope: Alcance) =>
  ({
    ...(scope.venueId !== undefined ? { venueId: scope.venueId } : {}),
    status: OnlineOrderStatus.AWAITING_ARRIVAL,
    salidaDeReservaId: null,
  }) satisfies Prisma.OnlineOrderWhereInput

/** Con el cobro todavía en duda no se marca: el conciliador lo resuelve y la siguiente pasada lo toma. */
const vencidoSinLlegada = (ahora: Date) =>
  ({
    noArrivalAt: null,
    pickupDeadlineAt: { lte: ahora },
    charge: { is: { status: OnlineOrderChargeStatus.CAPTURED } },
    order: { paymentStatus: PaymentStatus.PAID },
  }) satisfies Prisma.OnlineOrderWhereInput

const FILA = { id: true, orderId: true, venueId: true, order: { select: { orderNumber: true } } } satisfies Prisma.OnlineOrderSelect
const LOS_MAS_VIEJOS = [{ pickupDeadlineAt: 'asc' }, { id: 'asc' }] satisfies Prisma.OnlineOrderOrderByWithRelationInput[]

/** Corre `una` por fila; si una falla se registra y la pasada sigue. Devuelve cuántas ganaron. */
async function porFila<T extends { id: string; venueId: string }>(filas: T[], que: string, una: (fila: T) => Promise<boolean>) {
  let ganadas = 0
  for (const fila of filas) {
    try {
      if (await una(fila)) ganadas += 1
    } catch (error) {
      logger.error(`[OnlineOrdering] no se pudo ${que} (la pasada sigue)`, {
        onlineOrderId: fila.id,
        venueId: fila.venueId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return ganadas
}

/**
 * Marca una página de vencidos; lo que sobre lo toma la siguiente pasada. Cada fila en su transacción y bajo el candado de la orden: un
 * «Ya llegó» que entró antes del plazo y confirma después gana, y la marca no cae sobre un pedido que ya llegó. No avisa a nadie: para
 * la clienta y para la caja ya había vencido.
 * ponytail: la lectura no lleva cursor: 100 filas viejas que fallaran siempre taparían a las siguientes. A los 3 días de vencidas todas
 * abren su caso de dinero, marcadas o no; si un día pasa, avanzar por llave estable (`pickupDeadlineAt`, `id`).
 */
export async function marcarSinLlegada(scope: Alcance, reloj: Reloj, readCandidates: ReadCandidates = read => read()): Promise<number> {
  const filas = await readCandidates(() =>
    prisma.onlineOrder.findMany({
      where: { ...enEspera(scope), ...vencidoSinLlegada(reloj()) },
      select: FILA,
      orderBy: LOS_MAS_VIEJOS,
      take: SYNC_BATCH_SIZE,
    }),
  )
  const marcados = await porFila(filas, 'marcar un pedido pagado sin llegada', f =>
    prisma.$transaction(async tx => {
      if (!(await lockExistingOrderForPayment(tx, { venueId: f.venueId, orderId: f.orderId }))) return false
      const ahora = reloj()
      const cas = await tx.onlineOrder.updateMany({
        where: { id: f.id, ...enEspera({ venueId: f.venueId }), ...vencidoSinLlegada(ahora) },
        data: { noArrivalAt: ahora },
      })
      if (cas.count !== 1) return false
      await tx.activityLog.create({
        data: {
          staffId: null,
          venueId: f.venueId,
          action: 'ONLINE_ORDER_NO_ARRIVAL',
          entity: 'OnlineOrder',
          entityId: f.id,
          data: { orderNumber: f.order.orderNumber, orderId: f.orderId },
        },
      })
      return true
    }, ORDER_LOCK_WAIT_BUDGET),
  )
  if (marcados > 0) logger.info('[OnlineOrdering] pedidos pagados que vencieron sin llegada', { ...scope, count: marcados })
  return marcados
}

/**
 * La tarjeta falló (`CAPTURE_FAILED`) pero en ese momento la cuenta tenía un cobro de terminal en duda, y su rechazo contestó
 * `HAS_PAYMENTS`. Nadie más lo vuelve a intentar: el cargo ya es final. Aquí se repite el MISMO rechazo cuando ya no hay dinero; si la
 * terminal todavía puede cobrar, vuelve a contestar `HAS_PAYMENTS` y espera a la siguiente pasada. Con dinero de otro camino no se
 * cierra: al vencer abre su caso.
 * ponytail: tampoco lleva cursor: 100 que contesten siempre `HAS_PAYMENTS` taparían a las siguientes. Las tapadas no tienen dinero (por eso
 * tampoco abren caso): sólo siguen en espera. Mismo arreglo que `marcarSinLlegada`.
 */
export async function cerrarCobrosFallidos(scope: Alcance, readCandidates: ReadCandidates = read => read()): Promise<number> {
  const filas = await readCandidates(() =>
    prisma.onlineOrder.findMany({
      where: {
        ...enEspera(scope),
        charge: { is: { status: OnlineOrderChargeStatus.CAPTURE_FAILED } },
        order: { paymentStatus: PaymentStatus.PENDING, paidAmount: 0 },
      },
      select: FILA,
      orderBy: LOS_MAS_VIEJOS,
      take: SYNC_BATCH_SIZE,
    }),
  )
  return porFila(filas, 'cerrar un pedido cuya tarjeta falló', async f => {
    const r = await rejectOnlineOrder({
      venueId: f.venueId,
      orderId: f.orderId,
      staffId: null,
      reason: OnlineOrderRejectReason.PAYMENT_FAILED,
      porFalloDeCobro: true,
      // El cargo ya quedó sellado cuando falló: aquí no hay nada más que escribir con el rechazo.
      afterCas: async () => undefined,
    })
    return r.outcome === 'OK'
  })
}
