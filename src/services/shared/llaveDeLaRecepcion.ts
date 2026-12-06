import { createHash } from 'crypto'
import type { Prisma } from '@prisma/client'
import { ConflictError } from '../../errors/AppError'

/**
 * Número de envío de «Confirmar recepcion» en la tablet (hz:a66e7173:D1, familia 2a v11). Mismo patrón que
 * `llaveDelDescuentoDeMesa.ts`: la constancia vive en `IdempotencyRequest` (sin migración), se busca con la orden bloqueada y se
 * escribe en la MISMA transacción que la recepción. Con su propio `endpoint` y actor para que nunca se cruce con otras llaves.
 * El POST `/purchase-orders/:id/receive` del panel (API y asistente) usa la misma constancia (hz:b269897f:D1): la misma entrega
 * con la misma llave entra una sola vez, venga por donde venga.
 */
const VIGENCIA_MS = 365 * 24 * 60 * 60 * 1000
const ACTOR = 'pos-recepcion'
const endpoint = (poId: string) => `POST /mobile/purchase-orders/${poId}/receive`
const hash = (firma: string) => createHash('sha256').update(firma).digest('hex')

/** `Idempotency-Key` aceptable: de 1 a 128 caracteres, sin caracteres de control. */
export function numeroDeEnvioValido(llave: string): boolean {
  return llave.length >= 1 && llave.length <= 128 && ![...llave].some(c => c < ' ' || (c >= '\x7F' && c <= '\x9F'))
}

/** Qué se mandó: pares renglón + cantidad (> 0), ordenados. La misma llave con otras cantidades es otro envío. */
export function firmaDeLaRecepcion(items: Array<{ itemId: string; receivedQuantity: number }>): string {
  return JSON.stringify(
    items
      .filter(i => typeof i.itemId === 'string' && i.itemId && i.receivedQuantity > 0)
      .map(i => [i.itemId, i.receivedQuantity])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  )
}

async function organizacion(tx: Prisma.TransactionClient, venueId: string) {
  return (await tx.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } }))?.organizationId ?? null
}

/** true si ese envío ya entró. Misma llave con otra firma ⇒ 409 `RECEIVE_KEY_REUSED`. Una constancia vencida se borra. */
export async function recepcionYaHechaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  poId: string,
  llave: string,
  firma: string,
): Promise<boolean> {
  const organizationId = await organizacion(tx, venueId)
  if (!organizationId) return false
  const previa = await tx.idempotencyRequest.findUnique({
    where: {
      organizationId_actorStaffId_endpoint_idempotencyKey: {
        organizationId,
        actorStaffId: ACTOR,
        endpoint: endpoint(poId),
        idempotencyKey: llave,
      },
    },
  })
  if (!previa) return false
  if (previa.expiresAt.getTime() <= Date.now()) {
    await tx.idempotencyRequest.delete({ where: { id: previa.id } })
    return false
  }
  if (previa.requestHash !== hash(firma)) {
    throw new ConflictError('Ese envío ya había entrado con otras cantidades. Revisa «Ya recibidos».', 'RECEIVE_KEY_REUSED')
  }
  return true
}

export async function anotarRecepcionEnTx(tx: Prisma.TransactionClient, venueId: string, poId: string, llave: string, firma: string) {
  const organizationId = await organizacion(tx, venueId)
  if (!organizationId) return
  await tx.idempotencyRequest.create({
    data: {
      organizationId,
      actorStaffId: ACTOR,
      endpoint: endpoint(poId),
      idempotencyKey: llave,
      requestHash: hash(firma),
      responseStatus: 200,
      responseBody: {},
      expiresAt: new Date(Date.now() + VIGENCIA_MS),
    },
  })
}
