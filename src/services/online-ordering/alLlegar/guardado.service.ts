import type { OnlineOrderGuardado, OnlineOrderStatus, Prisma } from '@prisma/client'
import type { EleccionDeBeneficios } from '../beneficios.service'
import type { CartItemInput } from '../quote.service'
import { haciaAfuera } from '../constants'
import { guardadoVivo } from './vivo'

/**
 * Pedir sin caja prendida: lo que guarda `request`, la entrada normalizada tal como llegó (ya validada). Con esto «Ya llegó» (tarea 4)
 * vuelve a pasar el MISMO pedido por la creación de hoy. El teléfono es el canónico que probó la sesión.
 */
export interface PedidoGuardadoRequest {
  items: CartItemInput[]
  expectedTotal: string
  customer: { name: string; phone: string; email: string | null }
  note: string | null
  channel: 'QR' | 'LINK' | null
  whatsappConsent: boolean
  beneficios: EleccionDeBeneficios | null
}

/** La respuesta de un guardado: token y folio en la raíz, como la de hoy (Codex r8 R7-08), más su ventana. */
export interface GuardadoCreado {
  trackingToken: string
  orderNumber: string
  total: string
  replay: boolean
  guardado: { valeHasta: string; abrimos: string | null }
  /** Al repetirlo, en qué va (`enQueVa`). */
  status?: OnlineOrderStatus
}

/**
 * hz:16b4e757:D4: en qué va un guardado, con el nombre que la tienda ya conoce por la cuenta: si ya terminó, se lo dice a la clienta y no le quita
 * su carrito. Esperando a que llegue, nada; ya convertido, lo que diga su cuenta (es el mismo seguimiento).
 */
export async function enQueVa(
  db: Prisma.TransactionClient,
  g: Pick<OnlineOrderGuardado, 'status' | 'valeHasta' | 'trackingToken'>,
  now: Date,
): Promise<Pick<GuardadoCreado, 'status'>> {
  if (g.status === 'CANCELADO') return { status: 'CANCELLED_BY_STAFF' }
  if (g.status === 'CANCELADO_POR_CLIENTA') return { status: 'CANCELLED_BY_CUSTOMER' }
  if (g.status === 'LLEGO') {
    const cuenta = await db.onlineOrder.findUnique({ where: { trackingToken: g.trackingToken }, select: { status: true } })
    return cuenta ? { status: haciaAfuera(cuenta.status) } : {}
  }
  return guardadoVivo(g, now) ? {} : { status: 'EXPIRED' }
}

export const guardadoComoResultado = (
  g: Pick<OnlineOrderGuardado, 'trackingToken' | 'folio' | 'total' | 'valeHasta' | 'abrimos'>,
  replay: boolean,
  va: Pick<GuardadoCreado, 'status'> = {},
): GuardadoCreado => ({
  trackingToken: g.trackingToken,
  orderNumber: g.folio,
  total: g.total.toFixed(2),
  replay,
  guardado: { valeHasta: g.valeHasta.toISOString(), abrimos: g.abrimos?.toISOString() ?? null },
  ...va,
})

/** El guardado que ya tiene esta llave (la réplica propia del camino), o `null`. */
export const guardadoDeLaLlave = (db: Prisma.TransactionClient, venueId: string, idempotencyKey: string) =>
  db.onlineOrderGuardado.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey } } })

/** Sin `Order`, sin `OnlineOrder`, sin cargo y sin canje: sólo la fila del pedido guardado, en la transacción de quien tomó los candados. */
export function escribirGuardadoEnTx(
  tx: Prisma.TransactionClient,
  g: {
    venueId: string
    folio: string
    trackingToken: string
    idempotencyKey: string
    requestHash: string
    request: PedidoGuardadoRequest
    total: Prisma.Decimal
    verifiedPhone: string
    customerId: string | null
    valeHasta: Date
    abrimos: Date | null
    /** Shake al salir (hz:a5bfc2b4:D1): la reserva de clase para cuya salida se pidió; `null` en un guardado normal. */
    salidaDeReservaId: string | null
  },
) {
  return tx.onlineOrderGuardado.create({ data: { ...g, request: g.request as unknown as Prisma.InputJsonValue } })
}
