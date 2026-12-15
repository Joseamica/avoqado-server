import { Decimal } from '@prisma/client/runtime/library'
import AppError from '@/errors/AppError'

export type InterVenueTransferStatusValue =
  | 'REQUESTED'
  | 'APPROVED'
  | 'IN_TRANSIT'
  | 'PARTIALLY_RECEIVED'
  | 'COMPLETED'
  | 'COMPLETED_WITH_VARIANCE'
  | 'REJECTED'
  | 'CANCELLED'

export type InterVenueTransferAction = 'APPROVE' | 'REJECT' | 'CANCEL' | 'DISPATCH' | 'RECEIVE' | 'RESOLVE_VARIANCE'

export interface TransferQuantities {
  requested: Decimal.Value
  dispatched: Decimal.Value
  received: Decimal.Value
  varianceResolved: Decimal.Value
}

export interface DispatchBatchInput {
  id: string
  remainingQuantity: Decimal.Value
  costPerUnit: Decimal.Value
  receivedDate: Date
  expirationDate: Date | null
}

export interface DispatchAllocation {
  batchId: string
  quantity: Decimal
  costPerUnit: Decimal
  receivedDate: Date
  expirationDate: Date | null
  remainingAfter: Decimal
}

export interface ReceiptAllocationInput {
  id: string
  quantityDispatched: Decimal.Value
  quantityReceived: Decimal.Value
}

export interface VarianceAllocationInput extends ReceiptAllocationInput {
  costPerUnit: Decimal.Value
}

const ALLOWED_ACTIONS: Record<InterVenueTransferStatusValue, ReadonlySet<InterVenueTransferAction>> = {
  REQUESTED: new Set(['APPROVE', 'REJECT', 'CANCEL']),
  APPROVED: new Set(['DISPATCH', 'CANCEL']),
  IN_TRANSIT: new Set(['RECEIVE', 'RESOLVE_VARIANCE']),
  PARTIALLY_RECEIVED: new Set(['RECEIVE', 'RESOLVE_VARIANCE']),
  COMPLETED: new Set(),
  COMPLETED_WITH_VARIANCE: new Set(),
  REJECTED: new Set(),
  CANCELLED: new Set(),
}

// Mismas palabras que enseñan las apps y el panel (Solicitado, Aprobado, En tránsito…): el mensaje llega tal cual a la pantalla.
const STATUS_TEXT: Record<InterVenueTransferStatusValue, string> = {
  REQUESTED: 'solicitado',
  APPROVED: 'aprobado',
  IN_TRANSIT: 'en tránsito',
  PARTIALLY_RECEIVED: 'recibido parcial',
  COMPLETED: 'recibido',
  COMPLETED_WITH_VARIANCE: 'recibido con diferencias',
  REJECTED: 'rechazado',
  CANCELLED: 'cancelado',
}

const ACTION_TEXT: Record<InterVenueTransferAction, string> = {
  APPROVE: 'aprobar',
  REJECT: 'rechazar',
  CANCEL: 'cancelar',
  DISPATCH: 'despachar',
  RECEIVE: 'recibir',
  RESOLVE_VARIANCE: 'resolver la diferencia de',
}

/** Código del 409 «el traslado ya cambió de estado»: lo distingue de otros 409 (existencia insuficiente, llave repetida). */
export const TRANSFER_STATE_CHANGED_CODE = 'TRANSFER_STATE_CHANGED'

export function assertTransferTransition(status: InterVenueTransferStatusValue, action: InterVenueTransferAction): void {
  if (!ALLOWED_ACTIONS[status]?.has(action)) {
    // Texto en llano para quien lo lee en la tablet (antes: «Transición … CANCELLED -> DISPATCH»); el 409 no cambia.
    // `code` + `details.status` (campos nuevos, opcionales): la app pone el estado real sin pedir el traslado otra vez.
    throw new AppError(
      `No se puede ${ACTION_TEXT[action]} este traslado: ya está ${STATUS_TEXT[status]}.`,
      409,
      true,
      TRANSFER_STATE_CHANGED_CODE,
      { status },
    )
  }
}

/**
 * Surtir en presentación (CEDIS fase 2, hz:5e629f81:D4). El inventario se mueve SIEMPRE en la unidad base con 3 decimales, que es lo que
 * guardan las columnas; la presentación es sólo cómo se captura y cómo sale en la remisión.
 *
 * Lo que entra es la diferencia del acumulado: `yaIban` son las presentaciones que ya entraron antes en este renglón. Así 3 conos de
 * 0.333333 kg recibidos de uno en uno suman 1.000 kg (0.333 + 0.334 + 0.333) y no queda un gramo que nadie puede recibir; y una caja
 * sigue valiendo una caja, sin llevarse los gramos que le faltaron a otra entrega.
 */
