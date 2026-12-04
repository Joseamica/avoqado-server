/**
 * Pedir sin caja prendida (spec §3.5 y §3.8): cancelar un pedido guardado y el seguimiento de la clienta.
 *
 * - `cancelarGuardado`: la caja (POS o TPV), el panel, el MCP o la clienta. Corre con los candados de «Ya llegó» (`tomarGuardado`), así
 *   que un cancelar que cruza con «Ya llegó» espera la misma fila. El reloj se lee bajo el candado. Repetir devuelve el estado de hoy
 *   sin escribir; un vencido (nadie lo marca: `guardadoVivo`) devuelve VENCIDO; uno que ya llegó, YA_LLEGO (su folio se cancela como
 *   hoy). Sólo quien gana escribe la bitácora, en la misma transacción.
 * - `seguimientoPorToken` y `cancelarDesdeSeguimiento`: las rutas públicas de hoy (`GET /orders/:token`, `POST …/cancel`) miran
 *   primero la cuenta (lo de hoy) y, si no hay, el guardado. Si el guardado ya llegó, vuelven a la cuenta: nunca un 404 en medio.
 */
import type { OnlineOrderGuardado } from '@prisma/client'
import { NotFoundError } from '@/errors/AppError'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { getTrackingByToken, type PublicTracking } from '../order.service'
import { cancelOnlineOrderByCustomer, type TransitionResult } from '../transitions.service'
import type { PedidoGuardadoRequest } from './guardado.service'
import { tomarGuardado } from './tomarGuardado'
import { guardadoVivo } from './vivo'

export type PuertaDeCancelar = 'CAJA' | 'PANEL' | 'MCP' | 'CLIENTA'

export interface CancelarGuardadoResultado {
  outcome: 'CANCELADO' | 'CANCELADO_POR_CLIENTA' | 'YA_LLEGO' | 'VENCIDO'
}

const noEncontrado = () => new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')

export async function cancelarGuardado(p: {
  venueId: string
  guardadoId?: string
  trackingToken?: string
  por: PuertaDeCancelar
  staffId: string | null
  now?: Date
}): Promise<CancelarGuardadoResultado> {
  const { venueId } = p
  const guardadoId =
    p.guardadoId ??
    (p.trackingToken
      ? (await prisma.onlineOrderGuardado.findFirst({ where: { trackingToken: p.trackingToken, venueId }, select: { id: true } }))?.id
      : undefined)
  if (!guardadoId) throw noEncontrado()

  return withDeadlockRetry(
    async tx => {
      const g = await tomarGuardado(tx, venueId, guardadoId)
      if (!g) throw noEncontrado()
      const ahora = p.now ?? new Date()
      if (g.status === 'LLEGO') return { outcome: 'YA_LLEGO' as const }
      if (g.status === 'CANCELADO' || g.status === 'CANCELADO_POR_CLIENTA') return { outcome: g.status }
      if (!guardadoVivo(g, ahora)) return { outcome: 'VENCIDO' as const }

      const status = p.por === 'CLIENTA' ? ('CANCELADO_POR_CLIENTA' as const) : ('CANCELADO' as const)
      await tx.onlineOrderGuardado.update({ where: { id: g.id }, data: { status, cerradoAt: ahora } })
      await tx.activityLog.create({
        data: {
          action: p.por === 'CLIENTA' ? 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER' : 'ONLINE_ORDER_CANCELLED_BY_STAFF',
          entity: 'OnlineOrderGuardado',
          entityId: g.id,
          // La clienta nunca es una persona del negocio, aunque quien llama pase un staffId.
          staffId: p.por === 'CLIENTA' ? null : p.staffId,
          venueId,
          data: { folio: g.folio, por: p.por },
        },
      })
      return { outcome: status }
    },
    { etiqueta: 'cancelarGuardado', ...ORDER_LOCK_WAIT_BUDGET },
  )
}

/** Lo que ve la clienta de su pedido guardado en la página de seguimiento de hoy. */
export interface VistaDelGuardado {
  folio: string
  status: 'GUARDADO' | 'VENCIDO' | 'CANCELADO'
  valeHasta: string
  abrimos: string | null
  total: string
  lines: Array<{ name: string | null; quantity: number; note: string | null; modifiers: Array<{ name: string | null; quantity: number }> }>
}

