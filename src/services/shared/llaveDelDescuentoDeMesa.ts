import { createHash } from 'crypto'
import type { Prisma } from '@prisma/client'
import { ConflictError } from '../../errors/AppError'

/**
 * Encargo 7133e3 (hz:0555ee15:D2): llave por envío del DESCUENTO MANUAL de una cuenta de MESAS (POS de ANDROID y WINDOWS).
 *
 * El POS crea la llave al tocar «Aplicar» y la repite en todo lo que nace de ese toque: el reintento del transporte, el reenvío
 * con el PIN del gerente y, si la red falló, el intent `APPLY_DISCOUNT` de la cola. Si la respuesta se perdió pero la fila SÍ se
 * creó, el siguiente envío con la misma llave contesta la fila que ya existe y no crea otra (la trampa D21 de la TPV, que aquí no se
 * repite). Un descuento del catálogo no la necesita: el servicio ya rechaza el mismo `discountId` dos veces en la cuenta, con el
 * código [DESCUENTO_YA_APLICADO], y la cola contesta ese rechazo como ACKED (hz:6d7988af:D3: el POST entró, la respuesta se perdió y el
 * reenvío daba una falsa «operación por revisar»). En línea sigue el 400.
 *
 * La constancia vive en `IdempotencyRequest` (tabla genérica que ya existe: sin migración), escrita en la MISMA transacción que la
 * fila y buscada CON el candado de la cuenta tomado: dos envíos simultáneos se ordenan y el segundo ve la del primero (el índice
 * único es el respaldo). Sobrevive a que alguien quite la rebaja después. Mismo patrón que la TPV (SERVIDOR #508, D21), con su
 * propio `endpoint` y `actorStaffId` para que las dos llaves nunca se crucen; quien suba el replay puede ser otra sesión del mismo
 * aparato, por eso la persona no entra en la llave.
 */

/** El rechazo «Ese descuento ya está aplicado a la cuenta» (catálogo): la cola lo toma como hecho (hz:6d7988af:D3). */
export const DESCUENTO_YA_APLICADO = 'DESCUENTO_YA_APLICADO'

/**
 * Un año (Codex r1 #3 y r2 #3): la cola sin red de una mesa puede subir días o semanas después, y una constancia vencida volvería a
 * aplicar el descuento que sí aterrizó. Una cuenta de mesa abierta no vive un año; mientras la constancia exista, la misma llave nunca
 * crea otra fila.
 */
export const VIGENCIA_DE_LA_LLAVE_MS = 365 * 24 * 60 * 60 * 1000
const ACTOR = 'pos-mesas'
const endpointDeLaLlave = (orderId: string) => `POST /mobile/orders/${orderId}/discounts/manual`
const hashDeLaFirma = (firma: string) => createHash('sha256').update(firma).digest('hex')

export interface DescuentoManualDeMesa {
  type: 'PERCENTAGE' | 'FIXED_AMOUNT'
  /** % (0 < v ≤ 100) o pesos (> 0), como lo tecleó la caja. */
  value: number
  /** «Descuento manual» si la caja no le puso nombre. */
  name: string
  /** La llave del envío (uuid del POS). */
  llave: string
}

/** Qué descuento era: la misma llave con otro descuento (o con otro motivo) es otro envío y se rechaza. */
export function firmaDelManual(m: DescuentoManualDeMesa, motivo: { reason?: string | null; reasonComment?: string | null }): string {
  return JSON.stringify(['manual', m.type, m.value, m.name, motivo.reason ?? null, motivo.reasonComment ?? null])
}

async function organizacionDelNegocio(tx: Prisma.TransactionClient, venueId: string): Promise<string | null> {
  return (await tx.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } }))?.organizationId ?? null
}

export interface EnvioYaHecho {
  orderDiscountId: string
  name: string
  amount: number
}

/**
 * El envío que ya se hizo con esta llave en esta cuenta, o null. Una constancia vencida se borra y el envío se atiende como nuevo.
 * Misma llave con otra firma ⇒ 409 (nunca se aplica otro descuento con la llave de uno anterior).
 */
