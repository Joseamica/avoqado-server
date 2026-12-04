import type { OnlineOrderGuardado } from '@prisma/client'
import type { TxConReintento } from '@/utils/serializableRetry'
import { PREFIJO_CUENTA_DE_GUARDADO } from '../constants'
import { lockAdmission, lockKey } from '../order.service'

/**
 * Pedir sin caja prendida: los candados de un pedido guardado, en el mismo orden en cada transacción que lo toca («Ya llegó» y
 * cancelar), y la fila leída bajo ellos: llave `guardado:<id>` → admisión → `FOR UPDATE` del guardado. Así un cancelar que cruza con
 * «Ya llegó» espera la misma fila y ve lo que el otro dejó.
 */
export async function tomarGuardado(tx: TxConReintento, venueId: string, guardadoId: string): Promise<OnlineOrderGuardado | null> {
  await lockKey(tx, venueId, PREFIJO_CUENTA_DE_GUARDADO + guardadoId)
  await lockAdmission(tx, venueId)
  await tx.$queryRaw`SELECT 1 FROM "OnlineOrderGuardado" WHERE id = ${guardadoId} AND "venueId" = ${venueId} FOR UPDATE`
  return tx.onlineOrderGuardado.findFirst({ where: { id: guardadoId, venueId } })
}
