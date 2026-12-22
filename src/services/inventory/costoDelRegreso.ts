/**
 * Cuánto vale lo que regresa al almacén por un reembolso con «Reabastecer» (hz:fadcb147:D33).
 *
 * Lo decide QUIEN ESCRIBE el regreso, dentro de su transacción y con el artículo bloqueado: el costo de ventas sólo suma lo que
 * aquí se guarda (pieza: `InventoryMovement.unitCost`; insumo: `costImpact` del movimiento y el costo del lote nuevo). Antes (D30)
 * el costo de ventas lo adivinaba al sumar y dos reembolsos de platillos A+B del mismo insumo a distinto costo dejaban $60 en una
 * venta devuelta completa (Codex D30 r4).
 *
 * La regla: lo que costó SALIR por ESE renglón de la venta y ESE artículo (sin lo que una cancelación ya devolvió), menos lo que ya
 * regresó de él. Nunca más que eso: una pesada que repuso «1» (antes de hz:7bbc2870:D2) o una receta que cambió entran con su excedente
 * sin costo.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from './decimalesDelCosto'

/** El renglón del vale CUSTOMER_RETURN al que se liga el regreso de un insumo (marca de «costo guardado»). */
export type RegresoDeReembolso = { postingLineId: string; orderId: string; orderItemId: string }

/**
 * La salida `m` es de un vale de venta que después se CANCELÓ y ya existía cuando se canceló (hz:a66e7173:D3). El vale
 * CANCELLATION comparte (venueId, sourceKind, sourceId) con el vale SALE que revirtió (llave única: a lo más uno por venta).
 * La leen el costo de ventas (`cogs.service.ts`) y el valor del regreso: una sola definición.
 */
export const salidaCancelada = (m: string) => Prisma.sql`EXISTS (
               SELECT 1
                 FROM "InventoryPostingLine" vl
                 JOIN "InventoryPosting" vs ON vs.id = vl."postingId" AND vs."effectKind" = 'SALE'
                 JOIN "InventoryPosting" vc
                   ON vc."venueId" = vs."venueId" AND vc."sourceKind" = vs."sourceKind" AND vc."sourceId" = vs."sourceId" AND vc."effectKind" = 'CANCELLATION' AND vc.status = 'APPLIED'
                WHERE vl.id = ${Prisma.raw(m)}."postingLineId" AND ${Prisma.raw(m)}."createdAt" <= vc."createdAt")`

type Fila = {
  salCantidad: Prisma.Decimal | null
  salCosto: Prisma.Decimal | null
  maxUnitario: Prisma.Decimal | null
  antesCantidad: Prisma.Decimal | null
  antesGuardado: Prisma.Decimal | null
  antesSinCosto: Prisma.Decimal | null
}

const d = (v: Prisma.Decimal | null | undefined) => new Decimal(v ?? 0)

/**
 * El valor del regreso y su costo por unidad. Piezas a centavos (como las cuenta el costo de ventas: cada movimiento redondeado);
 * insumos a 4 decimales (`costImpact`), el lote al mismo costo por unidad (a 8 decimales, los de su columna).
 *
 * Sin vale de venta o con vales por área (sus salidas guardan la orden o la reserva y no tienen renglón): las de toda la orden.
 * Lo que ya regresó: lo guardado de los regresos con costo; los de antes de D33 (sin costo) a su costo unitario MÁS ALTO, para no
 * restar de más (puede restar de menos en una venta con reembolsos de los dos lados de D33).
 * ponytail: un extra del mismo insumo comparte renglón con la receta y entra al promedio (el total entre meses no cambia).
 */