export async function envioYaHechoEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  llave: string,
  firma: string,
): Promise<EnvioYaHecho | null> {
  const organizationId = await organizacionDelNegocio(tx, venueId)
  if (!organizationId) return null
  const previa = await tx.idempotencyRequest.findUnique({
    where: {
      organizationId_actorStaffId_endpoint_idempotencyKey: {
        organizationId,
        actorStaffId: ACTOR,
        endpoint: endpointDeLaLlave(orderId),
        idempotencyKey: llave,
      },
    },
  })
  if (!previa) return null
  if (previa.expiresAt.getTime() <= Date.now()) {
    await tx.idempotencyRequest.delete({ where: { id: previa.id } })
    return null
  }
  if (previa.requestHash !== hashDeLaFirma(firma)) {
    throw new ConflictError('Esa llave ya se usó para otro descuento de esta cuenta.', 'DISCOUNT_KEY_REUSED')
  }
  const r = (previa.responseBody ?? {}) as { orderDiscountId?: string; name?: string; amount?: number }
  return { orderDiscountId: String(r.orderDiscountId ?? ''), name: String(r.name ?? ''), amount: Number(r.amount ?? 0) }
}

/** Deja la constancia del envío en la MISMA transacción que creó la fila. */
export async function anotarEnvioEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  llave: string,
  firma: string,
  hecho: EnvioYaHecho,
): Promise<void> {
  const organizationId = await organizacionDelNegocio(tx, venueId)
  if (!organizationId) return
  await tx.idempotencyRequest.create({
    data: {
      organizationId,
      actorStaffId: ACTOR,
      endpoint: endpointDeLaLlave(orderId),
      idempotencyKey: llave,
      requestHash: hashDeLaFirma(firma),
      responseStatus: 200,
      responseBody: { orderDiscountId: hecho.orderDiscountId, name: hecho.name, amount: hecho.amount },
      expiresAt: new Date(Date.now() + VIGENCIA_DE_LA_LLAVE_MS),
    },
  })
}

/**
 * D13-B (Codex de publicación r8 #1): la cortesía del catálogo SIN tope regala los platillos y no deja fila de descuento, así que el
 * «ya está» de la cola no tenía qué encontrar. Si el POST entró y se perdió la respuesta, el reenvío de `APPLY_DISCOUNT` salía
 * REJECTED («La cuenta no tiene artículos por dar de cortesía») y trababa «Pagar», o regalaba la ronda que otra caja agregó y gastaba
 * otro uso. Esta constancia (una por descuento y cuenta, en la misma tabla y con el mismo actor que la llave del manual) dice que esa
 * cortesía ya regaló esta cuenta; la cola la lee y contesta «ya está» (ACKED).
 *
 * 🔴 Límite aceptado: ningún POS manda una llave por toque en el POST de un descuento del catálogo (ANDROID y WINDOWS 2.25.58 a
 * `develop`, TPV, iOS); el intent de la cola nace DESPUÉS del intento en línea. Por eso la constancia es por descuento + cuenta: si el
 * GERENTE da la misma cortesía sin tope dos veces en una cuenta (llega una ronda en medio) y la SEGUNDA vez no hay red, ese segundo
 * toque sale ACKED sin regalar la ronda nueva; la ronda se ve cobrada en la cuenta y se puede volver a dar con red. Extremadamente raro
 * (estimado: la misma cortesía sin tope dos veces en una cuenta y la segunda justo sin red); el mismo límite que tenía la fila de
 * descuento antes de #857. Lo cierra el recibo por toque (hz:a3cf9914:D23).
 */
// 🔴 `customerPortal.public.service.ts` (`cteDeDescuentos`) arma este mismo texto en SQL: si cambia aquí, cambia allá.
export const endpointDeLaCortesiaDeMesa = (discountId: string) => `POST /mobile/discounts/${discountId}/cortesia-de-mesa`
/** Con este actor y `endpointDeLaCortesiaDeMesa`, los conteos por clienta reconocen la constancia (cuentan CUENTAS, no filas). */
export const ACTOR_DE_LA_CORTESIA = ACTOR

/**
 * La llave de la constancia. Codex r10 #3: su espacio es el NEGOCIO (`venueId` en la columna `organizationId`, que esta tabla usa
 * como espacio de nombres y no tiene llave foránea), no la organización: el SUPERADMIN puede trasladar una sucursal a otra
 * organización y la constancia dejaría de verse. Nunca choca con la llave del manual (otro texto de `endpoint`).
 */
