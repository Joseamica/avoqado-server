/**
 * La fecha de una venta con inventario serializado. Es `SaleVerification.createdAt`; la pagan los incentivos, así que toda
 * pantalla, reporte y descarga la toma de aquí o de esa columna.
 *
 * Una venta que el back-office regresó y quien vendió vuelve a subir cuenta con la fecha de esa última subida (founder, 31-dic-2026):
 * se reinicia `createdAt` y la primera queda en `originalCreatedAt`. El cobro (`Payment.createdAt`) no se toca nunca.
 */
import { Prisma, type SaleVerification } from '@prisma/client'

/**
 * Lo que escribe una subida ACEPTADA de la terminal (foto o número) en la fecha de la venta; `{}` si no la reinicia.
 * La reinicia si la venta estaba regresada, o si ya se corrigió una parte y nadie la ha vuelto a revisar (portabilidad: cuenta
 * la última foto). No la reinicia:
 * - lo que se capturó o llegó ANTES de que la regresaran: es la foto original que esperaba en la cola sin red, no una corrección;
 * - el mismo envío dos veces (`changed: false`);
 * - una venta aprobada que una terminal vieja volvió a poner en revisión: nadie la regresó. Ésa queda `PENDING` con `reviewedAt`,
 *   igual que una corregida a medias; sin `capturedAt`, sólo la fecha ya reiniciada las distingue.
 */
export function restartSaleDate(
  sale: Pick<SaleVerification, 'status' | 'reviewedAt' | 'createdAt' | 'originalCreatedAt'>,
  upload: { changed: boolean; capturedAt?: Date; arrivedAt?: Date },
): { createdAt?: Date; originalCreatedAt?: Date } {
  const { status, reviewedAt } = sale
  const { changed, capturedAt, arrivedAt = new Date() } = upload
  const halfCorrected = status === 'PENDING' && !!reviewedAt && changed && (!!capturedAt || sale.createdAt > reviewedAt)
  if (status !== 'FAILED' && !halfCorrected) return {}
  const sentAt = capturedAt && capturedAt < arrivedAt ? capturedAt : arrivedAt
  if (reviewedAt && sentAt <= reviewedAt) return {}
  if (arrivedAt <= sale.createdAt) return {} // un envío retenido que se aplica tarde nunca regresa una fecha más nueva
  return { createdAt: arrivedAt, originalCreatedAt: sale.originalCreatedAt ?? sale.createdAt }
}

/**
 * Los cobros cuya venta cae en el rango. Las listas siempre han filtrado por la fecha del cobro y así siguen; sólo una venta
 * reiniciada se busca por su fecha nueva. El mismo criterio, en SQL: `SALE_DATE_SQL`.
 */
export function saleDateWithin(from?: Date, to?: Date): Prisma.PaymentWhereInput {
  if (!from && !to) return {}
  const range: Prisma.DateTimeFilter = { ...(from && { gte: from }), ...(to && { lte: to }) }
  const restarted: Prisma.SaleVerificationWhereInput = { originalCreatedAt: { not: null } }
  return { OR: [{ createdAt: range, NOT: { saleVerification: restarted } }, { saleVerification: { ...restarted, createdAt: range } }] }
}

/** Con `p` = "Payment" y `sv` = "SaleVerification" (también con LEFT JOIN: sin verificación es la del cobro). */
export const SALE_DATE_SQL = '(CASE WHEN sv."originalCreatedAt" IS NULL THEN p."createdAt" ELSE sv."createdAt" END)'
