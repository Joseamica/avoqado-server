// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { operationHash } from '@/utils/operationHash'

/**
 * La huella de una cuenta: sha256 de TODO lo que mueve su dinero, para que «Deshacer» una separación sólo proceda si la cuenta sigue
 * exactamente como quedó (la huella justo después de separar, guardada en `SeparacionDeCuenta`, contra la de ahora).
 *
 * Entra, de la cuenta y de cada renglón, lo que dice `COLUMNAS_QUE_CUENTAN`; de cada fila de descuento, de cada fila de cargo y de
 * cada canje de cupón, TODAS sus columnas (también las nuevas: `aplicacionId`, `nacioEnOrderId`, `beneficiarioCustomerId`, `renglones`);
 * y el número de pagos. No entra `updatedAt`, `version`, las notas, el estado de cocina ni nada que se mueva sin tocar el dinero.
 */

/**
 * Las columnas de la cabecera y del renglón que cuentan. La prueba de esta pieza obliga a que cada columna de `Order` y de
 * `OrderItem` esté en ESTA lista o en `COLUMNAS_QUE_NO_CUENTAN`: una columna nueva de dinero no se cuela sin que alguien decida.
 * `status` y `paymentStatus` entran (una cuenta anulada o con abono ya no se deshace); `covers` y `seat` entran porque de ellos
 * depende el cargo por servicio automático; `customerId` porque la clienta beneficiaria viaja con la aplicación.
 */
export const COLUMNAS_QUE_CUENTAN = {
  cuenta: [
    'subtotal',
    'discountAmount',
    'serviceChargeAmount',
    'deliveryFeeAmount',
    'taxAmount',
    'tipAmount',
    'total',
    'paidAmount',
    'remainingBalance',
    'thirdPartyCashDue',
    'cashTipDue',
    'covers',
    'customerId',
    'status',
    'paymentStatus',
    'contratoDePrecio',
  ],
  renglon: [
    'id',
    'productId',
    'quantity',
    'unitPrice',
    'discountAmount',
    'taxAmount',
    'total',
    'ivaTratamiento',
    'weightQuantity',
    'weightUnit',
    'isCortesia',
    'appliedDiscountId',
    'orderPromotionId',
    'seat',
    'removedAt',
  ],
} as const

/** Lo que a propósito no cuenta: identidad que no cambia, texto libre, cocina e impresión, sincronización y relojes. */
export const COLUMNAS_QUE_NO_CUENTAN = {
  cuenta: [
    'id',
    'venueId',
    'orderNumber',
    'type',
    'source',
    'terminalId',
    'createdByDeviceUid',
    'stampRewardRequest',
    'tableId',
    'shiftId',
    'createdById',
    'servedById',
    'customerName',
    'customerPhone',
    'customerEmail',
    'customerIdentifier',
    'specialRequests',
    'kitchenStatus',
    'payLater',
    'loyaltyEligibleAt',
    'loyaltySaleAt',
    'clientCreatedAt',
    'loyaltyProcessingAt',
    'loyaltyProcessedAt',
    'loyaltyAttempts',
    'loyaltyLastError',
    'kitchenPendingAt',
    'loyaltyStaffId',
    'splitType',
    'version',
    'tags',
    'cobrosPorServicioQuitados',
    'scheduledFor',
    'externalId',
    'originSystem',
    'posRawData',
    'syncStatus',
    'syncedAt',
    'reservationId',
    'areaDeliveryCode',
    'areaTicketCode',
    'claimedByTerminalId',
    'claimedAt',
    'customerPhonePin',
    'deliveryChannelLinkId',
    'providerAcceptedAt',
    'providerAcceptedEvidence',
    'readyReportedAt',
    'deliveryOpInFlight',
    'deliveryOpInFlightAt',
    'deliveryOpToken',
    'deliveryReconcileBlocked',
    'createdAt',
    'updatedAt',
    'completedAt',
    'rondaTardiaDeId',
    'rondaTardiaAparato',
    'divididaDeId',
    'personasEnSuMesa',
    'mergedIntoOrderId',
    // Una cuenta de encargo no se separa.
    'workOrderId',
    'invoicedOutsideAt',
    'terminalRequestedAt',
  ],
  renglon: [
    'orderId',
    'productName',
    'productSku',
    'categoryName',
    'cortesiaReason',
    'notes',
    'course',
    'serviceCourse',
    'originSystem',
    'posRawData',
    'syncStatus',
    'lastSyncAt',
    'externalId',
    'sequence',
    'sentToKitchenAt',
    'sentAt',
    'automaticosQuitados',
    'agregadoEn',
    'preparedAt',
    'printStationId',
    'printedAt',
    'fulfillmentAreaId',
    'areaTicketLineId',
    'releasedAreaTicketLineId',
    'giftCardId',
    'creditPackId',
    'creditPackSnapshot',
    'externalLineId',
    'satProductKey',
    'satUnitKey',
    'createdAt',
    'updatedAt',
  ],
} as const