const llaveDeLaCortesia = (venueId: string, orderId: string, discountId: string) => ({
  organizationId: venueId,
  actorStaffId: ACTOR,
  endpoint: endpointDeLaCortesiaDeMesa(discountId),
  idempotencyKey: orderId,
})

/**
 * ¿El reenvío de la cola de este descuento es el de una cortesía sin tope que YA regaló esta cuenta? Sí, si hay constancia vigente y
 * el descuento sigue siendo una cortesía sin tope o ya no existe (Codex r10 #1: el DUEÑO lo borró después; el reenvío sale «ya
 * está», no «Descuento no encontrado»). Codex r10 #2: si el DUEÑO lo cambió a %, fijo o con tope, la constancia no cuenta: un toque
 * nuevo de ese descuento se aplica como hoy. El reenvío del toque viejo hecho justo en esa ventana se aplica con la regla nueva o se
 * rechaza visible (extremadamente raro, estimado: editar el tipo entre la respuesta perdida y el reenvío).
 */
export async function cortesiaYaDadaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  discountId: string,
): Promise<boolean> {
  const previa = await tx.idempotencyRequest.findUnique({
    where: { organizationId_actorStaffId_endpoint_idempotencyKey: llaveDeLaCortesia(venueId, orderId, discountId) },
    select: { expiresAt: true },
  })
  if (!previa || previa.expiresAt.getTime() <= Date.now()) return false
  const ahora = await tx.discount.findFirst({ where: { id: discountId, venueId }, select: { type: true, maxDiscountAmount: true } })
  return !ahora || (ahora.type === 'COMP' && ahora.maxDiscountAmount == null)
}

/**
 * Deja la constancia en la MISMA transacción que regala. Una segunda cortesía EN LÍNEA de la misma cuenta (regala lo nuevo, como
 * dejó #857) sólo renueva la vigencia: nunca truena con la llave única.
 */
export async function anotarCortesiaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  discountId: string,
): Promise<void> {
  const llave = llaveDeLaCortesia(venueId, orderId, discountId)
  const expiresAt = new Date(Date.now() + VIGENCIA_DE_LA_LLAVE_MS)
  await tx.idempotencyRequest.upsert({
    where: { organizationId_actorStaffId_endpoint_idempotencyKey: llave },
    create: {
      ...llave,
      requestHash: hashDeLaFirma(JSON.stringify(['cortesia', discountId])),
      responseStatus: 200,
      responseBody: { discountId, orderId },
      expiresAt,
    },
    update: { expiresAt },
  })
}

/**
 * Codex r10 #4: «Fusionar cuentas» lleva los platillos regalados al destino y deja el origen `CANCELLED`, que los conteos por clienta
 * no cuentan. Las constancias del origen pasan al destino (si el destino ya tiene la suya del mismo descuento, la del origen se borra:
 * una cuenta, un uso). Corre en la transacción de la fusión, con las dos cuentas apartadas.
 */
export async function moverCortesiasDeMesaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  deOrderId: string,
  aOrderId: string,
): Promise<void> {
  const delOrigen = await tx.idempotencyRequest.findMany({
    where: {
      organizationId: venueId,
      actorStaffId: ACTOR,
      idempotencyKey: deOrderId,
      endpoint: { startsWith: 'POST /mobile/discounts/', endsWith: '/cortesia-de-mesa' },
    },
    select: { id: true, endpoint: true },
    take: 100, // una cuenta con más de 100 cortesías distintas del catálogo no existe; las que sobren quedan en el origen
  })
  for (const c of delOrigen) {
    const yaEnDestino = await tx.idempotencyRequest.findUnique({
      where: {
        organizationId_actorStaffId_endpoint_idempotencyKey: {
          organizationId: venueId,
          actorStaffId: ACTOR,
          endpoint: c.endpoint,
          idempotencyKey: aOrderId,
        },
      },
      select: { id: true },
    })
    if (yaEnDestino) await tx.idempotencyRequest.delete({ where: { id: c.id } })
    else await tx.idempotencyRequest.update({ where: { id: c.id }, data: { idempotencyKey: aOrderId } })
  }
}