export function baseDeLaPresentacion(cantidad: Decimal.Value, factor: Decimal.Value, yaIban: Decimal.Value = 0): Decimal {
  const acumulado = (presentaciones: Decimal) => presentaciones.mul(factor).toDecimalPlaces(3)
  return acumulado(new Decimal(yaIban).add(cantidad)).sub(acumulado(new Decimal(yaIban)))
}

/**
 * Al revés: cuántas presentaciones son EXACTAMENTE esos kilos, o `null` si no son un número limpio (entonces se dicen los kilos: 20 kg
 * no son «0.911 cajas»). Se prueba primero `completa` (todo lo pedido o todo lo que falta, que sí puede llevar decimales) y luego el
 * entero más cercano; ése no cuando la presentación pesa menos de una milésima: 0.001 kg pueden ser 1 o 2 sobres de 0.6 g.
 */
export function presentacionDeLaBase(
  base: Decimal.Value,
  factor: Decimal.Value,
  { yaIban = 0, completa }: { yaIban?: Decimal.Value; completa?: Decimal.Value | null } = {},
): Decimal | null {
  const candidatas = [
    ...(completa == null ? [] : [new Decimal(completa)]),
    ...(new Decimal(factor).lessThan(0.001) ? [] : [new Decimal(base).div(factor).toDecimalPlaces(0)]),
  ]
  return candidatas.find(c => c.greaterThan(0) && baseDeLaPresentacion(c, factor, yaIban).equals(base)) ?? null
}

/**
 * Importe de un renglón de la remisión, a centavos y redondeado una sola vez. `factor` sólo cuando la cantidad va en la unidad base:
 * kilos × precio ÷ kilos por caja. El total es la suma de estos importes: así la hoja cuadra a mano.
 */
export function importeDelRenglon(cantidad: Decimal.Value, precio: Decimal.Value, factor: Decimal.Value = 1): Decimal {
  return new Decimal(cantidad).mul(precio).div(factor).toDecimalPlaces(2)
}

export function assertTransferQuantities(input: TransferQuantities): void {
  const requested = new Decimal(input.requested)
  const dispatched = new Decimal(input.dispatched)
  const received = new Decimal(input.received)
  const varianceResolved = new Decimal(input.varianceResolved)

  if (!requested.greaterThan(0)) throw new AppError('La cantidad solicitada debe ser mayor que cero', 400)
  if (dispatched.isNegative() || received.isNegative() || varianceResolved.isNegative()) {
    throw new AppError('Las cantidades del traslado no pueden ser negativas', 400)
  }
  if (dispatched.greaterThan(requested)) {
    throw new AppError('La cantidad enviada no puede superar la cantidad solicitada', 400)
  }
  if (received.greaterThan(dispatched)) {
    throw new AppError('La cantidad recibida no puede superar la cantidad enviada', 400)
  }
  if (varianceResolved.greaterThan(requested.sub(received))) {
    throw new AppError('La diferencia resuelta no puede superar la cantidad pendiente', 400)
  }
}

export function deriveTransferCompletionStatus(items: TransferQuantities[]): InterVenueTransferStatusValue {
  if (items.length === 0) throw new AppError('El traslado debe contener al menos un insumo', 400)

  let hasReceipt = false
  let hasVariance = false
  let isFullyAccounted = true

  for (const item of items) {
    assertTransferQuantities(item)
    const requested = new Decimal(item.requested)
    const received = new Decimal(item.received)
    const varianceResolved = new Decimal(item.varianceResolved)

    hasReceipt ||= received.greaterThan(0)
    hasVariance ||= varianceResolved.greaterThan(0)
    isFullyAccounted &&= received.add(varianceResolved).equals(requested)
  }

  if (isFullyAccounted) return hasVariance ? 'COMPLETED_WITH_VARIANCE' : 'COMPLETED'
  return hasReceipt ? 'PARTIALLY_RECEIVED' : 'IN_TRANSIT'
}

