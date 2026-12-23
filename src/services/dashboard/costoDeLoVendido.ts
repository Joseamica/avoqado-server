/**
 * Costo de lo vendido por renglón de venta (hz:5fad4f26:D19): para «Ventas por categoría» con costo, ganancia y margen, como el
 * «Cost of goods sold» y el «Gross profit» del reporte de artículos de Square.
 *
 * De dónde sale el costo de CADA renglón vendido (`OrderItem`):
 *   1. Real: lo que el inventario descontó por ese renglón, con su costo del día:
 *      · en el vale de venta de su cuenta (`InventoryPosting` SALE → su línea con `orderItemId`): piezas `InventoryMovement` SALE
 *        (|cantidad| × costo) + insumos `RawMaterialMovement` USAGE (−costImpact, FIFO). Es la misma fuente que el costo de ventas
 *        del estado de resultados (`computePeriodCogsCents`), sólo que ligada al renglón para repartirla por categoría.
 *      · en un vale por área, por su reserva consumida (`OrderItem.areaTicketLineId` → `AreaTicketInventoryReservation` CONSUMED):
 *        la pieza es el movimiento de la reserva (`inventoryMovementId`) y los insumos son todas las salidas FIFO que llevan la
 *        reserva en `reference` (una por lote). La cuenta de un vale por área cierra con un vale de inventario SIN líneas, así que
 *        sin esto todo lo de los vales salía «estimado» (Codex D19 #2).
 *      Es real sólo si TODOS sus movimientos traen costo. Uno sin costo o en $0 es un insumo o producto al que nadie le puso costo:
 *      el renglón cae al estimado y la pantalla lo dice. Salvo la salida de $0.00 de un lote que SÍ tiene costo: con los lotes en
 *      centavos (hz:77bc0e80:D41, F1b) una pizca se lleva $0.00 y ése es su costo real.
 *   2. Estimado: sin costo real (no lleva inventario, la cuenta sigue abierta, lo vendido sin reserva en un vale por área quedó
 *      agrupado por cuenta, o un movimiento no trae costo), el costo de HOY de su receta o de su producto × la cantidad (o × los
 *      kilos si se vende por peso). Sólo de un producto de la MISMA sucursal (una cotización convertida puede traer el producto de
 *      otra: Codex D19 #1). Se marca aparte para que la pantalla diga «estimado».
 *      Si el producto NO descontó inventario y sólo su extra sí (un extra con receta), lo real es sólo el extra: al producto se le
 *      suma su estimado (Codex D19 #5). «¿Lo real cubre al producto?» lo decide lo que se descontó AL VENDER, no la configuración de
 *      hoy (hz:cf6cbc51:D10): apagarle el inventario después sumaba el costo de hoy encima del real (Costo $80 en vez de $40). Cubre
 *      la pieza del propio producto, una sustitución o la salida de su receta (`Sold Nx …`, sin extra ligado); el insumo de un
 *      extra (`Modifier: …`) o la pieza de otro producto (un extra ligado a un platillo) no. Si ningún movimiento lo dice, decide la
 *      configuración de hoy, como antes.
 *   3. Sin costo: ni real ni estimado. Ese renglón no suma costo, sus ventas no entran a la ganancia ni al margen, y se cuenta en
 *      `sin_costo` para que la pantalla avise.
 *
 * ponytail: el estimado usa el costo de HOY (receta o producto), no el del día de la venta; por eso se marca.
 * ponytail: un insumo de receta se reconoce por la razón que escribe la venta (`Sold Nx …`); en un renglón con un extra ligado a un
 *   platillo, o en un vale por área (su razón no dice de quién es), decide la configuración de hoy. Si hiciera falta exacto, la venta
 *   tendría que guardar en el movimiento si fue del producto o de un extra.
 * ponytail: un reembolso con «Reabastecer» no resta su costo aquí (la venta tampoco resta su importe en este reporte).
 * ponytail: en un vale por área sólo cuenta lo reservado; un insumo que se agregó a la receta entre emitir y cobrar se descuenta
 *   agrupado por cuenta y no se atribuye al renglón (Codex D19 segunda revisión #2, raro).
 * ponytail: los insumos de un vale por área se buscan por `reference` acotado al insumo (`rawMaterialId`, con índice); no hay índice
 *   por `reference`. Con 10 mil movimientos en producción (7-dic) no pesa; si crece, va un índice compuesto.
 */

