/**
 * La puerta para escribir en un encargo que ya existe: su fila tomada, que nadie lo haya cambiado y la bitácora.
 *
 * Orden de candados de toda escritura de Encargos: su cuenta sin cerrar (`Order`; `lockExistingOrderForPayment` toma antes la sucursal,
 * `Venue` FOR KEY SHARE) → el turno de un cobro (`Shift`) → `WorkOrder` (FOR UPDATE) → `WorkOrderSettings` (FOR SHARE) → `Customer` y
 * `Venue` (FOR SHARE) → el consultivo del folio. Un cobro o una devolución ya tienen su cuenta y su turno cuando llegan al encargo: por
 * eso, con el encargo tomado ya no se pide ni una cuenta que existe ni un turno.
 */
import type { Order, Prisma, WorkOrder } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { esChoqueDelUnico } from '@/services/shared/turnoDeCaja'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { CUENTA_SIN_CERRAR, cuentaSinCerrar } from './cuenta'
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

const encargoCambiado = () => new ConflictError('Este encargo cambió mientras lo editabas. Vuelve a abrirlo.', 'WORK_ORDER_CHANGED')

interface Opciones {
  expectedVersion?: number
  cerrado?: 'rechazar' | 'dejar'
}

/** Cuántas veces se intenta en total si la cuenta cambia mientras se toma. Cada una puede dar además las vueltas de `withDeadlockRetry`. */
const INTENTOS = 4

/**
 * Quien escribe sube `version` dentro de `fn`. Hoy hay dos excepciones, que no cambian ninguna cotización: subir una foto y mover una
 * pieza de etapa.
 *
 * `cerrado: 'dejar'` es para contestarle a la liga del cliente y para saber si una foto que se subía alcanzó a guardarse.
 *
 * `conCuenta: true` toma y entrega también su cuenta sin cerrar, o `null` si no hay. Si otra nace, se cierra o se reabre en ese momento,
 * todo se repite desde el principio: pedirla ya con el encargo tomado sería el orden al revés. `fn` puede correr más de una vez.
 */
export function conEncargo<T>(
  venueId: string,
  id: string,
  opciones: Opciones & { conCuenta: true },
  fn: (tx: TxConReintento, encargo: WorkOrder, cuenta: Order | null) => Promise<T>,
): Promise<T>
export function conEncargo<T>(
  venueId: string,
  id: string,
  opciones: Opciones,
  fn: (tx: Prisma.TransactionClient, encargo: WorkOrder) => Promise<T>,
): Promise<T>
export async function conEncargo<T>(
  venueId: string,
  id: string,
  { expectedVersion, cerrado = 'rechazar', conCuenta }: Opciones & { conCuenta?: true },
  fn: (tx: TxConReintento, encargo: WorkOrder, cuenta: Order | null) => Promise<T>,
): Promise<T> {
  const otraCuenta = encargoCambiado()
  for (let intento = 1; ; intento++) {
    try {
      return await withDeadlockRetry(
        async tx => {
          const antes = conCuenta ? await cuentaSinCerrar(tx, venueId, id) : null
          if (antes) await lockExistingOrderForPayment(tx, { venueId, orderId: antes.id })
          await tx.$queryRaw`SELECT 1 FROM "WorkOrder" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
          const encargo = await tx.workOrder.findUnique({ where: { id, venueId } })
          if (!encargo) throw encargoNoEncontrado()
          if (expectedVersion !== undefined && encargo.version !== expectedVersion) throw encargoCambiado()
          if (cerrado === 'rechazar' && estaCerrado(encargo)) throw encargoCerrado()
          const cuenta = conCuenta ? await cuentaSinCerrar(tx, venueId, id) : null
          if (cuenta?.id !== antes?.id) throw otraCuenta
          return fn(tx, encargo, cuenta)
        },
        { etiqueta: 'conEncargo', ...ORDER_LOCK_WAIT_BUDGET },
      )
    } catch (error) {
      if (error !== otraCuenta && !esChoqueDelUnico(error, CUENTA_SIN_CERRAR)) throw error
      if (intento < INTENTOS) continue
      if (error !== otraCuenta)
        logger.warn('[encargos] conEncargo: la cuenta sin cerrar chocó en todos los intentos', { venueId, id, error })
      throw otraCuenta
    }
  }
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
