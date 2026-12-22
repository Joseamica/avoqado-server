import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { ConflictError } from '../../errors/AppError'
import { aCentavos, aportacionCents } from './repartoDescuento'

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

/** hz:a3cf9914:D23: lo que lee quien revisa una cortesía sin red que chocó con otra igual y dejó algo de lo que veía sin regalar. */
export const CORTESIA_NO_CUBRE_LO_VISTO =
  'Esa cortesía ya estaba en la cuenta y no cubre todo lo que veías. Revisa la cuenta antes de cobrar.'
/** hz:a3cf9914:D23: ese descuento no se puso (al tocarlo no había nada que rebajar, o ya lo quitaron) y hoy sí rebajaría algo. */
export const DESCUENTO_NO_QUEDO = 'Ese descuento no quedó en la cuenta. Si todavía va, ponlo otra vez antes de cobrar.'
/** hz:a3cf9914:D23: otra caja separó la cuenta mientras tanto: no se regala una parte en silencio. */
export const CORTESIA_EN_OTRA_CUENTA = 'Una parte de los productos de la cortesía pasó a otra cuenta. Revisa las dos antes de cobrar.'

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
 * 🔴 Es la salida de las apps SIN llave por toque (ANDROID y WINDOWS hasta la versión que manda `baseItemIds`, TPV, iOS): con ellas un
 * reenvío y otro toque se ven iguales. Límite aceptado para ellas: si la misma cortesía sin tope se da dos veces en una cuenta (llega una
 * ronda en medio) y la SEGUNDA vez no hay red, ese toque sale ACKED sin regalar la ronda; se ve cobrada en la cuenta y se puede volver a
 * dar con red. La app que manda la lista de lo que veía (hz:a3cf9914:D15) manda también la llave de su toque (hz:a3cf9914:D23): el
 * reenvío lo contesta su recibo (`aplicarDescuentoConRecibo`) y otro toque lo decide `coberturaDeLaCortesiaEnTx`.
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
 * el descuento sigue siendo una cortesía sin tope (si lo borraron, «Descuento no encontrado» como antes: Codex r12 #1). Codex r10 #2: si el DUEÑO lo cambió a %, fijo o con tope, la constancia no cuenta: un toque
 * nuevo de ese descuento se aplica como hoy. El reenvío del toque viejo hecho justo en esa ventana se aplica con la regla nueva o se
 * rechaza visible (extremadamente raro, estimado: editar el tipo entre la respuesta perdida y el reenvío).
 */
export async function cortesiaYaDadaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  discountId: string,
): Promise<boolean> {
  // Primero el tipo de hoy (una lectura por id): un % o un fijo ni siquiera busca constancia. Codex r12 #1: un descuento BORRADO
  // tampoco cuenta: no se sabe si el toque encolado era la cortesía o lo que el DUEÑO puso después; mejor «por revisar» (visible)
  // que un «ya está» falso que cobra la ronda completa.
  const ahora = await tx.discount.findFirst({ where: { id: discountId, venueId }, select: { type: true, maxDiscountAmount: true } })
  if (!ahora || !(ahora.type === 'COMP' && ahora.maxDiscountAmount == null)) return false
  const previa = await tx.idempotencyRequest.findUnique({
    where: { organizationId_actorStaffId_endpoint_idempotencyKey: llaveDeLaCortesia(venueId, orderId, discountId) },
    select: { expiresAt: true },
  })
  return previa != null && previa.expiresAt.getTime() > Date.now()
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
 * hz:a3cf9914:D23 · un toque de cortesía (con o sin tope) que trae los renglones que veía su caja: ¿algo de eso se sigue debiendo? Con la
 * lista, ésta es la ÚNICA pieza que dice «ya está» (Codex r4 #1, #3 y #4, r5 #1, #3 y #4: la constancia, un rechazo guardado o el tope
 * gastado lo decían sin mirarlo). Un reenvío cuyo toque SÍ entró no llega aquí: lo contesta su recibo.
 *  - `null`: no aplica (sin lista, o el descuento de hoy no es una cortesía): decide lo de siempre.
 *  - `YA_ESTA`: no se debe nada y esta cortesía ya está puesta (o todo es cortesía), o su rebaja ya llegó a su tope.
 *  - `NADA_SE_DEBE`: no se debe nada, pero por otro descuento. Sin tope, la cortesía todavía marca los platillos.
 *  - `YA_NO_ESTAN`: ninguno de esos renglones sigue en una cuenta viva.
 *  - `FALTA`: se debe algo y ese descuento no tiene rebaja en la cuenta: se da.
 *  - `FALTA_CON_REBAJA`: se debe algo y ya hay una rebaja de ese descuento (va una por cuenta) que no lo cubre.
 *  - `EN_OTRA_CUENTA`: se debe algo en otra cuenta (la separaron o la juntaron). Un paquete nunca es cortesía (hz:433063d4:D18).
 */
export async function coberturaDeLaCortesiaEnTx(
  tx: Prisma.TransactionClient,
  p: { venueId: string; orderId: string; discountId: string; vistos?: string[] },
): Promise<null | 'YA_ESTA' | 'NADA_SE_DEBE' | 'YA_NO_ESTAN' | 'FALTA' | 'FALTA_CON_REBAJA' | 'EN_OTRA_CUENTA'> {
  const { venueId, orderId, discountId, vistos } = p
  if (!vistos) return null
  const hoy = await tx.discount.findFirst({ where: { id: discountId, venueId }, select: { type: true, maxDiscountAmount: true } })
  if (hoy?.type !== 'COMP') return null

  const renglones = await tx.orderItem.findMany({
    where: {
      creditPackId: null,
      order: { venueId, status: { notIn: ['CANCELLED', 'DELETED'] } },
      OR: [{ id: { in: vistos } }, { externalId: { in: vistos } }],
    },
    select: { id: true, orderId: true, total: true, discountAmount: true, orderPromotionId: true, isCortesia: true },
    take: 2_000, // la lista trae ≤ 500 y un `externalId` es único por cuenta
  })
  if (renglones.length === 0) return 'YA_NO_ESTAN'
  const seDeben = renglones.filter(r => aportacionCents(r) > 0)
  if (seDeben.length === 0) return renglones.some(r => r.isCortesia) ? 'YA_ESTA' : 'NADA_SE_DEBE'

  // Lo que cada fila le rebaja a cada renglón, en su cuenta de hoy. Fuera la marca de reporte de un cobro de vales V7 (como
  // `descuentoYaRebaja`) y las espejo: duplican el descuento propio del renglón, que `aportacionCents` ya restó.
  const cuentas = [...new Set([orderId, ...seDeben.map(r => r.orderId)])]
  const filas = await tx.$queryRaw<
    { orderId: string; discountId: string | null; amount: Prisma.Decimal; renglones: Record<string, number> | null }[]
  >`
    SELECT "orderId", "discountId", amount, reparto->'renglones' AS renglones FROM "OrderDiscount"
    WHERE "orderId" IN (${Prisma.join(cuentas)})
      AND (reparto IS NULL OR NOT (reparto @> '{"deValeV7": true}'::jsonb OR reparto @> '{"espejo": true}'::jsonb))`
  const delRenglon = (id: string) => filas.reduce((suma, f) => suma + Number(f.renglones?.[id] ?? 0), 0)
  const rebajas = filas.filter(f => f.discountId === discountId)
  const faltan = seDeben.filter(r => delRenglon(r.id) < aportacionCents(r))
  const enOtra = faltan.some(r => r.orderId !== orderId)
  // El tope ya gastado: en esta cuenta, el importe de su rebaja (una por cuenta, como en línea); de otra cuenta, o si lo que falta está
  // en otra, sólo lo que le dio a lo que esta caja veía (allá pudo gastarse en otra cosa).
  const aLoVisto = (f: (typeof filas)[number]) => seDeben.reduce((suma, r) => suma + Number(f.renglones?.[r.id] ?? 0), 0)
  const dado = rebajas.reduce((suma, f) => suma + (f.orderId === orderId && !enOtra ? aCentavos(f.amount) : aLoVisto(f)), 0)
  if (hoy.maxDiscountAmount != null && dado > 0 && dado >= aCentavos(hoy.maxDiscountAmount)) return 'YA_ESTA'
  // Codex r5 #4: su rebaja cuenta aunque hoy valga $0 (un fijo cubre todo): si quitan el otro, vuelve.
  if (faltan.length === 0) return rebajas.length > 0 ? 'YA_ESTA' : 'NADA_SE_DEBE'
  if (enOtra) return 'EN_OTRA_CUENTA'
  return rebajas.some(f => f.orderId === orderId) ? 'FALTA_CON_REBAJA' : 'FALTA'
}

/** Lo que la mesa lee cuando su cortesía NO quedó completa, o null si la cobertura no lo impide. */
export const avisoDeLaCobertura = (cobertura: Awaited<ReturnType<typeof coberturaDeLaCortesiaEnTx>>): string | null =>
  cobertura === 'FALTA_CON_REBAJA' ? CORTESIA_NO_CUBRE_LO_VISTO : cobertura === 'EN_OTRA_CUENTA' ? CORTESIA_EN_OTRA_CUENTA : null
