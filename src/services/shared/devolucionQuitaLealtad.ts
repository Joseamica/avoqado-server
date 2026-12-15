/**
 * hz:433063d4:D18 (diseño §3.3): la ÚNICA respuesta a «¿esta devolución le quita a la clienta los puntos y los sellos de la venta?». En
 * una cuenta con renglón de paquete, el paquete no dio puntos ni sellos, así que la que sólo nombra paquetes («Devolver paquete») no
 * quita nada; y una por importe tampoco, porque nadie dice qué se devolvió y así nunca se quita de más. La que nombra lo demás sí. Sin
 * renglón de paquete, todas cuentan, como siempre.
 *
 * La que no cuenta vale 0 en todo: no escribe reversa de puntos (y por eso no suma en el acumulado), no quita sellos y no frena la
 * lealtad que llega tarde. Se lee de la fila guardada, así que da lo mismo si la lealtad ya se dio o sigue pendiente.
 */
import type { Prisma } from '@prisma/client'
import { esRenglonDePaquete } from './baseSinPaquete'

export function devolucionQuitaLealtad(r: {
  refundedItems: ReadonlyArray<{ orderItemId: string }> | null | undefined
  renglonesDePaquete: ReadonlySet<string>
}): boolean {
  if (r.renglonesDePaquete.size === 0) return true
  return (r.refundedItems ?? []).some(i => !r.renglonesDePaquete.has(i.orderItemId))
}

/** Los renglones que nombra la fila de una devolución (`processorData.refundedItems`). `null` = por importe. */
export function articulosDeLaDevolucion(processorData: Prisma.JsonValue): Array<{ orderItemId: string }> | null {
  const items = (processorData as { refundedItems?: unknown } | null)?.refundedItems
  return Array.isArray(items) ? items.filter((i): i is { orderItemId: string } => typeof i?.orderItemId === 'string') : null
}

/** Muy por encima de lo que cabe en una cuenta: la tienda ofrece a lo más 100 paquetes y cada uno va una vez por folio. */
const TOPE_DE_PAQUETES = 200

/**
 * Los renglones de paquete de una cuenta. Vacío = una cuenta de siempre. Pasado el tope, uno que falte aquí se toma como «lo demás» y su
 * devolución quita lealtad, como siempre; las que van por importe se deciden igual.
 */
export async function renglonesDePaqueteDeLaCuenta(
  db: Pick<Prisma.TransactionClient, 'orderItem'>,
  orderId: string,
): Promise<ReadonlySet<string>> {
  const renglones = await db.orderItem.findMany({
    where: { orderId, creditPackId: { not: null } },
    select: { id: true, creditPackId: true },
    orderBy: { id: 'asc' },
    take: TOPE_DE_PAQUETES,
  })
  return new Set(renglones.filter(esRenglonDePaquete).map(r => r.id))
}
