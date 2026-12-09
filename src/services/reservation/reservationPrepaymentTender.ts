// src/services/reservation/reservationPrepaymentTender.ts
/**
 * El medio de sistema «Pagado en línea» (hz:fa9494ad:D14). Uno por negocio (`@@unique([venueId, systemKind])`), oculto en el POS,
 * que el negocio no edita ni apaga. Sólo lo usa la cuenta que abre la llegada de una reserva con anticipo en línea ya pagado
 * (`createOrderFromReservation`), que lo aplica YA RESUELTO: por eso `resolveTenderForCharge` lo rechaza siempre.
 *
 * No es dinero de la caja ni lo deposita Avoqado (`EXTERNAL_RECORDED`): se cobró en línea el día de la reserva. Sin propina y SIN
 * forma SAT a propósito: una cuenta pagada en línea no se factura sola hasta que exista su fase de factura (falla cerrada).
 */
import { PaymentFundsFlow, type Prisma, type PrismaClient } from '@prisma/client'
import { normalizeTenderName, type ResolvedTenderCharge } from '../dashboard/tenderType.dashboard.service'

export const NOMBRE_MEDIO_PAGADO_EN_LINEA = 'Pagado en línea'
export const NOMBRE_MEDIO_PAGADO_EN_LINEA_ALTERNO = 'Pagado en línea (Avoqado)'

export { isReservationPrepaymentTenderKind } from './reservationPrepaymentPredicates'

const SYSTEM_KIND = 'RESERVATION_PREPAYMENT' as const

/** Llamar con el cliente GLOBAL, fuera de transacciones de dinero: el `create` puede chocar en una carrera (P2002). */
export async function ensureReservationPrepaymentTender(
  db: Prisma.TransactionClient | PrismaClient,
  venueId: string,
): Promise<{ id: string; revision: number }> {
  const existente = await db.venueTenderType.findFirst({
    where: { venueId, systemKind: SYSTEM_KIND },
    select: { id: true, revision: true },
  })
  if (existente) return existente

  const nombreOcupado = await db.venueTenderType.findFirst({
    where: { venueId, normalizedName: normalizeTenderName(NOMBRE_MEDIO_PAGADO_EN_LINEA) },
    select: { id: true },
  })
  const nombre = nombreOcupado ? NOMBRE_MEDIO_PAGADO_EN_LINEA_ALTERNO : NOMBRE_MEDIO_PAGADO_EN_LINEA

  try {
    return await db.venueTenderType.create({
      data: {
        venueId,
        name: nombre,
        normalizedName: normalizeTenderName(nombre),
        baseMethod: 'OTHER',
        isSystem: true,
        systemKind: SYSTEM_KIND,
        countsAsPhysicalCash: false,
        captureTip: false,
        showOnPos: false,
        posSection: 'MORE',
        displayOrder: 99,
        satFormaPago: null,
        revision: 1,
        // La revisión 1 nace en la MISMA escritura (nested create): nunca un medio sin su copia congelada.
        revisions: {
          create: {
            revision: 1,
            name: nombre,
            countsAsPhysicalCash: false,
            captureTip: false,
            commissionPercent: null,
            satFormaPago: null,
            createdBy: null,
          },
        },
      },
      select: { id: true, revision: true },
    })
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error
    const ganador = await db.venueTenderType.findFirst({
      where: { venueId, systemKind: SYSTEM_KIND },
      select: { id: true, revision: true },
    })
    if (ganador) return ganador
    throw error
  }
}

/**
 * El medio resuelto por el SERVIDOR con su revisión VIGENTE, dentro de la transacción que abre la cuenta. Si no existe, truena: la
 * cuenta no nace sin su anticipo aplicado (se cobraría dos veces); la llegada ya quedó guardada y el siguiente toque la abre.
 */
export async function resolveReservationPrepaymentTenderInTx(tx: Prisma.TransactionClient, venueId: string): Promise<ResolvedTenderCharge> {
  const tender = await tx.venueTenderType.findFirst({
    where: { venueId, systemKind: SYSTEM_KIND },
    select: { id: true, baseMethod: true, revision: true },
  })
  const revision = tender
    ? await tx.venueTenderTypeRevision.findFirst({ where: { tenderTypeId: tender.id, venueId, revision: tender.revision } })
    : null
  if (!tender || !revision) {
    throw new Error(`El medio de pago «Pagado en línea» no está listo en el negocio ${venueId}: la cuenta no se abre sin su anticipo.`)
  }
  return {
    tenderTypeId: tender.id,
    tenderRevision: revision.revision,
    method: tender.baseMethod,
    tenderLabel: revision.name,
    tenderCountsAsCash: revision.countsAsPhysicalCash,
    tenderCaptureTip: revision.captureTip,
    tenderSatFormaPago: revision.satFormaPago,
    tenderCommissionPercent: revision.commissionPercent,
    fundsFlow: PaymentFundsFlow.EXTERNAL_RECORDED,
  }
}
