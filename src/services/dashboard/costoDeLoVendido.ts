/**
 * Costo de lo vendido por renglón de venta (hz:5fad4f26:D19): para «Ventas por categoría» (y cualquier «Mostrar por») con costo,
 * ganancia y margen, como el «Cost of goods sold» y el «Gross profit» del reporte de artículos de Square.
 *
 * De dónde sale el costo de CADA renglón vendido (`OrderItem`), en este orden:
 *   1. Real: lo que el inventario descontó por ese renglón, en el vale de venta de su cuenta (`InventoryPosting` SALE → su línea
 *      con `orderItemId`): piezas `InventoryMovement` SALE (|cantidad| × costo) + insumos de receta `RawMaterialMovement` USAGE
 *      (−costImpact, FIFO). Es la misma fuente que el costo de ventas del estado de resultados (`computePeriodCogsCents`), sólo que
 *      ligada al renglón para poder repartirla por categoría.
 *   2. Estimado: si el renglón no tiene costo real (no lleva inventario, la cuenta sigue abierta, el vale se aplicó por área sin
 *      renglón, o un movimiento no trae costo), el costo de HOY de su receta × cantidad, o el costo del producto × cantidad (o × peso
 *      si se vende por peso). Se marca aparte para que la pantalla diga «estimado».
 *   3. Sin costo: ni real ni estimado. Ese renglón no suma costo y se cuenta en `sin_costo`, para que la pantalla avise que la
 *      ganancia de ese grupo sale de más en vez de enseñar un margen del 100 %.
 * Un costo en $0 (real o estimado) cuenta como «sin dato»: en la práctica es un insumo o producto al que nadie le puso costo.
 *
 * ponytail: el estimado usa el costo de HOY (receta o producto), no el del día de la venta; por eso se marca.
 * ponytail: un reembolso parcial con «Reabastecer» no resta su costo aquí (la venta tampoco resta su importe en este reporte).
 */

/** Alias de la consulta del costo REAL de cada renglón (ver `sqlCostoRealDelRenglon`). */
const REAL = 'crv'
/** Alias de la receta del producto, para el estimado. */
const RECETA = 'rcp'

/**
 * Joins que agrega la consulta principal del reporte cuando se pide el costo. Usa `o` (Order), `oi` (OrderItem) y `p` (Product).
 * El costo real se busca por la cuenta (`InventoryPosting.orderId`, con índice) y por sus líneas (`postingId`, índice de la llave
 * única): no barre los vales de otras cuentas.
 */
export function sqlJoinsDelCosto(): string {
  return `
    LEFT JOIN LATERAL (
      SELECT CASE WHEN COUNT(*) > 0 AND COUNT(*) = COUNT(m.costo) THEN NULLIF(SUM(m.costo), 0) END AS real
        FROM "InventoryPosting" ip
        JOIN "InventoryPostingLine" pl ON pl."postingId" = ip.id
        CROSS JOIN LATERAL (
          SELECT ABS(im.quantity) * im."unitCost" AS costo
            FROM "InventoryMovement" im
           WHERE im."postingLineId" = pl.id AND im.type = 'SALE'
          UNION ALL
          SELECT -rm."costImpact"
            FROM "RawMaterialMovement" rm
           WHERE rm."postingLineId" = pl.id AND rm.type = 'USAGE'
        ) m
       WHERE ip."orderId" = o.id
         AND ip."venueId" = o."venueId"
         AND ip."effectKind" = 'SALE'
         AND pl."orderItemId" = oi.id
    ) ${REAL} ON TRUE
    LEFT JOIN "Recipe" ${RECETA} ON ${RECETA}."productId" = p.id`
}

/** Costo estimado del renglón con el costo de HOY de su receta o de su producto; `NULL` si no hay ninguno. */
function sqlCostoEstimadoDelRenglon(): string {
  return `CASE
      WHEN ${RECETA}."totalCost" > 0 THEN ${RECETA}."totalCost" * oi.quantity
      WHEN p.cost > 0 THEN p.cost * COALESCE(oi."weightQuantity", oi.quantity)
    END`
}

/**
 * Columnas agregadas por grupo (van después de las de ventas en el SELECT principal):
 *   · costo_real: Σ costo real de los renglones que lo tienen.
 *   · costo_estimado: Σ estimado de los renglones SIN costo real.
 *   · sin_costo: cuántos renglones no tienen ni uno ni otro.
 */
export function sqlColumnasDelCosto(): string {
  const estimado = sqlCostoEstimadoDelRenglon()
  return `,
      COALESCE(SUM(${REAL}.real), 0) as costo_real,
      COALESCE(SUM(${estimado}) FILTER (WHERE ${REAL}.real IS NULL), 0) as costo_estimado,
      (COUNT(oi.id) FILTER (WHERE ${REAL}.real IS NULL AND (${estimado}) IS NULL))::integer as sin_costo`
}