/** El guardado tal como lo ve la clienta: el estado derivado (vencido nadie lo marca) y sus renglones con nombre. */
export async function vistaDelGuardado(g: OnlineOrderGuardado, ahora: Date): Promise<VistaDelGuardado> {
  const items = (g.request as unknown as PedidoGuardadoRequest).items ?? []
  const productIds = [...new Set(items.map(i => i.productId))]
  const modifierIds = [...new Set(items.flatMap(i => (i.modifiers ?? []).map(m => m.modifierId)))]
  const [productos, extras] = await Promise.all([
    productIds.length
      ? prisma.product.findMany({
          where: { id: { in: productIds }, venueId: g.venueId },
          select: { id: true, name: true },
          take: productIds.length,
        })
      : [],
    modifierIds.length
      ? prisma.modifier.findMany({
          where: { id: { in: modifierIds }, group: { venueId: g.venueId } },
          select: { id: true, name: true },
          take: modifierIds.length,
        })
      : [],
  ])
  const nombre = new Map<string, string>([...productos, ...extras].map(x => [x.id, x.name]))
  return {
    folio: g.folio,
    status: g.status === 'GUARDADO' ? (guardadoVivo(g, ahora) ? 'GUARDADO' : 'VENCIDO') : 'CANCELADO',
    valeHasta: g.valeHasta.toISOString(),
    abrimos: g.abrimos?.toISOString() ?? null,
    total: g.total.toFixed(2),
    lines: items.map(i => ({
      name: nombre.get(i.productId) ?? null,
      quantity: i.quantity,
      note: i.note ?? null,
      modifiers: (i.modifiers ?? []).map(m => ({ name: nombre.get(m.modifierId) ?? null, quantity: m.quantity ?? 1 })),
    })),
  }
}

/** `hoy`: el seguimiento de una cuenta (lo de hoy, con su venueId para que el controlador lo quite). `null`: 404. */
export type Seguimiento = { hoy: PublicTracking } | { guardado: VistaDelGuardado } | null

/** GET /orders/:trackingToken: primero la cuenta; si no hay, el guardado; si el guardado ya llegó, otra vez la cuenta. */
export async function seguimientoPorToken(venueId: string, token: string, now?: Date): Promise<Seguimiento> {
  const hoy = await getTrackingByToken(token)
  if (hoy) return hoy.venueId === venueId ? { hoy } : null
  const g = await prisma.onlineOrderGuardado.findFirst({ where: { trackingToken: token, venueId } })
  if (!g) return null
  if (g.status === 'LLEGO') {
    // La conversión escribe la cuenta y el LLEGO en la misma transacción: si ya se ve LLEGO, la cuenta ya existe.
    const ya = await getTrackingByToken(token)
    if (ya?.venueId === venueId) return { hoy: ya }
    throw new Error('Un pedido guardado que ya llegó sin su cuenta en el seguimiento')
  }
  return { guardado: await vistaDelGuardado(g, now ?? new Date()) }
}

/** POST /orders/:trackingToken/cancel: primero la cuenta (lo de hoy); si no hay, el guardado como la clienta. */
export async function cancelarDesdeSeguimiento(
  venueId: string,
  token: string,
  now?: Date,
): Promise<{ hoy: TransitionResult } | { guardado: VistaDelGuardado }> {
  const hoy = await cancelOnlineOrderByCustomer({ venueId, trackingToken: token, now })
  if (hoy.outcome !== 'NOT_FOUND') return { hoy }
  const existe = await prisma.onlineOrderGuardado.findFirst({ where: { trackingToken: token, venueId }, select: { id: true } })
  if (!existe) return { hoy }
  const r = await cancelarGuardado({ venueId, guardadoId: existe.id, por: 'CLIENTA', staffId: null, now })
  // Ya llegó antes de que el cancelador tomara la fila: el folio de hoy se cancela con el mismo token, como hoy.
  if (r.outcome === 'YA_LLEGO') return { hoy: await cancelOnlineOrderByCustomer({ venueId, trackingToken: token, now }) }
  const g = await prisma.onlineOrderGuardado.findFirst({ where: { id: existe.id, venueId } })
  if (!g) throw noEncontrado()
  return { guardado: await vistaDelGuardado(g, now ?? new Date()) }
}
