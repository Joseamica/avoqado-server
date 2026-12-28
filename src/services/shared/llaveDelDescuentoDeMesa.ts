import { createHash } from 'crypto'
import { Prisma, type Discount } from '@prisma/client'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { aCentavos, aportacionCents, esFilaDeValeV7, leerReparto, seRecalculaComoPorcentajeDeCuenta } from './repartoDescuento'
import { filasDeLaOrden } from './repartoDescuentoTx'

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
/** hz:a3cf9914:D23: otra caja separó la cuenta mientras tanto: no se regala una parte en silencio. */
export const CORTESIA_EN_OTRA_CUENTA = 'Una parte de los productos de la cortesía pasó a otra cuenta. Revisa las dos antes de cobrar.'
/**
 * hz:a3cf9914:D23: de ese toque ya no queda nada por hacer. SÓLO lo contesta la cola con la lista de lo que veía la caja, con la cuenta
 * apartada, y es lo único que da por hecho sin escribir. Un «no» de la ruta en línea lleva otro código y se dice siempre.
 */
export const DESCUENTO_SIN_PENDIENTE = 'DESCUENTO_SIN_PENDIENTE'
export const nadaPendiente = () => new BadRequestError('No queda nada pendiente de ese descuento en la cuenta', DESCUENTO_SIN_PENDIENTE)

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
 * reenvío lo contesta su recibo (`aplicarDescuentoConRecibo`) y otro toque lo decide `exigirAlgoPendienteEnTx`.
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
 * Los renglones que veía la caja al dar una cortesía sin red (por su id del SERVIDOR o por la llave con que los envió), en la cuenta del
 * negocio donde estén hoy: si la separaron, algunos viven en otra. Los de una cuenta cancelada ya no cuentan.
 */
export const renglonesVistosEnTx = (tx: Prisma.TransactionClient, venueId: string, vistos: string[]) =>
  tx.orderItem.findMany({
    where: {
      creditPackId: null, // hz:433063d4:D18: un paquete nunca es cortesía
      order: { venueId, status: { notIn: ['CANCELLED', 'DELETED'] } },
      OR: [{ id: { in: vistos } }, { externalId: { in: vistos } }],
    },
    select: { id: true, orderId: true, total: true, discountAmount: true, orderPromotionId: true, isCortesia: true, cortesiaReason: true },
    take: 2_000, // la lista trae ≤ 500 y un `externalId` es único por cuenta
  })

/**
 * 🔴 hz:a3cf9914:D23 · la ÚNICA decisión de la cola sobre un toque que trae los renglones que veía su caja, con la cuenta y el descuento ya
 * apartados. El reenvío de un toque que SÍ entró no llega aquí: lo contesta su recibo. Regresa si hay que dar el descuento; si no, lanza:
 *  - `nadaPendiente()` ⇒ hecho: nada de lo que pedía se sigue debiendo, o esta rebaja ya les dio su tope a los productos que veía;
 *  - cualquier otro ⇒ «por revisar», con lo que la mesa tiene que mirar.
 * `noSePuede` = la cuenta ya no admite descuentos (cancelada, pagada o con un abono): se dice sólo si algo quedó pendiente.
 */
export async function exigirAlgoPendienteEnTx(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    orderId: string
    discount: Pick<Discount, 'id' | 'type' | 'maxDiscountAmount'>
    vistos: string[]
    noSePuede?: Error
  },
): Promise<void> {
  const { venueId, orderId, discount, vistos, noSePuede } = p
  // Las rebajas de ESTA cuenta y lo que cada una le puso a cada renglón. Fuera la marca de reporte de un cobro de vales V7. Una espejo no
  // suma: duplica el descuento propio del renglón, que `aportacionCents` ya restó.
  const filas = (await filasDeLaOrden(tx, orderId))
    .filter(f => !esFilaDeValeV7(f.reparto))
    .map(f => {
      const reparto = leerReparto(f.reparto)
      return { ...f, partes: reparto && !reparto.espejo ? reparto.renglones : {} }
    })
  const suyas = filas.filter(f => f.discountId === discount.id)

  if (discount.type !== 'COMP') {
    // Un % de cuenta en $0 sigue puesto y se recalcula solo; un fijo en $0 ya no rebaja: se dice, como siempre.
    if (suyas.some(f => aCentavos(f.amount) > 0 || seRecalculaComoPorcentajeDeCuenta(f))) throw nadaPendiente()
    if (suyas.length > 0) throw new BadRequestError('Ese descuento ya está aplicado a la cuenta')
    if (noSePuede) throw noSePuede
    return
  }

  const renglones = await renglonesVistosEnTx(tx, venueId, vistos)
  if (renglones.length === 0) throw noSePuede ?? new BadRequestError('Los productos de la cortesía ya no están en la cuenta')
  const tope = discount.maxDiscountAmount
  const dado = suyas.reduce((suma, f) => suma + renglones.reduce((s, r) => s + (f.partes[r.id] ?? 0), 0), 0)
  if (tope != null && dado >= aCentavos(tope)) throw nadaPendiente()
  // Lo que pasó a otra cuenta no se mide allá (Codex r6 #1): si no es cortesía, la mesa revisa las dos.
  if (renglones.some(r => r.orderId !== orderId && aportacionCents(r) > 0)) throw new BadRequestError(CORTESIA_EN_OTRA_CUENTA)
  const aqui = renglones.filter(r => r.orderId === orderId)
  const seDebe = aqui.some(r => aportacionCents(r) > filas.reduce((suma, f) => suma + (f.partes[r.id] ?? 0), 0))
  // Va una rebaja de ese descuento por cuenta, como en línea.
  if (seDebe && suyas.length > 0) throw new BadRequestError(CORTESIA_NO_CUBRE_LO_VISTO)
  // Sin tope y sin deberse nada, todavía marca los platillos que hoy cubre otro descuento, como en línea: si lo quitan, siguen regalados.
  // Uno de $0 no cuenta: gastaría un uso para regalar nada.
  const marcaAlgo = tope == null && suyas.length === 0 && !noSePuede && aqui.some(r => !r.isCortesia && aCentavos(r.total) > 0)
  if (!seDebe && !marcaAlgo) throw nadaPendiente()
  if (noSePuede) throw noSePuede
}
