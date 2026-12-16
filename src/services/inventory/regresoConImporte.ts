/**
 * El regreso de un reembolso con lotes con importe (hz:77bc0e80:D41, T8: E15 con renglón, E16 sin él; L1 su lector).
 *
 * Cada venta conserva la regla con que nació. La de ANTES de la carga sigue con la de hoy (D33 por renglón, D30 al leer) y sus
 * regresos no llevan las columnas del crédito. La NUEVA tiene una sola autoridad: su FONDO (lo que salió de ese insumo en toda la
 * venta, menos lo que ya tomaron sus regresos) y cada regreso se lleva su parte con `creditoDelRegreso`, en centavos; el crédito
 * queda guardado en el movimiento y el costo de ventas sólo lo suma. Todo se lee con el candado del insumo ya tomado (el de D14),
 * así dos regresos del mismo insumo nunca pasan del fondo.
 *
 * Este archivo es el único, con los escritores de `escritoresDeLotes.test.ts`, que nombra las tres columnas del regreso.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { salidaCancelada } from './costoDelRegreso'
import { creditoDelRegreso } from './importeDelLote'

export type ClaseDeLaVenta = 'NUEVA' | 'DE_ANTES'

/** Lo que un regreso de una venta nueva se lleva del fondo, y si ya veía la reversa de la venta. */
export type CreditoDelRegreso = { importe: Decimal; cantidad: Decimal; vioLaReversa: boolean }

/** Las salidas que liga el lector por referencia (vale por área o venta sin vale de venta): la orden y las reservas de sus vales. */
const reservasDe = (venueId: string, orderId: string) => Prisma.sql`ARRAY[${orderId}::text] || ARRAY(
                 SELECT res.id FROM "AreaTicketInventoryReservation" res JOIN "AreaTicket" t ON t.id = res."areaTicketId"
                  WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})`

const ligaPorOrden = (venueId: string, orderId: string) => Prisma.sql`SELECT EXISTS (
             SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})
           OR NOT EXISTS (
             SELECT 1 FROM "InventoryPosting" v
              WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = ${orderId} AND v."effectKind" = 'SALE')
           AS "porOrden"`

/** La venta tiene su reversa aplicada (el vale CANCELLATION confirmado). */
const reversaAplicada = (venueId: string, orderId: string) => Prisma.sql`EXISTS (
           SELECT 1 FROM "InventoryPosting" vc
            WHERE vc."venueId" = ${venueId} AND vc."sourceKind" = 'ORDER' AND vc."sourceId" = ${orderId}
              AND vc."effectKind" = 'CANCELLATION' AND vc.status = 'APPLIED')`

/** El regreso sin renglón que el lector de hoy deja de contar: ya hay uno con renglón del mismo insumo y la misma referencia. */
const tieneGemeloConRenglon = (r: string) => Prisma.sql`EXISTS (
           SELECT 1 FROM "RawMaterialMovement" n
            WHERE n."venueId" = ${Prisma.raw(r)}."venueId" AND n."rawMaterialId" = ${Prisma.raw(r)}."rawMaterialId"
              AND n.reference = ${Prisma.raw(r)}.reference AND n.type = 'ADJUSTMENT' AND n."postingLineId" IS NOT NULL)`

/**
 * La venta de un ajuste que agrega con la referencia de un reembolso (D30, sin renglón): la del reembolso, o null si no es un
 * reembolso de esta sucursal con venta (entonces es un ajuste común, E14).
 */
export async function ventaDelReembolso(tx: Prisma.TransactionClient, venueId: string, reference: string): Promise<string | null> {
  const pago = await tx.payment.findFirst({ where: { id: reference, venueId, type: 'REFUND' }, select: { orderId: true } })
  return pago?.orderId ?? null
}

/**
 * La clase de la venta, que no cambia. Si ya tiene regresos (de cualquier insumo), la de ellos: con crédito guardado, nueva; sin
 * él, de antes (así todos los regresos de una venta son de la misma clase). Si no, de antes si alguna de sus salidas (las que liga
 * el lector, en sus dos modos) es anterior a la carga.
 * ponytail: los regresos sin renglón se buscan por referencia, sin índice (igual que el lector de hoy); índice (reference) si pesa.
 */
