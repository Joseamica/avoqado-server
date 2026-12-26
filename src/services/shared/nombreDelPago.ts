// src/services/shared/nombreDelPago.ts
import { DeliveryProvider, type Prisma } from '@prisma/client'
import { deliveryTenderLabel } from '../delivery-channels/core/deliveryTenderLabels'
import { sqlOrigenEconomico } from '../exchanges/exchangeMarks'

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

const SE_LLAMAN_SOLOS = ['CASH', 'CREDIT_CARD', 'DEBIT_CARD']

/**
 * hz:801a9cf9:D6: el reembolso de un pedido de app, o de la tarjeta de otra terminal, decía «Otro»: su fila no guarda de dónde vino el
 * cobro. Regresa los mismos pagos y, sólo a los reembolsos sin nombre, les pone el del cobro de donde SALIÓ su dinero (la raíz, si devuelve
 * algo pagado con el crédito de un cambio) o, si tampoco lo dice (el contracargo de la app no guarda cuál fue), el de su forma de pago.
 * También su `externalSource`, para que el turno los reste del mismo renglón (hz:801a9cf9:D9). Efectivo y tarjeta no: ya se llaman solos.
 * Pásalos por aquí antes de `nombreDelPago` o `nombreEnElRecibo`.
 *
 * Se LEE en vez de escribirse en la fila: así también sale en los reembolsos viejos. El cobro presta su nombre sólo si el dinero regresó
 * por el MISMO medio (mismo método y misma forma de pago). Una consulta, acotada por los pagos que recibe.
 */
export async function conNombreDelCobro<T extends PagoConNombre & { id: string; type: string | null }>(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  venueId: string,
  pagos: T[],
): Promise<T[]> {
  const sinNombre = pagos.filter(p => p.type === 'REFUND' && !SE_LLAMAN_SOLOS.includes(p.method) && !nombreDelPago(p)).map(p => p.id)
  if (sinNombre.length === 0) return pagos
  const filas = await db.$queryRaw<{ id: string; tenderLabel: string | null; externalSource: string | null; formaDePago: string | null }[]>`
    SELECT r.id, o."tenderLabel", o."externalSource", t.name AS "formaDePago"
    FROM "Payment" r
    LEFT JOIN "Payment" o ON o.id = ${sqlOrigenEconomico('r')} AND o."venueId" = r."venueId"
      AND o.method = r.method AND o."tenderTypeId" IS NOT DISTINCT FROM r."tenderTypeId"
    LEFT JOIN "VenueTenderType" t ON t.id = r."tenderTypeId" AND t."venueId" = r."venueId"
    WHERE r."venueId" = ${venueId} AND r.id = ANY(${sinNombre}::text[])`
  const cobros = new Map(filas.map(f => [f.id, f]))
  return pagos.map(p => {
    const cobro = cobros.get(p.id)
    if (!cobro) return p
    return {
      ...p,
      tenderLabel: nombreDelPago({ ...cobro, method: p.method }) ?? cobro.formaDePago ?? p.tenderLabel,
      ...(cobro.externalSource ? { externalSource: cobro.externalSource } : {}),
    }
  })
}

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
