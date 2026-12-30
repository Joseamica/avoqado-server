/**
 * La puerta para escribir en un encargo que ya existe: su fila tomada, que nadie lo haya cambiado y la bitácora.
 *
 * Orden de candados de toda escritura de Encargos: `WorkOrder` (FOR UPDATE) → `WorkOrderSettings` (FOR SHARE) → `Customer` y
 * `Venue` (FOR SHARE) → el consultivo del folio.
 */
import type { Prisma, WorkOrder } from '@prisma/client'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { folioDeEncargo, soloLasQueCuentan, versionesQueCuentan } from './reglas'

export interface Actor {
  staffId: string
  verCostos: boolean
  /** La liga aprueba en nombre del cliente: sólo la ve quien administra encargos. */
  verLiga: boolean
}

/** La persona que se guarda, o nadie: el cliente desde su liga y la cuenta maestra no son personas del negocio. */
export const personaDe = ({ staffId }: { staffId: string | null }) => normalizeLegacyActivityActor(staffId, undefined).staffId

export const encargoNoEncontrado = () => new NotFoundError('No encontramos este encargo.', 'WORK_ORDER_NOT_FOUND')

export const estaCerrado = ({ status }: Pick<WorkOrder, 'status'>) => status === 'DELIVERED' || status === 'CANCELLED'
export const encargoCerrado = (details?: { approved: boolean }) =>
  new ConflictError('Este encargo ya se entregó o se canceló.', 'WORK_ORDER_CLOSED', details)

/**
 * Quien escribe sube `version` dentro de `fn`. Hoy hay dos excepciones, que no cambian ninguna cotización: subir una foto y mover una
 * pieza de etapa.
 *
 * `cerrado: 'dejar'` es para contestarle a la liga del cliente y para saber si una foto que se subía alcanzó a guardarse.
 */
export function conEncargo<T>(
  venueId: string,
  id: string,
  { expectedVersion, cerrado = 'rechazar' }: { expectedVersion?: number; cerrado?: 'rechazar' | 'dejar' },
  fn: (tx: Prisma.TransactionClient, encargo: WorkOrder) => Promise<T>,
): Promise<T> {
  return withDeadlockRetry(
    async tx => {
      await tx.$queryRaw`SELECT 1 FROM "WorkOrder" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
      const encargo = await tx.workOrder.findUnique({ where: { id, venueId } })
      if (!encargo) throw encargoNoEncontrado()
      if (expectedVersion !== undefined && encargo.version !== expectedVersion)
        throw new ConflictError('Este encargo cambió mientras lo editabas. Vuelve a abrirlo.', 'WORK_ORDER_CHANGED')
      if (cerrado === 'rechazar' && estaCerrado(encargo)) throw encargoCerrado()
      return fn(tx, encargo)
    },
    { etiqueta: 'conEncargo' },
  )
}

/** La aprobada, la mandada y el borrador, leídas con el encargo ya tomado. */
export const versionesDe = async (tx: Prisma.TransactionClient, encargo: WorkOrder) =>
  versionesQueCuentan(
    encargo,
    await tx.workOrderQuote.findMany({ where: { workOrderId: encargo.id, ...soloLasQueCuentan(encargo) }, take: 3 }),
  )

/** Un paso del historial, en la misma transacción. Nunca lleva la llave de la liga, los costos ni la ganancia. */
export const anotarPaso = (
  tx: Prisma.TransactionClient,
  { id, venueId, number }: Pick<WorkOrder, 'id' | 'venueId' | 'number'>,
  action: string,
  quoteNumber: number,
  quien: { staffId: string | null; ip?: string },
  ademas: Prisma.InputJsonObject = {},
) =>
  writeLegacyActivityAuditTx(tx, {
    staffId: quien.staffId,
    ipAddress: quien.ip,
    venueId,
    action,
    entity: 'WorkOrder',
    entityId: id,
    data: { folio: folioDeEncargo(number), quoteNumber, ...ademas },
  })
