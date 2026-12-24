import type { Prisma } from '@prisma/client'
import type AppError from '@/errors/AppError'
import { ConflictError } from '@/errors/AppError'
import { decisionDePrecio, errorDeLaDecision, final, rejectionKey } from '../order.service'

/**
 * Pedir sin caja prendida (§3.3, Codex r9–r13): lo que OTROS caminos ya decidieron sobre una llave. Bajo `lockKey` (lo toma quien
 * llama) y DESPUÉS de que el camino corrió su propia réplica de hoy (el borrador, con sus dos huellas).
 *
 * Codex r13 R13-03: con el interruptor apagado, el contrato de hoy entre CUENTA (pagar en caja «ahora») y BORRADOR (tarjeta) no cambia.
 * A esos dos sólo se les agrega «¿un guardado ya tiene esta llave?». El GUARDADO, que es nuevo, lee todo: la cuenta, el borrador, la
 * decisión de precio y los rechazos guardados bajo `anon:<llave>` y bajo la clienta de la sesión. Misma huella válida → el mismo
 * rechazo; otra huella → conflicto. El 401 del teléfono no es definitivo para otra solicitud (el reenvío ya verificado): sólo repite.
 */
export async function decisionDeLaLlave(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    idempotencyKey: string
    camino: 'CUENTA' | 'BORRADOR' | 'GUARDADO'
    customerId: string | null
    /** Las huellas válidas de ESTA solicitud (sólo las usa el guardado). */
    huellas?: string[]
  },
): Promise<null | { error: AppError }> {
  const { venueId, idempotencyKey } = p
  const llave = { venueId_idempotencyKey: { venueId, idempotencyKey } }
  const conflicto = () => ({
    error: final(new ConflictError('Esa llave ya se usó para otro pedido. Vuelve a armar tu pedido.', 'IDEMPOTENCY_KEY_CONFLICT')),
  })
  if (p.camino !== 'GUARDADO') {
    if (await tx.onlineOrderGuardado.findUnique({ where: llave, select: { id: true } })) return conflicto()
    // Codex C4: el `MODALIDAD_CAMBIO` final de un guardado, y los `SALIDA_*` de uno para la salida (hz:a5bfc2b4:D1), viven en la fila de
    // rechazo de la llave. La cuenta ya la lee (es su misma fila); el borrador, sólo esos códigos: los demás rechazos de la cuenta de hoy
    // siguen sin tocarlo.
    if (p.camino === 'BORRADOR') {
      for (const where of [
        rejectionKey(venueId, null, idempotencyKey),
        ...(p.customerId ? [rejectionKey(venueId, p.customerId, idempotencyKey)] : []),
      ]) {
        const fila = await tx.idempotencyRequest.findUnique({
          where: { organizationId_actorStaffId_endpoint_idempotencyKey: where },
          select: { responseBody: true },
        })
        const code = (fila?.responseBody as { code?: string } | null)?.code
        if (code === 'MODALIDAD_CAMBIO' || code?.startsWith('SALIDA_')) return conflicto()
      }
    }
    return null
  }
  const externalId = `web:${idempotencyKey}`
  if (await tx.order.findUnique({ where: { venueId_externalId: { venueId, externalId } }, select: { id: true } })) return conflicto()
  if (await tx.onlineOrderCharge.findUnique({ where: llave, select: { id: true } })) return conflicto()
  const huellas = p.huellas ?? []
  const filas = [
    decisionDePrecio(venueId, idempotencyKey),
    rejectionKey(venueId, null, idempotencyKey),
    ...(p.customerId ? [rejectionKey(venueId, p.customerId, idempotencyKey)] : []),
  ]
  for (const where of filas) {
    const fila = await tx.idempotencyRequest.findUnique({ where: { organizationId_actorStaffId_endpoint_idempotencyKey: where } })
    if (!fila) continue
    if (huellas.includes(fila.requestHash)) return { error: errorDeLaDecision(fila) }
    if (fila.responseStatus === 401) continue
    return conflicto()
  }
  return null
}