/** Alias de la consulta del costo REAL de cada renglón. */
const REAL = 'crv'
/** Alias de la receta del producto, para el estimado. */
const RECETA = 'rcp'
/** ¿El movimiento trae su costo? La pieza, si no es $0; el insumo también si su $0.00 salió de un lote con costo por unidad. */
const CON_COSTO_LA_PIEZA = `im.quantity * im."unitCost" <> 0`
const CON_COSTO_EL_INSUMO = `(rm."costImpact" <> 0 OR (rm."costImpact" = 0 AND EXISTS (
                SELECT 1 FROM "StockBatch" sb WHERE sb.id = rm."batchId" AND sb."costPerUnit" > 0)))`

/**
 * Joins que agrega la consulta principal del reporte cuando se pide el costo. Usa `o` (Order), `oi` (OrderItem) y `p` (Product).
 * El costo real se busca por la cuenta (`InventoryPosting.orderId`, con índice) y sus líneas (`postingId`, índice de la llave
 * única), o por la reserva del renglón del vale (`areaTicketLineId`, en la llave única de la reserva): no barre otras cuentas.
 */
export function sqlJoinsDelCosto(): string {
  return `
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS movimientos, COUNT(*) FILTER (WHERE m.con_costo) AS con_costo, SUM(m.costo) AS suma,
             COUNT(*) FILTER (WHERE m.de = 'P') AS del_producto, COUNT(*) FILTER (WHERE m.de = 'X') AS de_extras
        FROM (
          SELECT mv.costo, mv.de, mv.con_costo
            FROM "InventoryPosting" ip
            JOIN "InventoryPostingLine" pl ON pl."postingId" = ip.id
            CROSS JOIN LATERAL (
              SELECT ABS(im.quantity) * im."unitCost" AS costo, ${sqlDeQuienEsLaPieza('inv')} AS de, ${CON_COSTO_LA_PIEZA} AS con_costo
                FROM "InventoryMovement" im
                JOIN "Inventory" inv ON inv.id = im."inventoryId"
               WHERE im."postingLineId" = pl.id AND im.type = 'SALE'
              UNION ALL
              SELECT -rm."costImpact", ${sqlDeQuienEsElInsumo('rm', 'ip')}, ${CON_COSTO_EL_INSUMO}
                FROM "RawMaterialMovement" rm
               WHERE rm."postingLineId" = pl.id AND rm.type = 'USAGE'
            ) mv
           WHERE ip."orderId" = o.id
             AND ip."venueId" = o."venueId"
             AND ip."effectKind" = 'SALE'
             AND pl."orderItemId" = oi.id
          UNION ALL
          SELECT ABS(im.quantity) * im."unitCost", ${sqlDeQuienEsLaPieza('inv')}, ${CON_COSTO_LA_PIEZA}
            FROM "AreaTicketInventoryReservation" r
            JOIN "InventoryMovement" im ON im.id = r."inventoryMovementId" AND im.type = 'SALE'
            JOIN "Inventory" inv ON inv.id = im."inventoryId"
           WHERE r."areaTicketLineId" = oi."areaTicketLineId"
             AND r."venueId" = o."venueId"
             AND r.status = 'CONSUMED'
             AND r."inventoryKind" = 'QUANTITY_INVENTORY'
          UNION ALL
          SELECT -rm."costImpact", NULL::text, ${CON_COSTO_EL_INSUMO}
            FROM "AreaTicketInventoryReservation" r
            JOIN "RawMaterialMovement" rm
              ON rm."rawMaterialId" = r."inventoryId" AND rm.reference = r.id AND rm.type = 'USAGE' AND rm."venueId" = r."venueId"
           WHERE r."areaTicketLineId" = oi."areaTicketLineId"
             AND r."venueId" = o."venueId"
             AND r.status = 'CONSUMED'
             AND r."inventoryKind" = 'RAW_MATERIAL'
        ) m
    ) ${REAL} ON TRUE
    LEFT JOIN "Recipe" ${RECETA} ON ${RECETA}."productId" = p.id AND p."venueId" = o."venueId"`
}

/** ¿De quién es la salida de una pieza? `P` si es del propio producto del renglón; `X` si es de otro (un extra ligado a un platillo). */
function sqlDeQuienEsLaPieza(inventario: string): string {
  return `(CASE WHEN ${inventario}."productId" = oi."productId" THEN 'P' ELSE 'X' END)`
}

/**
 * ¿De quién es la salida de un insumo del vale de la venta? Por la razón que escribe la venta (`rawMaterial.service.ts`):
 * `Modifier: …` es de un extra (`X`) y `Substitution: …` es de la receta del producto (`P`). `Sold Nx …` es una receta: la del
 * producto (`P`) si el renglón NO llevaba un extra ligado a un platillo (`linkedProductId` en lo que el vale congeló al cobrar), porque
 * ese platillo también escribe `Sold Nx <su nombre>` en la misma línea; con un extra ligado no se sabe (`NULL`). No compara nombres:
 * el título de un pedido de reparto no es el del catálogo (Codex D10 r1 #1 y #2). Cualquier otra razón, `NULL`.
 */
