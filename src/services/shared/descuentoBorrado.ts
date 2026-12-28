/**
 * hz:2eb4740a:D1 — borrar un descuento es un borrado físico, y la caja pudo cobrar con él SIN INTERNET antes de enterarse. Al borrarlo se
 * escribe en la bitácora cómo era, en la misma transacción; la venta que llega de la cola lo lee de ahí y entra con lo que se cobró, en
 * vez de rechazarse con el efectivo ya en el cajón.
 */
import { Prisma } from '@prisma/client'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'

const ACCION = 'DISCOUNT_DELETED'

type Borrado = Pick<
  Prisma.DiscountGetPayload<object>,
  'id' | 'venueId' | 'name' | 'type' | 'value' | 'scope' | 'maxDiscountAmount' | 'requiresApproval' | 'compReason'
>

/** El rastro del borrado, en la transacción que borra: sin él, la venta sin red que lo traía ya no se podría armar. */
export function anotarDescuentoBorradoEnTx(tx: Prisma.TransactionClient, d: Borrado, staffId: string | null | undefined): Promise<void> {
  return writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId: d.venueId,
    action: ACCION,
    entity: 'Discount',
    entityId: d.id,
    data: {
      name: d.name,
      type: d.type,
      value: Number(d.value),
      scope: d.scope,
      ...(d.maxDiscountAmount != null ? { tope: Number(d.maxDiscountAmount) } : {}),
      ...(d.requiresApproval ? { requiresApproval: true } : {}),
      ...(d.compReason ? { compReason: d.compReason } : {}),
    },
  })
}

/** Cómo eran los descuentos de este negocio que ya se borraron. Los de antes de este rastro (sólo guardaba el nombre) no salen. */
export async function descuentosBorrados(db: Prisma.TransactionClient, venueId: string, ids: string[]) {
  if (ids.length === 0) return []
  const filas = await db.activityLog.findMany({
    where: { venueId, entity: 'Discount', entityId: { in: ids }, action: ACCION },
    select: { entityId: true, data: true },
    distinct: ['entityId'], // un descuento se borra una vez: un registro por id
    orderBy: { createdAt: 'desc' },
    take: ids.length,
  })
  return filas.flatMap(({ entityId, data }) => {
    const d = data as Record<string, any> | null
    if (!d?.type || d.value == null) return []
    return {
      id: entityId!,
      borrado: true as const,
      name: String(d.name),
      type: d.type as Borrado['type'],
      value: new Prisma.Decimal(d.value),
      scope: d.scope as Borrado['scope'],
      maxDiscountAmount: d.tope != null ? new Prisma.Decimal(d.tope) : null,
      requiresApproval: d.requiresApproval === true,
      compReason: (d.compReason as string | undefined) ?? null,
    }
  })
}

/** Por qué este descuento ya no se podría poner hoy: va en el rastro de la venta de la cola que sí entró con él. `null` = sigue vigente. */
export function estadoDelDescuentoQuitado(d: any, horaDeLaVenta: Date): 'borrado' | 'apagado' | 'fuera de fecha' | null {
  if (d.borrado) return 'borrado'
  if (!d.active) return 'apagado'
  return (d.validUntil && d.validUntil < horaDeLaVenta) || (d.validFrom && d.validFrom > horaDeLaVenta) ? 'fuera de fecha' : null
}
