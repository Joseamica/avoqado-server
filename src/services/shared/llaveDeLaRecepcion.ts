import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { ConflictError } from '../../errors/AppError'

/**
 * Número de envío de «Confirmar recepcion» en la tablet (hz:a66e7173:D1, familia 2a v11). Mismo patrón que
 * `llaveDelDescuentoDeMesa.ts`: la constancia vive en `IdempotencyRequest` (sin migración), se busca con la orden bloqueada y se
 * escribe en la MISMA transacción que la recepción. Con su propio `endpoint` y actor para que nunca se cruce con otras llaves.
 * La usan la tablet y `/receive-delivery` del panel (hz:b269897f:D1); el POST `/purchase-orders/:id/receive` NO lee la llave (Codex
 * r5 #6/#7): con «vi» su reintento choca solo, y sin «vi» se porta como `develop`. Sólo se guarda lo que ENTRÓ: un cruce («La orden
 * cambió») no deja constancia, porque el envío trae por renglón lo que vio (`quantityReceivedBefore`) y una copia atrasada vuelve a
 * chocar sola con la orden de hoy (dirección 1, como `changeFromQuantity` de Shopify). La firma NO lleva ese «vi»: el cliente lo
 * repite igual con la misma llave y un SERVIDOR anterior reconoce el mismo cuerpo (r4 #4).
 */
const VIGENCIA_MS = 365 * 24 * 60 * 60 * 1000
const ACTOR = 'pos-recepcion'
const endpoint = (poId: string) => `POST /mobile/purchase-orders/${poId}/receive`
const hash = (firma: string) => createHash('sha256').update(firma).digest('hex')

/** `Idempotency-Key` aceptable: de 1 a 128 caracteres, sin caracteres de control. */
export function numeroDeEnvioValido(llave: string): boolean {
  return llave.length >= 1 && llave.length <= 128 && ![...llave].some(c => c < ' ' || (c >= '\x7F' && c <= '\x9F'))
}

type PesadaDeLaFirma = { empaques?: unknown; bruto?: unknown; empaqueVacio?: unknown; nota?: unknown }

/**
 * Qué se mandó: pares renglón + cantidad (> 0), ordenados. La misma llave con otras cantidades es otro envío. Un renglón pesado
 * (hz:8c61d087:D1) suma sus pesadas en orden fijo de campos: la misma llave con otra nota u otra báscula es otro envío aunque entre lo
 * mismo (Codex r2 #5). Sin pesadas, la firma es la de siempre.
 */
export function firmaDeLaRecepcion(items: Array<{ itemId: string; receivedQuantity: number; pesadas?: PesadaDeLaFirma[] | null }>): string {
  return JSON.stringify(
    items
      .filter(i => typeof i.itemId === 'string' && i.itemId && i.receivedQuantity > 0)
      .map(i =>
        Array.isArray(i.pesadas) && i.pesadas.length
          ? [i.itemId, i.receivedQuantity, i.pesadas.map(p => [p?.empaques, p?.bruto, p?.empaqueVacio, p?.nota ?? null])]
          : [i.itemId, i.receivedQuantity],
      )
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  )
}

/**
 * Lo que vio quien capturó (`quantityReceivedBefore`, dirección 1 de hz:b269897f:D1): el «Ya recibidos» del renglón al capturar. Un
 * número ≥ 0 con a lo más 3 decimales EXACTOS (los de la columna), contados con Decimal. `null` o ausente = sin dato (se revisa antes).
 */
export function loQueVioEsValido(vio: unknown): vio is number {
  return typeof vio === 'number' && Number.isFinite(vio) && vio >= 0 && new Prisma.Decimal(vio).decimalPlaces() <= 3
}

export const MENSAJE_LO_QUE_VIO = 'Lo recibido que viste no es válido'

/** «La orden cambió»: otra recepción movió un renglón desde que este envío leyó la orden (hz:b269897f:D1). */
export const ordenCambio = () => new ConflictError('La orden cambió. Vuelve a abrirla.', 'RECEIVE_ORDER_CHANGED')

/**
 * Un renglón cerrado como «Dañado» o «No se tramitará» sin mercancía: el panel enseña su estado sin «Recibir» y la tablet no lo propone,
 * así que una recepción con «lo que vio» que lo trae lo capturó abierto antes de que otra persona lo cerrara (hz:b269897f:D1, Codex r14).
 */
export const renglonCerradoSinMercancia = (r: { receiveStatus: string; quantityReceived: Prisma.Decimal }) =>
  (r.receiveStatus === 'DAMAGED' || r.receiveStatus === 'NOT_PROCESSED') && r.quantityReceived.isZero()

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

/**
 * Guarda con su número que el envío entró, en la misma transacción que la recepción. Con pesadas, la constancia guarda también lo que se
 * pesó (cajas, báscula, nota y lo que entró): si el proceso cae antes de la bitácora, la evidencia de cuánto se aceptó de la nota no se
 * pierde (hz:8c61d087:D1, Codex r4 #10).
 */
export async function anotarRecepcionEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  poId: string,
  llave: string,
  firma: string,
  pesadas?: Prisma.InputJsonValue,
) {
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
      responseBody: pesadas ? { pesadas } : {},
      expiresAt: new Date(Date.now() + VIGENCIA_MS),
    },
  })
}