function sqlDeQuienEsElInsumo(movimiento: string, vale: string): string {
  return `(CASE
      WHEN ${movimiento}.reason LIKE 'Modifier:%' THEN 'X'
      WHEN ${movimiento}.reason LIKE 'Substitution:%' THEN 'P'
      WHEN ${movimiento}.reason LIKE 'Sold %' AND NOT COALESCE(jsonb_path_exists(
        ${vale}."payloadSnapshot",
        '$.items[*] ? (@.id == $renglon).modifiers[*].modifier.linkedProductId ? (@ != null)',
        jsonb_build_object('renglon', oi.id)
      ), false) THEN 'P'
    END)`
}

/** Costo REAL del renglón: la suma de sus movimientos si TODOS traen costo; `NULL` si no hay o si falta alguno. */
function sqlCostoReal(): string {
  return `(CASE WHEN ${REAL}.movimientos > 0 AND ${REAL}.con_costo = ${REAL}.movimientos THEN ${REAL}.suma END)`
}

/** Costo de HOY de la receta o del producto (de la misma sucursal) × la cantidad o los kilos; `NULL` si no hay ninguno. */
function sqlCostoDeHoy(): string {
  return `(CASE WHEN p."venueId" = o."venueId" THEN CASE
      WHEN ${RECETA}."totalCost" > 0 THEN ${RECETA}."totalCost" * COALESCE(oi."weightQuantity", oi.quantity)
      WHEN p.cost > 0 THEN p.cost * COALESCE(oi."weightQuantity", oi.quantity)
    END END)`
}

/** ¿El producto mismo descuenta inventario (no sólo sus extras)? Con la configuración de hoy, como `getProductInventoryMethod`. */
function sqlProductoDescuenta(): string {
  return `COALESCE(p."trackInventory" AND (p."inventoryMethod" IS NOT NULL OR ${RECETA}.id IS NOT NULL), false)`
}

/**
 * ¿Lo real cubre al producto (no sólo a sus extras)? Sí, si se descontó algo del propio producto al venderlo. Si ningún movimiento lo
 * dice, decide la configuración de hoy, salvo que todo lo descontado sea de extras (hz:cf6cbc51:D10).
 */
function sqlRealCubreAlProducto(): string {
  return `(${REAL}.del_producto > 0 OR (${sqlProductoDescuenta()} AND ${REAL}.de_extras < ${REAL}.movimientos))`
}

/** La parte ESTIMADA del renglón: todo, si no tiene costo real; el producto, si lo real es sólo de sus extras. */
function sqlEstimadoDelRenglon(): string {
  return `(CASE WHEN ${sqlCostoReal()} IS NULL OR NOT ${sqlRealCubreAlProducto()} THEN ${sqlCostoDeHoy()} END)`
}

/**
 * ¿El renglón tiene su costo COMPLETO (real o estimado)? Si lo real es sólo de un extra y el producto no tiene costo de hoy, no:
 * el renglón cuenta como «sin costo» (su venta no entra a la ganancia), en vez de enseñar la venta entera menos el extra como
 * ganancia (Codex D19 segunda revisión #5).
 */
function sqlTieneCosto(): string {
  return `(${sqlCostoDeHoy()} IS NOT NULL OR (${sqlCostoReal()} IS NOT NULL AND ${sqlRealCubreAlProducto()}))`
}

/**
 * Columnas agregadas por grupo (van después de las de ventas en el SELECT principal). `netoDelRenglon` es la venta neta de un
 * renglón (bruta − descuentos) con la MISMA fórmula que las columnas de ventas.
 *   · costo_real: Σ costo real de los renglones que lo tienen.
 *   · costo_estimado: Σ la parte estimada.
 *   · sin_costo: cuántos renglones no tienen ni uno ni otro.
 *   · ventas_con_costo: la venta neta de los renglones CON costo: la ganancia y el margen se calculan sólo sobre ella, para no
 *     contar como ganancia lo que se vendió sin costo (Codex D19 #9).
 */
export function sqlColumnasDelCosto(netoDelRenglon: string): string {
  return `,
      COALESCE(SUM(${sqlCostoReal()}) FILTER (WHERE ${sqlTieneCosto()}), 0) as costo_real,
      COALESCE(SUM(${sqlEstimadoDelRenglon()}), 0) as costo_estimado,
      (COUNT(oi.id) FILTER (WHERE NOT ${sqlTieneCosto()}))::integer as sin_costo,
      COALESCE(SUM(${netoDelRenglon}) FILTER (WHERE ${sqlTieneCosto()}), 0) as ventas_con_costo`
}
