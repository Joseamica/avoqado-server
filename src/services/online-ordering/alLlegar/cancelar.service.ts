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
import type { OnlineOrderGuardado, Prisma } from '@prisma/client'
import { NotFoundError } from '@/errors/AppError'
import { regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { type TxConReintento, withDeadlockRetry } from '@/utils/serializableRetry'
import { exigirPinDeOperacionEnTx, pinGastadoEnSuLlave, type AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { creditoRegresado } from '../beneficiosDeLaCuenta'
import { getTrackingByToken, type PublicTracking } from '../order.service'
import { estadoDeHoy, plazosDeSalida, salidaALaVista, valeHastaDeHoy, type SalidaALaVista } from '../salida/proyeccion'
import { cancelOnlineOrderByCustomer, type TransitionResult } from '../transitions.service'
import type { PedidoGuardadoRequest } from './guardado.service'
import { renglonesDeGuardados, type RenglonDelGuardado } from './listaDeLaCaja'
import { tomarGuardado } from './tomarGuardado'
import { guardadoVivo } from './vivo'

export type PuertaDeCancelar = 'CAJA' | 'PANEL' | 'MCP' | 'CLIENTA'

export interface CancelarGuardadoResultado {
  outcome: 'CANCELADO' | 'CANCELADO_POR_CLIENTA' | 'YA_LLEGO' | 'VENCIDO'
  /** Permisos 4d-2: el reenvío del MISMO PIN que ya lo canceló (respuesta perdida). */
  aplicadoAqui?: true
}

const noEncontrado = () => new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')

/** Cancela un guardado vivo, YA tomado por quien llama (`tomarGuardado`), con su bitácora y el crédito de su paquete en la misma transacción. */
export async function cancelarTomadoEnTx(
  tx: TxConReintento,
  g: OnlineOrderGuardado,
  c: {
    status: 'CANCELADO' | 'CANCELADO_POR_CLIENTA'
    ahora: Date
    action: 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER' | 'ONLINE_ORDER_CANCELLED_BY_STAFF' | 'ONLINE_ORDER_CANCELLED_CLASS'
    staffId: string | null
    data: Prisma.InputJsonObject
  },
): Promise<void> {
  await tx.onlineOrderGuardado.update({ where: { id: g.id }, data: { status: c.status, cerradoAt: c.ahora } })
  await tx.activityLog.create({
    data: {
      action: c.action,
      entity: 'OnlineOrderGuardado',
      entityId: g.id,
      staffId: c.staffId,
      venueId: g.venueId,
      data: { folio: g.folio, ...c.data },
    },
  })
  await regresarPaqueteEnTx(tx, { venueId: g.venueId, guardadoId: g.id, folio: g.folio })
}

export async function cancelarGuardado(p: {
  venueId: string
  guardadoId?: string
  trackingToken?: string
  por: PuertaDeCancelar
  staffId: string | null
  now?: Date
  /** MCP: su procedencia (`mcpProvenance`) va al final de los datos de la bitácora; así el MCP no deja otra entrada aparte. */
  procedencia?: Record<string, string>
  /** Permisos 4d-2 (hz:a3cf9914:D28): el PIN de un gerente desde la TPV; con `requerido`, se gasta en la transacción que cancela. */
  autorizacion?: AutorizacionAtada
}): Promise<CancelarGuardadoResultado> {
  const { venueId } = p
  const guardadoId =
    p.guardadoId ??
    (p.trackingToken
      ? (await prisma.onlineOrderGuardado.findFirst({ where: { trackingToken: p.trackingToken, venueId }, select: { id: true } }))?.id
      : undefined)
  if (!guardadoId) throw noEncontrado()

  const { r, escribio } = await withDeadlockRetry(
    async tx => {
      const g = await tomarGuardado(tx, venueId, guardadoId)
      if (!g) throw noEncontrado()
      const ahora = p.now ?? new Date()
      const sin = (outcome: CancelarGuardadoResultado['outcome']) => ({ r: { outcome }, escribio: false })
      if (g.status === 'LLEGO') return sin('YA_LLEGO')
      if (g.status === 'CANCELADO' || g.status === 'CANCELADO_POR_CLIENTA') return sin(g.status)
      if (!guardadoVivo(g, ahora)) return sin('VENCIDO')

      const status = p.por === 'CLIENTA' ? ('CANCELADO_POR_CLIENTA' as const) : ('CANCELADO' as const)
      const pin = p.autorizacion?.requerido ? { autorizadoPor: await exigirPinDeOperacionEnTx(tx, venueId, p.autorizacion) } : {}
      await cancelarTomadoEnTx(tx, g, {
        status,
        ahora,
        action: p.por === 'CLIENTA' ? 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER' : 'ONLINE_ORDER_CANCELLED_BY_STAFF',
        // La clienta nunca es una persona del negocio, aunque quien llama pase un staffId.
        staffId: p.por === 'CLIENTA' ? null : p.staffId,
        data: { por: p.por, ...p.procedencia, ...pin },
      })
      return { r: { outcome: status } as CancelarGuardadoResultado, escribio: true }
    },
    { etiqueta: 'cancelarGuardado', ...ORDER_LOCK_WAIT_BUDGET },
  )
  // El MISMO PIN ya lo había cancelado: el éxito de la primera vez.
  if (!escribio && r.outcome === 'CANCELADO' && p.autorizacion && (await pinGastadoEnSuLlave(prisma, venueId, p.autorizacion))) {
    return { ...r, aplicadoAqui: true }
  }
  return r
}

/** Lo que ve la clienta de su pedido guardado en la página de seguimiento de hoy. */
export interface VistaDelGuardado {
  folio: string
  status: 'GUARDADO' | 'VENCIDO' | 'CANCELADO'
  valeHasta: string
  abrimos: string | null
  total: string
  lines: RenglonDelGuardado[]
  /** La zona del negocio para mostrar esas horas, como en el seguimiento de una cuenta (por omisión la de CDMX). */
  venueTimezone: string
  /** Shake al salir (hz:a5bfc2b4:D1): sólo si se pidió para la salida de una clase que sigue en pie; la hora y la clase de HOY. */
  salida?: SalidaALaVista
  /**
   * hz:a5bfc2b4:D1: el crédito de su paquete ya regresó, como en el seguimiento de una cuenta. Si no, no viene: en uno recién vencido aparece
   * cuando la pasada lo regresa.
   */
  beneficioRegresado?: true
}

/**
 * El guardado tal como lo ve la clienta: el estado derivado (`estadoDeHoy`) y sus renglones con nombre. Un `LLEGO` nunca llega
 * aquí (el seguimiento vuelve a la cuenta antes): si llegara, saldría como CANCELADO.
 */
export async function vistaDelGuardado(g: OnlineOrderGuardado, ahora: Date): Promise<VistaDelGuardado> {
  const conPaquete = (g.request as unknown as PedidoGuardadoRequest).items.some(i => i.conPaquete)
  const [[lines], venue, regresado] = await Promise.all([
    renglonesDeGuardados(g.venueId, [g.request]),
    prisma.venue.findUnique({ where: { id: g.venueId }, select: { timezone: true } }),
    conPaquete && creditoRegresado({ guardadoId: g.id }),
  ])
  // Shake al salir (hz:a5bfc2b4:D1): el cierre de su clase de hoy, nunca el techo de la columna.
  const hoy = (await plazosDeSalida(prisma, [g])).get(g.id)
  return {
    folio: g.folio,
    status: estadoDeHoy(g, hoy, ahora),
    valeHasta: (g.salidaDeReservaId ? valeHastaDeHoy(g, hoy, ahora) : g.valeHasta).toISOString(),
    abrimos: g.abrimos?.toISOString() ?? null,
    total: g.total.toFixed(2),
    lines,
    venueTimezone: venue?.timezone || 'America/Mexico_City',
    ...(hoy ? { salida: salidaALaVista(hoy) } : {}),
    ...(regresado ? { beneficioRegresado: true } : {}),
  }
}

/** `hoy`: el seguimiento de una cuenta (lo de hoy, con su venueId para que el controlador lo quite). `null`: 404. */
export type Seguimiento = { hoy: PublicTracking } | { guardado: VistaDelGuardado } | null

/** GET /orders/:trackingToken: primero la cuenta; si no hay, el guardado; si el guardado ya llegó, otra vez la cuenta. */
export async function seguimientoPorToken(venueId: string, token: string, now?: Date): Promise<Seguimiento> {
  const hoy = await getTrackingByToken(token, now)
  if (hoy) return hoy.venueId === venueId ? { hoy } : null
  const g = await prisma.onlineOrderGuardado.findFirst({ where: { trackingToken: token, venueId } })
  if (!g) return null
  if (g.status === 'LLEGO') {
    // La conversión escribe la cuenta y el LLEGO en la misma transacción: si ya se ve LLEGO, la cuenta ya existe.
    const ya = await getTrackingByToken(token, now)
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
