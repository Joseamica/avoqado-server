/**
 * Cada correo de una orden de compra al proveedor es UNA fila (`PurchaseOrderEmail`, hz:99a60f18:D1). La escriben los tres que mandan
 * (la tablet, el MCP y el alta del panel), existe ANTES de llamar a Resend y su id es la llave con la que Resend nunca manda dos veces
 * el mismo. Antes el envío se deducía de la bitácora en cada lectura y de ahí salían los correos dobles (Codex r16 y r17; dirección de
 * Astra, 15-dic). `ActivityLog` queda sólo como rastro.
 *
 * Todo se escribe con la orden bloqueada y cada cambio sube `revision`, un solo contador por orden:
 * - quien confirma regresa la revisión que vio: el envío que se confirmó después de eso (`confirmedRevision`) es EL MISMO que está
 *   pidiendo (`envioDeEstaConfirmacion`: doble toque, respuesta perdida). Que uno viejo termine tarde no lo vuelve suyo (Codex r19 #1);
 * - de dos lecturas del correo, la más nueva es la de revisión mayor (la versión de la orden no cambia al mandar un correo).
 *
 * `SENDING` = va en camino o no supimos cómo terminó. «Enviado» siempre gana; «no salió» sólo se guarda si es seguro.
 */
import { PurchaseOrderEmailStatus, type Prisma, type PurchaseOrderEmail } from '@prisma/client'

type Db = Prisma.TransactionClient

/** Resend lo rechaza siempre igual: si un intento hubiera salido, con la misma llave contestaría «enviado». */
export const DIRECCION_NO_VALIDA = 'UNDELIVERABLE_RECIPIENT'

/** La llave de Resend vive 24 h: después, repetir el mismo envío podría mandar otro correo. */
const LLAVE_VIVA_MS = 23 * 60 * 60_000
export const llaveVencida = (envio: Pick<PurchaseOrderEmail, 'createdAt'>) => Date.now() - envio.createdAt.getTime() >= LLAVE_VIVA_MS
export const llaveDeResend = (envio: Pick<PurchaseOrderEmail, 'id'>) => `orden-de-compra:${envio.id}`

