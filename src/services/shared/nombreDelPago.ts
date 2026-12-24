// src/services/shared/nombreDelPago.ts
import { DeliveryProvider } from '@prisma/client'
import { deliveryTenderLabel } from '../delivery-channels/core/deliveryTenderLabels'

type PagoConNombre = { method: string; tenderLabel?: string | null; externalSource?: string | null }

/**
 * El nombre de un `OTHER` guardado sin `tenderLabel`, por de dónde vino: la tarjeta de otra terminal (el texto de su botón en el POS) y lo
 * que el cliente pagó dentro de una app de pedidos (hz:9509ef76:D4; la entrada guarda sólo su código).
 */
function nombreDeLaFuente(fuente: string | null | undefined): string | null {
  if (fuente === 'Tarjeta (terminal externa)') return 'Tarjeta (otra terminal)'
  const app = Object.values(DeliveryProvider).find(p => p === fuente)
  return app ? deliveryTenderLabel(app) : null
}

/**
 * hz:89bb2e77:D1: cómo se llama la forma de pago en el ticket del cliente. Manda el nombre del catálogo; sin él, el de su fuente. Cualquier
 * otro `externalSource` es texto interno («Conciliación turno noche», `DASHBOARD_MANUAL`) y no va al papel (Codex r6 #2).
 */
export const nombreDelPago = (p: PagoConNombre): string | null =>
  p.tenderLabel?.trim() || (p.method === 'OTHER' ? nombreDeLaFuente(p.externalSource) : null)

/**
 * hz:86fd7984:D1: el nombre que congela el recibo digital, o nada. Sólo cuando el método es `OTHER`, que por sí solo no le dice nada al
 * cliente; los demás ya tienen su nombre traducido y la máquina de efectivo (`CASH` · «Efectivo · máquina») sigue diciendo «Efectivo».
 * Lo usan los dos generadores del recibo, para que `dataSnapshot.payment` tenga UN solo contrato, y `list_payments` del MCP.
 */
export function nombreEnElRecibo(p: PagoConNombre): { tenderLabel?: string } {
  const nombre = p.method === 'OTHER' ? nombreDelPago(p) : null
  return nombre ? { tenderLabel: nombre } : {}
}

/** A cuántos meses sin intereses se cobró la tarjeta (`processorData.installments`, sellado al registrar el cobro); `{}` si fue de contado. */
export function mesesEnElRecibo(processorData: unknown): { installments?: number } {
  const meses = (processorData as { installments?: unknown } | null | undefined)?.installments
  return Number.isInteger(meses) && (meses as number) > 1 ? { installments: meses as number } : {}
}