export async function claseDeLaVenta(
  tx: Prisma.TransactionClient,
  a: { venueId: string; orderId: string; loadedAt: Date },
): Promise<ClaseDeLaVenta> {
  const { venueId, orderId, loadedAt } = a
  const [fila] = await tx.$queryRaw<Array<{ regresosNuevos: boolean | null; salidaDeAntes: boolean }>>`
    WITH liga AS (${ligaPorOrden(venueId, orderId)}),
    reg AS (
      SELECT r."cogsCredit" IS NOT NULL AS nuevo
        FROM "RawMaterialMovement" r
        JOIN "Payment" p ON p.id = r.reference AND p."venueId" = r."venueId" AND p.type = 'REFUND' AND p."orderId" = ${orderId}
       WHERE r."venueId" = ${venueId} AND r.type = 'ADJUSTMENT' AND r.quantity > 0
      UNION ALL
      SELECT r."cogsCredit" IS NOT NULL
        FROM "InventoryPosting" rp
        JOIN "InventoryPostingLine" rl ON rl."postingId" = rp.id
        JOIN "RawMaterialMovement" r ON r."postingLineId" = rl.id
       WHERE rp."venueId" = ${venueId} AND rp."orderId" = ${orderId} AND rp."effectKind" = 'CUSTOMER_RETURN'
         AND r.type = 'ADJUSTMENT' AND r.quantity > 0
    )
    SELECT (SELECT bool_and(nuevo) FROM reg) AS "regresosNuevos",
           (EXISTS (
              SELECT 1
                FROM "InventoryPosting" sp
                JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
               WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
                 AND s.type = 'USAGE' AND s.quantity < 0 AND s."createdAt" < ${utcTs(loadedAt)})
            OR EXISTS (
              SELECT 1 FROM "RawMaterialMovement" s CROSS JOIN liga
               WHERE liga."porOrden" AND s."venueId" = ${venueId}
                 AND s.type = 'USAGE' AND s.quantity < 0 AND s."postingLineId" IS NULL
                 AND s.reference = ANY (${reservasDe(venueId, orderId)})
                 AND s."createdAt" < ${utcTs(loadedAt)})) AS "salidaDeAntes"`
  // Una venta partida por la carga (cada renglón se descuenta en su propia transacción) es DE_ANTES entera: con la regla de hoy, el
  // regreso de un renglón vale lo que salió de ESE renglón, así que el costo de ventas cuadra igual (`lotesConImporte.regresos`).
  if (fila?.regresosNuevos === true) return 'NUEVA'
  if (fila?.regresosNuevos === false) return 'DE_ANTES'
  return fila?.salidaDeAntes ? 'DE_ANTES' : 'NUEVA'
}

/**
 * Lo que vale el regreso de `cantidad` de una venta nueva. El fondo: las salidas de la venta e insumo (por renglón: todo su vale de
 * venta; por referencia: las de la orden y sus reservas), sin las canceladas, menos lo que ya tomaron sus regresos con crédito. Si
 * la venta tiene su reversa aplicada, sólo restan los que la veían (los otros regresaban salidas que la reversa ya devolvió); y no
 * resta el regreso sin renglón con un gemelo con renglón, porque el lector tampoco lo cuenta (r11 #4).
 */
