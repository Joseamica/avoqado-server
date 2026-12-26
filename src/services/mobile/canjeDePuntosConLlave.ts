import AppError from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  DomainRejected,
  executeHttpOperation,
  type HttpManifest,
  type HttpOperation,
  type OperationReply,
} from '@/services/mobile/http-operation.mobile.service'
import { redeemPointsToOrderInTransaction, type OfertaEsperada } from '@/services/mobile/loyalty.mobile.service'

/**
 * Canjear puntos en una cuenta UNA vez por llave: repetirla contesta el recibo guardado, no descuenta otra vez. La usan la caja (la llave
 * nace en el aparato) y el asistente (`redeem_loyalty_on_check`, hz:39ee10e9:D3: nace en la vista previa y va firmada en su confirmación).
 */
export async function canjearPuntosConLlave(p: {
  venueId: string
  actorId: string
  operation: HttpOperation
  manifest: Extract<HttpManifest, { action: 'redeemLoyaltyPoints' }>
  esperado?: OfertaEsperada
  /** Una razón para no canjear que sólo cuenta si esta llave todavía no canjeó (p. ej. el plan): el recibo de lo ya hecho va antes. */
  impedimento?: { status: number; code: string; message: string }
}): Promise<OperationReply> {
  const { venueId, actorId, operation, manifest } = p
  const { orderId, customerId } = manifest.refs
  const reply = await executeHttpOperation({ venueId, actorId, operation, manifest }, async tx => {
    if (p.impedimento) throw new DomainRejected(p.impedimento)
    // D39 r11 (Codex r10 #4): cualquier rechazo de negocio del canje (4xx: también el 409 de un cobro de la terminal en curso, de un
    // pedido en línea con tarjeta apartada o de una cuenta de tarjetas de regalo) queda como recibo REJECTED de esta llave: la caja lo
    // enseña como rechazo y el intento ya no puede aplicar después. La transacción se deshizo, así que el canje no entró.
    const r = await canjearComoRecibo(() =>
      redeemPointsToOrderInTransaction(tx, venueId, orderId, customerId, manifest.payload.points, actorId, undefined, p.esperado),
    )
    return {
      audit: { customerId, points: r.pointsToBurn, discountAmount: r.discountAmount },
      response: {
        status: 200,
        body: {
          success: true,
          data: { pointsRedeemed: r.pointsToBurn, discountAmount: r.discountAmount, newBalance: r.newBalance, order: r.totals },
        },
      },
      affectedRefs: [
        { kind: 'Order', id: orderId },
        { kind: 'Customer', id: customerId },
        { kind: 'OrderDiscount', id: r.row.id },
        { kind: 'LoyaltyTransaction', id: r.transaction.id },
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
    const data = reply.audit as Parameters<typeof logAction>[0]['data'] | undefined
    void logAction({ action: 'LOYALTY_POINTS_REDEEMED', entity: 'Order', entityId: orderId, staffId: actorId, venueId, data })
  }
  return reply
}

/** D39 r11: un rechazo de negocio (AppError 4xx) del canje con llave se vuelve recibo REJECTED (ver `executeHttpOperation`). */
async function canjearComoRecibo<T>(canjear: () => Promise<T>): Promise<T> {
  try {
    return await canjear()
  } catch (error) {
    if (error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500) {
      throw new DomainRejected({ status: error.statusCode, code: error.code ?? 'OPERATION_REJECTED', message: error.message })
    }
    throw error
  }
}