/** Bloquea la orden. `false` = no existe en esta sucursal. Toda función que escribe aquí necesita este candado. */
export async function bloquearParaElCorreo(tx: Db, venueId: string, purchaseOrderId: string): Promise<boolean> {
  const filas = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`
  return filas.length > 0
}

/** Lo que confirmó una persona: la versión de la orden, la dirección y la revisión del correo que enseñaba su pantalla. */
export interface Confirmacion {
  purchaseOrderId: string
  staffId: string
  vista: string
  correo: string
  revision: number
}

/**
 * El envío que ESTA confirmación ya empezó (o retomó), o `null` si es nueva: el PRIMERO de los confirmados después de lo que enseñaba su
 * pantalla. Los siguientes los pidió ya sabiendo cómo terminó ése (Codex r18 #1).
 */
export const envioDeEstaConfirmacion = (db: Db, c: Confirmacion): Promise<PurchaseOrderEmail | null> =>
  db.purchaseOrderEmail.findFirst({
    where: {
      purchaseOrderId: c.purchaseOrderId,
      staffId: c.staffId,
      orderVersion: new Date(c.vista),
      to: c.correo.trim(),
      confirmedRevision: { gt: c.revision },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })

/**
 * Un envío de esta persona con el MISMO pedido que su pantalla enseñaba en duda: se termina ése, no se manda otro. Si mientras tanto se
 * supo que sí salió, es ése también.
 */
export const envioEnDuda = (db: Db, c: Confirmacion, requestHash: string): Promise<PurchaseOrderEmail | null> =>
  db.purchaseOrderEmail.findFirst({
    where: {
      purchaseOrderId: c.purchaseOrderId,
      staffId: c.staffId,
      requestHash,
      createdAt: { gt: new Date(Date.now() - LLAVE_VIVA_MS) },
      OR: [{ status: PurchaseOrderEmailStatus.SENDING }, { status: PurchaseOrderEmailStatus.SENT, revision: { gt: c.revision } }],
    },
    orderBy: { revision: 'desc' },
  })

async function cambio(tx: Db, purchaseOrderId: string) {
  const { _max } = await tx.purchaseOrderEmail.aggregate({ where: { purchaseOrderId }, _max: { revision: true } })
  return { revision: (_max.revision ?? 0) + 1, changedAt: new Date() }
}

const rastro = (tx: Db, venueId: string, envio: PurchaseOrderEmail, action: string, data: Prisma.InputJsonObject) =>
  tx.activityLog.create({
    data: {
      venueId,
      staffId: envio.staffId,
      entity: 'PurchaseOrder',
      entityId: envio.purchaseOrderId,
      action,
      data: { ...data, emailId: envio.id, to: envio.to },
    },
  })

/** Guarda un envío nuevo, antes de llamar a Resend. */
export async function empezarEnvio(
  tx: Db,
  venueId: string,
  datos: Pick<PurchaseOrderEmail, 'purchaseOrderId' | 'staffId' | 'to' | 'orderVersion' | 'requestHash'>,
  provenance: Record<string, string> = {},
): Promise<PurchaseOrderEmail> {
  const ahora = await cambio(tx, datos.purchaseOrderId)
  const envio = await tx.purchaseOrderEmail.create({ data: { ...datos, ...ahora, confirmedRevision: ahora.revision } })
  await rastro(tx, venueId, envio, 'PURCHASE_ORDER_EMAIL_REQUESTED', provenance)
  return envio
}

/** Se contesta por un envío que ya salió: queda anotado que fue a ESTA confirmación, para reconocer su reintento (Codex r20 #1). */
export const ligarEnvio = (tx: Db, envio: PurchaseOrderEmail, orderVersion: Date): Promise<PurchaseOrderEmail> =>
  tx.purchaseOrderEmail.update({ where: { id: envio.id }, data: { orderVersion, confirmedRevision: envio.revision } })

/** Otro intento del mismo envío. Si lo RETOMA otra confirmación, queda ligado a ella (`orderVersion`) para reconocer también SU reintento. */
export async function repetirEnvio(tx: Db, envio: PurchaseOrderEmail, orderVersion?: Date): Promise<PurchaseOrderEmail> {
  const ahora = await cambio(tx, envio.purchaseOrderId)
  return tx.purchaseOrderEmail.update({
    where: { id: envio.id },
    data: { attempts: { increment: 1 }, ...ahora, ...(orderVersion && { orderVersion, confirmedRevision: ahora.revision }) },
  })
}

/** Cómo terminó un intento, visto por quien llamó a Resend. `enDuda`: pudo salir. */
export interface Desenlace {
  salio: boolean
  enDuda?: boolean
  motivo?: string
}

/**
 * Guarda cómo terminó y regresa la fila: es ella, y no lo que vio este intento, lo que se contesta. Un «no» sólo cierra el envío si fue
 * su único intento (otro pudo salir) o si la dirección no es válida.
 */
export async function terminarEnvio(
  tx: Db,
  venueId: string,
  envioId: string,
  { salio, enDuda = false, motivo }: Desenlace,
  provenance: Record<string, string> = {},
): Promise<PurchaseOrderEmail> {
  const envio = await tx.purchaseOrderEmail.findUniqueOrThrow({ where: { id: envioId } })
  const seguroQueNo = !salio && (motivo === DIRECCION_NO_VALIDA || (!enDuda && envio.attempts === 1))
  const status = salio ? PurchaseOrderEmailStatus.SENT : seguroQueNo ? PurchaseOrderEmailStatus.FAILED : envio.status
  if (envio.status === PurchaseOrderEmailStatus.SENT || status === envio.status) return envio
  const terminado = await tx.purchaseOrderEmail.update({
    where: { id: envio.id },
    data: { status, failureReason: salio ? null : (motivo ?? null), ...(await cambio(tx, envio.purchaseOrderId)) },
  })
  await rastro(tx, venueId, terminado, salio ? 'PURCHASE_ORDER_EMAIL_SENT' : 'PURCHASE_ORDER_EMAIL_NOT_SENT', {
    ...provenance,
    ...(!salio && { motivo: motivo ?? null }),
  })
  return terminado
}