export async function valorDelRegreso(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    orderId: string
    orderItemId: string
    cantidad: Prisma.Decimal.Value
    articulo: { inventoryId: string } | { rawMaterialId: string }
  },
): Promise<{ valor: Decimal; porUnidad: Decimal }> {
  const { venueId, orderId, orderItemId } = args
  const cantidad = new Decimal(args.cantidad)
  const cero = { valor: new Decimal(0), porUnidad: new Decimal(0) }
  if (cantidad.lte(0)) return cero
  const reservas = Prisma.sql`ARRAY[${orderId}::text] || ARRAY(
                 SELECT res.id FROM "AreaTicketInventoryReservation" res JOIN "AreaTicket" t ON t.id = res."areaTicketId"
                  WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})`
  const liga = Prisma.sql`SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})
           OR NOT EXISTS (
             SELECT 1 FROM "InventoryPosting" v
              WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = ${orderId} AND v."effectKind" = 'SALE')
           AS "porOrden"`
  const esPieza = 'inventoryId' in args.articulo

  const [fila] = esPieza
    ? await tx.$queryRaw<Fila[]>`
      WITH liga AS (${liga}),
      sal AS (
        SELECT -s.quantity AS cantidad, ROUND(-s.quantity * COALESCE(s."unitCost", 0), 2) AS costo
          FROM "InventoryPosting" sp
          JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
          JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
          CROSS JOIN liga
         WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
           AND (sl."effectKey" = ${orderItemId} OR liga."porOrden")
           AND s."inventoryId" = ${(args.articulo as { inventoryId: string }).inventoryId}
           AND s.type = 'SALE' AND s.quantity < 0
           AND NOT ${salidaCancelada('s')}
        UNION ALL
        SELECT -s.quantity, ROUND(-s.quantity * COALESCE(s."unitCost", 0), 2)
          FROM "InventoryMovement" s
          CROSS JOIN liga
         WHERE liga."porOrden"
           AND s."inventoryId" = ${(args.articulo as { inventoryId: string }).inventoryId}
           AND s.type = 'SALE' AND s.quantity < 0 AND s."postingLineId" IS NULL
           AND s.reference = ANY (${reservas})
      ),
      antes AS (
        SELECT a.quantity AS cantidad, a."unitCost" AS unitario
          FROM "InventoryPosting" ap
          JOIN "InventoryPostingLine" al ON al."postingId" = ap.id
          JOIN "InventoryMovement" a ON a."postingLineId" = al.id
          CROSS JOIN liga
         WHERE ap."venueId" = ${venueId} AND ap."orderId" = ${orderId} AND ap."effectKind" = 'CUSTOMER_RETURN'
           AND (al."effectKey" = ${orderItemId} OR liga."porOrden")
           AND a."inventoryId" = ${(args.articulo as { inventoryId: string }).inventoryId}
           AND a.type = 'ADJUSTMENT' AND a.quantity > 0
      )
      SELECT (SELECT SUM(cantidad) FROM sal) AS "salCantidad",
             (SELECT SUM(costo) FROM sal) AS "salCosto",
             (SELECT MAX(costo / cantidad) FROM sal) AS "maxUnitario",
             (SELECT SUM(cantidad) FROM antes) AS "antesCantidad",
             (SELECT SUM(ROUND(cantidad * unitario, 2)) FROM antes WHERE unitario IS NOT NULL) AS "antesGuardado",
             (SELECT SUM(cantidad) FROM antes WHERE unitario IS NULL) AS "antesSinCosto"`
    : await tx.$queryRaw<Fila[]>`
      WITH liga AS (${liga}),
      sal AS (
        SELECT -s.quantity AS cantidad, -COALESCE(s."costImpact", 0) AS costo
          FROM "InventoryPosting" sp
          JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
          JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
          CROSS JOIN liga
         WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
           AND (sl."effectKey" = ${orderItemId} OR liga."porOrden")
           AND s."rawMaterialId" = ${(args.articulo as { rawMaterialId: string }).rawMaterialId}
           AND s.type = 'USAGE' AND s.quantity < 0
           AND NOT ${salidaCancelada('s')}
        UNION ALL
        SELECT -s.quantity, -COALESCE(s."costImpact", 0)
          FROM "RawMaterialMovement" s
          CROSS JOIN liga
         WHERE liga."porOrden"
           AND s."venueId" = ${venueId}
           AND s."rawMaterialId" = ${(args.articulo as { rawMaterialId: string }).rawMaterialId}
           AND s.type = 'USAGE' AND s.quantity < 0 AND s."postingLineId" IS NULL
           AND s.reference = ANY (${reservas})
      ),
      antes AS (
        -- Con costo guardado: ligados a una línea CUSTOMER_RETURN del mismo renglón (también los de otra línea de la misma receta).
        SELECT a.quantity AS cantidad, a."costImpact" AS guardado
          FROM "InventoryPosting" ap
          JOIN "InventoryPostingLine" al ON al."postingId" = ap.id
          JOIN "RawMaterialMovement" a ON a."postingLineId" = al.id
          CROSS JOIN liga
         WHERE ap."venueId" = ${venueId} AND ap."orderId" = ${orderId} AND ap."effectKind" = 'CUSTOMER_RETURN'
           AND (al."effectKey" = ${orderItemId} OR liga."porOrden")
           AND a."rawMaterialId" = ${(args.articulo as { rawMaterialId: string }).rawMaterialId}
           AND a.type = 'ADJUSTMENT' AND a.quantity > 0
        UNION ALL
        -- De antes de D33 (sin liga), con la misma regla que los lee el costo de ventas (Codex D33 código r2 #1 y #2): de un
        -- reembolso de esta venta que no regresó nada con costo, y que anotó ESTE renglón (o no anotó ninguno).
        SELECT a.quantity, NULL
          FROM "RawMaterialMovement" a
          JOIN "Payment" pa ON pa.id = a.reference AND pa."venueId" = a."venueId" AND pa."orderId" = ${orderId} AND pa.type = 'REFUND'
          CROSS JOIN liga
         WHERE a."venueId" = ${venueId}
           AND a."rawMaterialId" = ${(args.articulo as { rawMaterialId: string }).rawMaterialId}
           AND a.type = 'ADJUSTMENT' AND a.quantity > 0 AND a."postingLineId" IS NULL
           AND NOT EXISTS (
                 SELECT 1 FROM "RawMaterialMovement" n
                  WHERE n."venueId" = a."venueId" AND n."rawMaterialId" = a."rawMaterialId" AND n.reference = a.reference
                    AND n.type = 'ADJUSTMENT' AND n."postingLineId" IS NOT NULL)
           AND (liga."porOrden"
                OR NOT EXISTS (
                     SELECT 1 FROM "InventoryPosting" op
                      WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                        AND op."effectKind" = 'CUSTOMER_RETURN')
                OR EXISTS (
                     SELECT 1 FROM "InventoryPosting" op
                       JOIN "InventoryPostingLine" ol ON ol."postingId" = op.id
                      WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                        AND op."effectKind" = 'CUSTOMER_RETURN' AND ol."effectKey" = ${orderItemId}))
      )
      SELECT (SELECT SUM(cantidad) FROM sal) AS "salCantidad",
             (SELECT SUM(costo) FROM sal) AS "salCosto",
             (SELECT MAX(costo / cantidad) FROM sal) AS "maxUnitario",
             (SELECT SUM(cantidad) FROM antes) AS "antesCantidad",
             (SELECT SUM(guardado) FROM antes WHERE guardado IS NOT NULL) AS "antesGuardado",
             (SELECT SUM(cantidad) FROM antes WHERE guardado IS NULL) AS "antesSinCosto"`

  const salCantidad = d(fila?.salCantidad)
  if (salCantidad.lte(0)) return cero
  const salCosto = d(fila?.salCosto)
  const decimales = esPieza ? 2 : 4
  // Lo que queda por regresar en pesos, y lo que vale esta cantidad al costo promedio de lo que salió por el renglón.
  const queda = Decimal.max(
    salCosto.minus(d(fila?.antesGuardado)).minus(d(fila?.antesSinCosto).mul(d(fila?.maxUnitario))),
    0,
  ).toDecimalPlaces(decimales, Decimal.ROUND_DOWN)
  const pendiente = Decimal.max(salCantidad.minus(d(fila?.antesCantidad)), 0)
  // El regreso que completa lo que salió (y sin regresos de antes de D33, valuados a su costo más alto) se lleva lo que queda
  // exacto: los redondeos de los regresos anteriores no se acumulan (ocho porciones devueltas una por una, Codex D33 código r1 #5).
  const objetivo =
    cantidad.gte(pendiente) && d(fila?.antesSinCosto).isZero()
      ? queda
      : Decimal.min(
          Decimal.min(cantidad, pendiente).mul(salCosto).div(salCantidad).toDecimalPlaces(decimales, Decimal.ROUND_HALF_UP),
          queda,
        )
  if (esPieza) {
    // El costo de ventas redondea cada movimiento a centavos (cantidad × costo unitario): el costo por unidad se elige para que ese
    // redondeo dé lo que queda o menos, nunca más (0.5 kg a $2.01 salió por $1.01 y regresa por $1.01, Codex D33 plan r1 #3).
    // ponytail: varias salidas de la misma pieza a distinto costo (vales por área) pueden dejar un centavo que un solo costo por
    // unidad no representa (2 piezas por $20.01); se queda en el costo, nunca se resta de más (Codex D33 código r1 #4).
    let porUnidad = objetivo.div(cantidad).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    if (cantidad.mul(porUnidad).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).gt(queda))
      porUnidad = queda.div(cantidad).toDecimalPlaces(2, Decimal.ROUND_DOWN)
    return { valor: cantidad.mul(porUnidad).toDecimalPlaces(2, Decimal.ROUND_HALF_UP), porUnidad }
  }
  // ponytail: el lote guarda su costo por unidad a 8 decimales (hz:ca369b5a:D1; con 4, un regreso de $1,800 en mg volvía como un
  // lote de $2,400); su valor puede diferir del regreso en menos de cantidad × $0.000000005.
  return { valor: objetivo, porUnidad: objetivo.div(cantidad).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD, Decimal.ROUND_HALF_UP) }
}