export function allocateDispatchFIFO(batches: DispatchBatchInput[], quantity: Decimal.Value): DispatchAllocation[] {
  let pending = new Decimal(quantity)
  if (!pending.greaterThan(0)) throw new AppError('La cantidad a enviar debe ser mayor que cero', 400)

  const allocations: DispatchAllocation[] = []
  const ordered = [...batches].sort((left, right) => {
    const byDate = left.receivedDate.getTime() - right.receivedDate.getTime()
    return byDate === 0 ? left.id.localeCompare(right.id) : byDate
  })

  for (const batch of ordered) {
    if (pending.equals(0)) break
    const available = new Decimal(batch.remainingQuantity)
    if (!available.greaterThan(0)) continue
    const allocated = Decimal.min(available, pending)
    allocations.push({
      batchId: batch.id,
      quantity: allocated,
      costPerUnit: new Decimal(batch.costPerUnit),
      receivedDate: batch.receivedDate,
      expirationDate: batch.expirationDate,
      remainingAfter: available.sub(allocated),
    })
    pending = pending.sub(allocated)
  }

  if (pending.greaterThan(0)) {
    const available = new Decimal(quantity).sub(pending)
    throw new AppError(`Stock insuficiente para el traslado. Disponible: ${available.toString()}`, 400)
  }
  return allocations
}

export function allocateReceiptFIFO(
  allocations: ReceiptAllocationInput[],
  quantity: Decimal.Value,
  previouslyResolvedInTransit: Decimal.Value = 0,
): Array<{ allocationId: string; quantity: Decimal }> {
  return tramosFIFO(allocations, quantity, previouslyResolvedInTransit).map(({ allocationId, quantity }) => ({ allocationId, quantity }))
}

/**
 * Las mismas líneas (y los mismos rechazos) que `allocateReceiptFIFO`, más DÓNDE empieza cada una dentro de su asignación
 * (hz:77bc0e80:D41, R3 de traslados): `desde` = lo ya recibido + la diferencia en tránsito que este mismo reparto FIFO le
 * atribuye a esa asignación. Como la diferencia siempre se atribuye a las primeras posiciones sin recibir y las recepciones la
 * saltan, los tramos `[desde, desde + quantity)` de recepciones y diferencias no se enciman y juntos cubren lo despachado.
 */
export function tramosFIFO(
  allocations: ReceiptAllocationInput[],
  quantity: Decimal.Value,
  previouslyResolvedInTransit: Decimal.Value = 0,
): Array<{ allocationId: string; quantity: Decimal; desde: Decimal }> {
  let pending = new Decimal(quantity)
  let toSkip = new Decimal(previouslyResolvedInTransit)
  if (!pending.greaterThan(0) || toSkip.isNegative()) {
    throw new AppError('Las cantidades de recepción deben ser válidas', 400)
  }

  const lines: Array<{ allocationId: string; quantity: Decimal; desde: Decimal }> = []
  for (const allocation of allocations) {
    if (pending.equals(0)) break
    let available = new Decimal(allocation.quantityDispatched).sub(allocation.quantityReceived)
    if (!available.greaterThan(0)) continue

    const skipped = Decimal.min(available, toSkip)
    available = available.sub(skipped)
    toSkip = toSkip.sub(skipped)
    if (!available.greaterThan(0)) continue

    const received = Decimal.min(available, pending)
    lines.push({ allocationId: allocation.id, quantity: received, desde: new Decimal(allocation.quantityReceived).add(skipped) })
    pending = pending.sub(received)
  }

  if (toSkip.greaterThan(0) || pending.greaterThan(0)) {
    throw new AppError('La recepción supera la cantidad pendiente del traslado', 400)
  }
  return lines
}

export function calculateVarianceCostFIFO(
  allocations: VarianceAllocationInput[],
  quantity: Decimal.Value,
  previouslyResolvedInTransit: Decimal.Value = 0,
): Decimal {
  let pending = new Decimal(quantity)
  let toSkip = new Decimal(previouslyResolvedInTransit)
  let cost = new Decimal(0)
  if (!pending.greaterThan(0) || toSkip.isNegative()) {
    throw new AppError('Las cantidades de diferencia deben ser válidas', 400)
  }

  for (const allocation of allocations) {
    let available = Decimal.max(new Decimal(allocation.quantityDispatched).sub(allocation.quantityReceived), 0)
    if (!available.greaterThan(0)) continue

    const skipped = Decimal.min(available, toSkip)
    available = available.sub(skipped)
    toSkip = toSkip.sub(skipped)
    if (!available.greaterThan(0) || !pending.greaterThan(0)) continue

    const resolved = Decimal.min(available, pending)
    cost = cost.add(resolved.mul(allocation.costPerUnit))
    pending = pending.sub(resolved)
  }

  if (toSkip.greaterThan(0) || pending.greaterThan(0)) {
    throw new AppError('La diferencia supera la cantidad pendiente en tránsito', 400)
  }
  return cost
}
