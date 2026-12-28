import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { esLlaveDeAbrirCuenta, llaveDeAbrirCuenta } from '@/lib/llavesDeMesa'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { filaDelPin, type DbDelPin } from './permission-override.mobile.service'
import type { SyncIntentInput } from './sync.mobile.service'

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): «+ Abrir cuenta» autorizada con el PIN del gerente, por la cola sin red. La cuenta puede llegar horas
 * después, con rondas y efectivo detrás: la autorización VALE AL DARLA, como la del cierre de caja (`../tpv/autorizacionDelCierre.ts`).
 */
export type PinDeLaCola = { token: string; autorizadoPor: string }

const PERMISO = 'tables:update'

/**
 * ¿Un gerente autorizó ESTE intento de ESTA persona? `null` = no (el rechazo de hoy). Lanza si la base no contesta: quien llama lo vuelve
 * RETRY. Sin `payload.autorizacion` no consulta nada.
 *
 * `faltan`: TODOS los permisos que le faltan a quien sube el intento (vacío si ya ganó el suyo). `yaOcurrio`: la reserva trae su huella, y
 * el gasto se guardó con ella; entonces también vale el PIN ya gastado en su llave.
 */
export async function pinDeLaCola(
  db: DbDelPin,
  p: { venueId: string; staffId: string; intent: Pick<SyncIntentInput, 'type' | 'payload'>; faltan: string[]; yaOcurrio: boolean },
): Promise<PinDeLaCola | null> {
  const token = z.string().uuid().safeParse(p.intent.payload?.autorizacion)
  if (!token.success || p.intent.type !== 'OPEN_TABLE' || p.faltan.some(permiso => permiso !== PERMISO)) return null
  const llave = llaveDeAbrirCuenta(p.intent.payload.localOrderId)
  if (!esLlaveDeAbrirCuenta(llave)) return null

  // Permisos 4e-5 (hz:1c2e2347:D7): a propósito no se mira el vencimiento, el interruptor ni al gerente de hoy; se revisaron al darlo.
  const fila = await filaDelPin(db, p.venueId, token.data)
  if (!fila?.requestedById || fila.permission !== PERMISO || fila.operationKey !== llave) return null
  if (fila.consumedAt && !(p.yaOcurrio && fila.consumedRoute === llave)) return null
  const pidio = await db.staffVenue.findFirst({
    where: { id: fila.requestedById, venueId: p.venueId, staffId: p.staffId, active: true, staff: { active: true } },
    select: { id: true },
  })
  return pidio && { token: token.data, autorizadoPor: fila.authorizedById }
}

/**
 * En la transacción que abre la cuenta: gasta el PIN y deja quién autorizó. Si otro intento lo gastó en medio, lanza el rechazo de hoy y la
 * cuenta no se abre.
 */
export async function gastarPinDeLaColaEnTx(
  tx: Prisma.TransactionClient,
  p: { venueId: string; staffId: string; pin: PinDeLaCola; orderId: string; localOrderId: string; intentId: string },
): Promise<void> {
  const llave = llaveDeAbrirCuenta(p.localOrderId)
  const { count } = await tx.permissionOverride.updateMany({
    where: { token: p.pin.token, venueId: p.venueId, operationKey: llave, consumedAt: null },
    data: { consumedAt: new Date(), consumedRoute: llave },
  })
  if (count !== 1) {
    const err: any = new Error('No tienes permiso para reproducir OPEN_TABLE.')
    err.errorCode = 'PERMISSION_DENIED'
    throw err
  }
  await writeLegacyActivityAuditTx(tx, {
    staffId: p.staffId,
    venueId: p.venueId,
    action: 'PERMISSION_OVERRIDE_USED',
    entity: 'Order',
    entityId: p.orderId,
    data: {
      permission: PERMISO,
      operationKey: llave,
      authorizedByStaffVenueId: p.pin.autorizadoPor,
      localOrderId: p.localOrderId,
      intentId: p.intentId,
    },
  })
}