type Fila = Record<string, unknown>

/** Lo que entra a la huella, ya leído. Los descuentos, cargos y canjes van con todas sus columnas. */
export interface DatosDeLaCuenta {
  cuenta: Fila
  renglones: Fila[]
  descuentos: Fila[]
  cargos: Fila[]
  /** El canje de la cuenta (`orderId`) y los de las aplicaciones de sus descuentos (`aplicacionId`), que pueden vivir en la otra cuenta. */
  canjes: Fila[]
  pagos: number
}

const elegir = (fila: Fila, columnas: readonly string[]): Fila => Object.fromEntries(columnas.map(c => [c, fila[c] ?? null]))
const porId = (a: Fila, b: Fila) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)

/**
 * Pura: sin base de datos. Decimal y fecha se vuelven texto al serializar (`10.5` y `10.50` dan lo mismo); las filas se ordenan por
 * id y las columnas por nombre, así que ni el orden de lectura ni el de las columnas la mueven.
 */
export function huellaDe(datos: DatosDeLaCuenta): string {
  return operationHash({
    v: 1,
    cuenta: elegir(datos.cuenta, COLUMNAS_QUE_CUENTAN.cuenta),
    renglones: datos.renglones.map(r => elegir(r, COLUMNAS_QUE_CUENTAN.renglon)).sort(porId),
    descuentos: [...datos.descuentos].sort(porId),
    cargos: [...datos.cargos].sort(porId),
    canjes: [...datos.canjes].sort(porId),
    pagos: datos.pagos,
  })
}

/**
 * Tope duro de filas por lectura. Una cuenta de mesa no se acerca (cientos de renglones ya sería absurdo); si algún día se topa,
 * falla en vez de calcular la huella de una cuenta cortada, que dejaría pasar un «Deshacer» que no debía.
 */
const TOPE_DE_FILAS = 2000

function sinCortar<T>(filas: T[], que: string): T[] {
  // Un rechazo de negocio (400) con su código, no un 500: la cola sin red lo deja REJECTED con su razón (Task 1, M1).
  if (filas.length > TOPE_DE_FILAS)
    throw new BadRequestError(
      `Esta cuenta es demasiado grande para separarla o deshacerla (${que} pasa de ${TOPE_DE_FILAS}).`,
      'CUENTA_DEMASIADO_GRANDE',
    )
  return filas
}

/**
 * Lee la cuenta dentro de la transacción de quien llama (que ya la acotó a su negocio) y devuelve su huella. Sólo lee.
 * `tx` debe ser la transacción que ya tiene los candados de separar: la huella de una cuenta que otro puede mover no vale.
 */
export async function huellaDeLaCuentaEnTx(tx: Prisma.TransactionClient, orderId: string): Promise<string> {
  const select = Object.fromEntries(COLUMNAS_QUE_CUENTAN.cuenta.map(c => [c, true])) as Prisma.OrderSelect
  const cuenta = await tx.order.findUnique({ where: { id: orderId }, select })
  if (!cuenta) throw new Error(`huellaDeLaCuentaEnTx: la cuenta ${orderId} no existe`)

  const selectRenglon = Object.fromEntries(COLUMNAS_QUE_CUENTAN.renglon.map(c => [c, true])) as Prisma.OrderItemSelect
  const renglones = await tx.orderItem.findMany({ where: { orderId }, select: selectRenglon, take: TOPE_DE_FILAS + 1 })
  const descuentos = await tx.orderDiscount.findMany({ where: { orderId }, take: TOPE_DE_FILAS + 1 })
  const cargos = await tx.orderServiceCharge.findMany({ where: { orderId }, take: TOPE_DE_FILAS + 1 })

  const aplicaciones = [...new Set(descuentos.map(d => d.aplicacionId).filter((a): a is string => !!a))]
  const canjes = await tx.couponRedemption.findMany({
    where: aplicaciones.length > 0 ? { OR: [{ orderId }, { aplicacionId: { in: aplicaciones } }] } : { orderId },
    take: TOPE_DE_FILAS + 1,
  })
  const pagos = await tx.payment.count({ where: { orderId } })

  return huellaDe({
    cuenta,
    renglones: sinCortar(renglones, 'renglones'),
    descuentos: sinCortar(descuentos, 'descuentos'),
    cargos: sinCortar(cargos, 'cargos'),
    canjes: sinCortar(canjes, 'canjes'),
    pagos,
  })
}
