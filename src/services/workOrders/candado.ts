/**
 * La puerta para escribir en un encargo que ya existe: su fila tomada, que nadie lo haya cambiado y la bitácora.
 *
 * Orden de candados de toda escritura de Encargos: su cuenta sin cerrar (`Order`; `lockExistingOrderForPayment` toma antes la sucursal,
 * `Venue` FOR KEY SHARE) → `WorkOrder` (FOR UPDATE) → el turno de un cobro (`Shift`) → `WorkOrderSettings` (FOR SHARE) → `Customer` y
 * `Venue` (FOR SHARE) → el consultivo del folio. Un cobro o una devolución ya tienen su cuenta cuando llegan al encargo: por eso, con el
 * encargo tomado ya no se pide una cuenta que existe.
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
  /** Puede anotar abonos y mandarlo a la terminal (`work-orders:collect`). */
  cobrar?: boolean
  /** Puede entregar efectivo de la caja por un cobro que no entró a ella (`payments:refund-to-cash`). */
  sacarEfectivo?: boolean
  /** Puede entregar debiendo (`work-orders:credit`). */
  fiar?: boolean
  /** Puede regresar dinero, cancelar uno que recibió y anotar lo recibido antes de usar Avoqado (`work-orders:refund`). */
  devolver?: boolean
  /** Puede facturar, y decir que ya facturó su contador (`cfdi:issue`). */
  facturar?: boolean
}
/** Lo que se necesita para enseñarle una ficha. */
export type LoQuePuede = Omit<Actor, 'staffId'>

/** La persona que se guarda, o nadie: el cliente desde su liga y la cuenta maestra no son personas del negocio. */
export const personaDe = ({ staffId }: { staffId: string | null }) => normalizeLegacyActivityActor(staffId, undefined).staffId

export const encargoNoEncontrado = () => new NotFoundError('No encontramos este encargo.', 'WORK_ORDER_NOT_FOUND')

export const estaCerrado = ({ status }: Pick<WorkOrder, 'status'>) => status === 'DELIVERED' || status === 'CANCELLED'
export const encargoCerrado = (details?: { approved: boolean }) =>
  new ConflictError('Este encargo ya se entregó o se canceló.', 'WORK_ORDER_CLOSED', details)

export const encargoCambiado = () => new ConflictError('Este encargo cambió mientras lo editabas. Vuelve a abrirlo.', 'WORK_ORDER_CHANGED')

interface Opciones {
  expectedVersion?: number
  cerrado?: 'rechazar' | 'dejar'
}

/** Cuántas veces se intenta en total si la cuenta cambia mientras se toma. Cada una puede dar además las vueltas de `withDeadlockRetry`. */
const INTENTOS = 4

/** La cuenta sin cerrar cambió mientras se tomaba: se empieza de nuevo. Si no se logra, para quien llama es «cambió», como cualquier otro. */
class OtraCuenta extends ConflictError {
  constructor() {
    const { message, code } = encargoCambiado()
    super(message, code)
  }
}

async function tomarEncargo(tx: Prisma.TransactionClient, venueId: string, id: string): Promise<WorkOrder> {
  await tx.$queryRaw`SELECT 1 FROM "WorkOrder" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
  const encargo = await tx.workOrder.findUnique({ where: { id, venueId } })
  if (!encargo) throw encargoNoEncontrado()
  return encargo
}

/**
 * La cuenta sin cerrar (o `null`) y luego el encargo, tomados: para quien ya trae su transacción. Si otra cuenta nace, se cierra o se reabre
 * en ese momento, truena, y quien llama lo repite todo con `repitiendoSiCambiaLaCuenta`: pedirla ya con el encargo tomado sería el orden
 * al revés.
 */
export async function tomarCuentaYEncargo(
  tx: Prisma.TransactionClient,
  venueId: string,
  id: string,
): Promise<{ encargo: WorkOrder; abierta: Order | null }> {
  const antes = await cuentaSinCerrar(tx, venueId, id)
  if (antes) await lockExistingOrderForPayment(tx, { venueId, orderId: antes.id })
  const encargo = await tomarEncargo(tx, venueId, id)
  const abierta = await cuentaSinCerrar(tx, venueId, id)
  if (abierta?.id !== antes?.id) throw new OtraCuenta()
  return { encargo, abierta }
}

/** `fn` corre más de una vez si la cuenta sin cerrar cambia mientras se toma: cada vuelta es su propia transacción. */
export async function repitiendoSiCambiaLaCuenta<T>(venueId: string, id: string, fn: () => Promise<T>): Promise<T> {
  for (let intento = 1; ; intento++) {
    try {
      return await fn()
    } catch (error) {
      const choque = esChoqueDelUnico(error, CUENTA_SIN_CERRAR)
      if (!choque && !(error instanceof OtraCuenta)) throw error
      if (intento < INTENTOS) continue
      if (choque) logger.warn('[encargos] conEncargo: la cuenta sin cerrar chocó en todos los intentos', { venueId, id, error })
      throw encargoCambiado()
    }
  }
}

/**
 * Quien escribe sube `version` dentro de `fn`. Hoy hay tres excepciones, que no cambian ninguna cotización: subir una foto, mover una pieza
 * de etapa y quitarlo de la terminal.
 *
 * `cerrado: 'dejar'` es para contestarle a la liga del cliente y para saber si una foto que se subía alcanzó a guardarse.
 *
 * `conCuenta: true` toma y entrega también su cuenta sin cerrar, o `null` si no hay (`tomarCuentaYEncargo`). `fn` puede correr más de una vez.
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
  return repitiendoSiCambiaLaCuenta(venueId, id, () =>
    withDeadlockRetry(
      async tx => {
        const { encargo, abierta } = conCuenta
          ? await tomarCuentaYEncargo(tx, venueId, id)
          : { encargo: await tomarEncargo(tx, venueId, id), abierta: null }
        if (expectedVersion !== undefined && encargo.version !== expectedVersion) throw encargoCambiado()
        if (cerrado === 'rechazar' && estaCerrado(encargo)) throw encargoCerrado()
        return fn(tx, encargo, abierta)
      },
      { etiqueta: 'conEncargo', ...ORDER_LOCK_WAIT_BUDGET },
    ),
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
  quoteNumber: number | undefined,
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