export async function creditoDeVentaNueva(
  tx: Prisma.TransactionClient,
  a: { venueId: string; orderId: string; rawMaterialId: string; cantidad: Decimal.Value },
): Promise<CreditoDelRegreso> {
  const { venueId, orderId, rawMaterialId } = a
  const [fila] = await tx.$queryRaw<Array<{ cantidad: Prisma.Decimal | null; valor: Prisma.Decimal | null; vioLaReversa: boolean }>>`
    WITH liga AS (${ligaPorOrden(venueId, orderId)}),
    sal AS (
      SELECT -s.quantity AS cantidad, -COALESCE(s."costImpact", 0) AS valor
        FROM "InventoryPosting" sp
        JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
        JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
       WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
         AND s."rawMaterialId" = ${rawMaterialId} AND s.type = 'USAGE' AND s.quantity < 0
         AND NOT ${salidaCancelada('s')}
      UNION ALL
      SELECT -s.quantity, -COALESCE(s."costImpact", 0)
        FROM "RawMaterialMovement" s CROSS JOIN liga
       WHERE liga."porOrden" AND s."venueId" = ${venueId} AND s."rawMaterialId" = ${rawMaterialId}
         AND s.type = 'USAGE' AND s.quantity < 0 AND s."postingLineId" IS NULL
         AND s.reference = ANY (${reservasDe(venueId, orderId)})
    ),
    tomado AS (
      SELECT r."cogsCreditQuantity" AS cantidad, r."cogsCredit" AS valor
        FROM "RawMaterialMovement" r
        LEFT JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        LEFT JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
        LEFT JOIN "Payment" p ON p.id = r.reference AND p."venueId" = r."venueId" AND p.type = 'REFUND'
       WHERE r."venueId" = ${venueId} AND r."rawMaterialId" = ${rawMaterialId}
         AND r.type = 'ADJUSTMENT' AND r.quantity > 0 AND r."cogsCredit" IS NOT NULL
         AND (rp."orderId" = ${orderId} OR p."orderId" = ${orderId})
         AND (NOT ${reversaAplicada(venueId, orderId)} OR r."cogsCreditAfterReversal")
         AND NOT (r."postingLineId" IS NULL AND ${tieneGemeloConRenglon('r')})
    )
    SELECT (SELECT COALESCE(SUM(cantidad), 0) FROM sal) - (SELECT COALESCE(SUM(cantidad), 0) FROM tomado) AS cantidad,
           (SELECT COALESCE(SUM(valor), 0) FROM sal) - (SELECT COALESCE(SUM(valor), 0) FROM tomado) AS valor,
           ${reversaAplicada(venueId, orderId)} AS "vioLaReversa"`
  // El fondo nunca vale menos de $0: el regreso entra a $0, nunca en negativo.
  const fondo = { cantidad: new Decimal(fila?.cantidad ?? 0), valor: Decimal.max(new Decimal(fila?.valor ?? 0), 0) }
  const { importe, cantidad } = creditoDelRegreso(fondo, a.cantidad)
  return { importe, cantidad, vioLaReversa: fila?.vioLaReversa ?? false }
}

/**
 * Guarda el crédito en el movimiento del regreso y le pone la hora del reloj de la base, ya con el candado (r7 #4): un regreso que
 * esperó el candado cae en el periodo en que de verdad entró, en el mismo orden que su crédito.
 */
export async function guardarCreditoDelRegreso(tx: Prisma.TransactionClient, movimientoId: string, c: CreditoDelRegreso): Promise<void> {
  await tx.$executeRaw`
    UPDATE "RawMaterialMovement"
       SET "cogsCredit" = ${c.importe}, "cogsCreditQuantity" = ${c.cantidad}, "cogsCreditAfterReversal" = ${c.vioLaReversa},
           "createdAt" = (clock_timestamp() AT TIME ZONE 'UTC')
     WHERE id = ${movimientoId}`
}

/** L1, prendido: los regresos de las ventas de antes son los únicos que el lector de hoy sigue calculando (`alias` = su fila). */
export const sinCreditoGuardado = (alias: string) => Prisma.sql` AND ${Prisma.raw(alias)}."cogsCredit" IS NULL`

/**
 * L1, prendido: lo que acreditan los regresos de las ventas nuevas en el periodo, por su fecha. Sin los que no veían la reversa de
 * una venta que la tiene aplicada (lo que salió tarde y regresó tarde se compensa), ni el regreso sin renglón con un gemelo con
 * renglón (igual que el lector de hoy). Ya vienen en centavos.
 */
export function creditosDelPeriodo(venueId: string, from: Date, to: Date) {
  return prisma.$queryRaw<Array<{ total: Prisma.Decimal | null }>>`
      SELECT SUM(r."cogsCredit") AS total
        FROM "RawMaterialMovement" r
        LEFT JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        LEFT JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
        LEFT JOIN "Payment" p ON p.id = r.reference AND p."venueId" = r."venueId" AND p.type = 'REFUND'
       WHERE r."venueId" = ${venueId}
         AND r.type = 'ADJUSTMENT'
         AND r.quantity > 0
         AND r."cogsCredit" IS NOT NULL
         AND r."createdAt" >= ${utcTs(from)}
         AND r."createdAt" <= ${utcTs(to)}
         AND NOT (r."postingLineId" IS NULL AND ${tieneGemeloConRenglon('r')})
         AND NOT (NOT r."cogsCreditAfterReversal" AND EXISTS (
               SELECT 1 FROM "InventoryPosting" vc
                WHERE vc."venueId" = r."venueId" AND vc."sourceKind" = 'ORDER' AND vc."sourceId" = COALESCE(rp."orderId", p."orderId")
                  AND vc."effectKind" = 'CANCELLATION' AND vc.status = 'APPLIED'))
    `
}
