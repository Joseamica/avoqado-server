/**
 * Cuánto vale lo que regresa al almacén por un reembolso con «Reabastecer», y a QUÉ salida de la venta regresa
 * (hz:fadcb147:D33 y D37).
 *
 * Lo decide QUIEN ESCRIBE el regreso, dentro de su transacción y con el artículo bloqueado. Desde D37 cada regreso se liga a las
 * salidas exactas que deshace (`InventoryReturnLink` / `RawMaterialReturnLink`: cuánto de cada salida y por cuánto), como el
 * `origin_returned_move_id` de Odoo; el costo de ventas resta esas ligas sólo si su salida cuenta. Así una venta devuelta completa
 * queda en $0.00 aunque sus salidas tengan costos distintos o se cancele una parte (Codex D33 código r2 #3, #4 y #5). Un artículo
 * que ya regresó en la venta ANTES de D37 (sin liga) sigue con la regla de D33 en esa venta (`valorDelRegreso`, founder 5-dic, B′).
 *
 * La regla: lo que costó SALIR por ESE renglón de la venta y ESE artículo (sin lo que una cancelación ya devolvió), menos lo que ya
 * regresó de él. Nunca más que eso: un producto por peso que repone «1» o una receta que cambió entran con su excedente sin costo.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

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

/**
 * Lo que cuesta la salida de pieza `m`, a centavos: |cantidad| × su costo, redondeado por movimiento (como siempre). Las que un vale
 * por área descontó por renglón (`orderItemId`, hz:fadcb147:D37) eran UNA salida por pieza y venta (D33): cada una cuenta lo que le
 * toca del redondeo de lo acumulado de su venta, así suman lo mismo que esa salida única (dos de 0.5 kg a $2.01 son $1.01 + $1.00, no
 * $1.01 + $1.01; Codex D37 código r3 #1). La leen el costo de ventas y el valor del regreso: una sola definición.
 * Es una ventana sobre las filas del SELECT: las salidas de esa venta tienen que estar todas en él (lo están: se escriben juntas).
 * ponytail: si las de una venta caen en dos periodos (misma transacción, milisegundos aparte), cada periodo redondea su parte y el
 * total puede diferir de D33 en un centavo.
 */
export const costoDeSalidaDePieza = (m: string) => {
  const s = Prisma.raw(m)
  const acumulado = Prisma.sql`SUM(-${s}.quantity) OVER (
         PARTITION BY ${s}."inventoryId", ${s}.reference, ${s}."unitCost", (${s}."orderItemId" IS NOT NULL AND ${s}.quantity < 0)
         ORDER BY ${s}.id)`
  return Prisma.sql`CASE WHEN ${s}."orderItemId" IS NULL OR ${s}.quantity >= 0 THEN ROUND(ABS(${s}.quantity) * COALESCE(${s}."unitCost", 0), 2)
       ELSE ROUND(${acumulado} * COALESCE(${s}."unitCost", 0), 2) - ROUND((${acumulado} + ${s}.quantity) * COALESCE(${s}."unitCost", 0), 2) END`
}

const d = (v: Prisma.Decimal | string | number | null | undefined) => new Decimal(v ?? 0)
const cuatro = (v: Decimal) => v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)

/** Las reservas de los vales por área de una orden, más la orden: lo que guardan como referencia sus salidas sin renglón. */
const referenciasDeLaOrden = (venueId: string, orderId: Prisma.Sql) => Prisma.sql`ARRAY[${orderId}]::text[] || ARRAY(
                       SELECT res.id
                         FROM "AreaTicketInventoryReservation" res
                         JOIN "AreaTicket" t ON t.id = res."areaTicketId"
                        WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})`

// ─── Los regresos de ANTES de D37 (sin liga). Los lee el costo de ventas y, para no acreditar dos veces, el escritor. ───

/**
 * Insumos que regresaron antes de D33 (sin renglón): uno por reembolso e insumo, con lo que acredita la lectura de D30 (al costo
 * promedio con que ese insumo salió en los renglones que devolvió ese reembolso, topado a lo que salió menos lo que ya regresó).
 * `filtro` acota los regresos (`r`, su reembolso `p`): el periodo para el costo de ventas, la venta y el insumo para el escritor.
 * Columnas: `credito`, `cantidad`.
 */
export const regresosViejosDeInsumos = (venueId: string, filtro: Prisma.Sql) => Prisma.sql`
      SELECT LEAST(
               LEAST(reg.cantidad, GREATEST(sal.cantidad - COALESCE(antes.cantidad, 0), 0)) * sal.costo / sal.cantidad,
               GREATEST(sal.costo - COALESCE(antes.cantidad, 0) * sal."maxUnitario", 0)) AS credito,
             reg.cantidad AS cantidad
        FROM (
          SELECT p.id AS "pagoId", p."orderId", r."rawMaterialId",
                 SUM(r.quantity) AS cantidad, MIN(r."createdAt") AS desde, MAX(r."createdAt") AS hasta
            FROM "RawMaterialMovement" r
            JOIN "Payment" p ON p.id = r.reference AND p."venueId" = r."venueId" AND p.type = 'REFUND'
           WHERE r."venueId" = ${venueId}
             AND r.type = 'ADJUSTMENT'
             AND r.quantity > 0
             AND r."postingLineId" IS NULL
             AND ${filtro}
             AND NOT EXISTS (
                   SELECT 1 FROM "RawMaterialMovement" n
                    WHERE n."venueId" = r."venueId" AND n."rawMaterialId" = r."rawMaterialId" AND n.reference = r.reference
                      AND n.type = 'ADJUSTMENT' AND n."postingLineId" IS NOT NULL)
           GROUP BY p.id, p."orderId", r."rawMaterialId"
        ) reg
        -- Cómo se liga el regreso con sus salidas. «porReferencia»: la orden tiene vales por área o es anterior a los vales de
        -- inventario (sin vale de venta), y sus salidas guardan la orden o la reserva como referencia. «porRenglon»: el reembolso
        -- anotó qué renglones devolvió (vale CUSTOMER_RETURN, también los de receta) ⇒ sólo las salidas de ESOS renglones.
        CROSS JOIN LATERAL (
          SELECT l."porReferencia", l.renglones, (NOT l."porReferencia" AND l.renglones IS NOT NULL) AS "porRenglon"
            FROM (
              SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId")
                       OR NOT EXISTS (
                         SELECT 1 FROM "InventoryPosting" v
                          WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = reg."orderId" AND v."effectKind" = 'SALE')
                       AS "porReferencia",
                     (SELECT array_agg(cl."effectKey")
                        FROM "InventoryPosting" cp
                        JOIN "InventoryPostingLine" cl ON cl."postingId" = cp.id
                       WHERE cp."venueId" = ${venueId} AND cp."sourceKind" = 'REFUND_PAYMENT' AND cp."sourceId" = reg."pagoId"
                         AND cp."effectKind" = 'CUSTOMER_RETURN') AS renglones
            ) l
        ) liga
        -- Lo que ya regresó de este insumo por reembolsos ANTERIORES de la misma venta (con renglones: sólo los que comparten un
        -- renglón con éste, o los que no anotaron cuáles) y cuándo regresó lo primero.
        CROSS JOIN LATERAL (
          SELECT SUM(y.cantidad) AS cantidad, MIN(y.cuando) AS primero
            FROM (
          SELECT a.quantity AS cantidad, a."createdAt" AS cuando
            FROM "RawMaterialMovement" a
           WHERE EXISTS (
                   SELECT 1 FROM "Payment" pa
                    WHERE pa."venueId" = ${venueId} AND pa."orderId" = reg."orderId" AND pa.type = 'REFUND' AND pa.id <> reg."pagoId")
             AND a."venueId" = ${venueId}
             AND a."rawMaterialId" = reg."rawMaterialId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."postingLineId" IS NULL
             AND a."createdAt" < reg.desde
             AND a.reference IN (
                   SELECT pa.id FROM "Payment" pa
                    WHERE pa."venueId" = ${venueId} AND pa."orderId" = reg."orderId" AND pa.type = 'REFUND' AND pa.id <> reg."pagoId"
                      AND (NOT liga."porRenglon"
                           OR NOT EXISTS (
                                SELECT 1 FROM "InventoryPosting" op
                                 WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                                   AND op."effectKind" = 'CUSTOMER_RETURN')
                           OR EXISTS (
                                SELECT 1 FROM "InventoryPosting" op
                                  JOIN "InventoryPostingLine" ol ON ol."postingId" = op.id
                                 WHERE op."venueId" = ${venueId} AND op."sourceKind" = 'REFUND_PAYMENT' AND op."sourceId" = pa.id
                                   AND op."effectKind" = 'CUSTOMER_RETURN' AND ol."effectKey" = ANY (liga.renglones))))
          UNION ALL
          -- D33: lo que ya regresó con su costo guardado, de CUALQUIER reembolso de la venta (Codex D33 código r1 #1).
          SELECT a.quantity, a."createdAt"
            FROM "InventoryPosting" ap
            JOIN "InventoryPostingLine" al ON al."postingId" = ap.id
            JOIN "RawMaterialMovement" a ON a."postingLineId" = al.id
           WHERE ap."venueId" = ${venueId}
             AND ap."orderId" = reg."orderId"
             AND ap."effectKind" = 'CUSTOMER_RETURN'
             AND (NOT liga."porRenglon" OR al."effectKey" = ANY (liga.renglones))
             AND a."rawMaterialId" = reg."rawMaterialId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."createdAt" < reg.desde
            ) y
        ) antes
        -- Lo que salió, con las salidas que ya existían al regresar lo PRIMERO: todos los regresos de la venta se valúan con la misma
        -- foto, así que entre todos nunca suman más de lo que salió (Codex D30 r2 #1).
        CROSS JOIN LATERAL (
          SELECT SUM(x.cantidad) AS cantidad, SUM(x.costo) AS costo, MAX(x.costo / x.cantidad) AS "maxUnitario"
            FROM (
              SELECT -s.quantity AS cantidad, -COALESCE(s."costImpact", 0) AS costo
                FROM "InventoryPosting" sp
                JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
               WHERE sp."venueId" = ${venueId}
                 AND sp."sourceKind" = 'ORDER'
                 AND sp."sourceId" = reg."orderId"
                 AND sp."effectKind" = 'SALE'
                 AND (NOT liga."porRenglon" OR sl."effectKey" = ANY (liga.renglones))
                 AND s."rawMaterialId" = reg."rawMaterialId"
                 AND s.type = 'USAGE'
                 AND s.quantity < 0
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND NOT ${salidaCancelada('s')}
              UNION ALL
              SELECT -s.quantity, -COALESCE(s."costImpact", 0)
                FROM "RawMaterialMovement" s
               WHERE liga."porReferencia"
                 AND s."venueId" = ${venueId}
                 AND s."rawMaterialId" = reg."rawMaterialId"
                 AND s.type = 'USAGE'
                 AND s.quantity < 0
                 AND s."postingLineId" IS NULL
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND s.reference = ANY (${referenciasDeLaOrden(venueId, Prisma.sql`reg."orderId"`)})
            ) x
        ) sal
       WHERE sal.cantidad > 0`

/**
 * Piezas que regresaron con el vale CUSTOMER_RETURN antes de D33 (sin costo guardado), una por renglón, con lo que acredita la
 * lectura de D30 (al costo congelado con que salió ESE renglón o, con vales por área o antes de los vales de inventario, al promedio
 * de esa pieza en la orden; topadas a lo que salió menos lo que ya regresó; cada renglón redondeado a centavos, Codex D30 r2 #5).
 * `filtro` acota los regresos (`r`, su línea `rl`, su vale `rp`). Columnas: `credito`, `cantidad`.
 */
export const regresosViejosDePiezas = (venueId: string, filtro: Prisma.Sql) => Prisma.sql`
      SELECT ROUND(LEAST(reg.cantidad, GREATEST(sal.cantidad - COALESCE(antes.cantidad, 0), 0)) * sal.costo / sal.cantidad, 2) AS credito,
             reg.cantidad AS cantidad
        FROM (
          SELECT rl.id AS "lineaId", rl."effectKey", rp."orderId", r."inventoryId",
                 SUM(r.quantity) AS cantidad, MIN(r."createdAt") AS desde, MAX(r."createdAt") AS hasta
            FROM "InventoryMovement" r
            JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
            JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
           WHERE rp."venueId" = ${venueId}
             AND r.type = 'ADJUSTMENT'
             AND r.quantity > 0
             AND r."unitCost" IS NULL
             AND ${filtro}
           GROUP BY rl.id, rl."effectKey", rp."orderId", r."inventoryId"
        ) reg
        CROSS JOIN LATERAL (
          SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = reg."orderId")
                   OR NOT EXISTS (
                     SELECT 1 FROM "InventoryPosting" v
                      WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = reg."orderId" AND v."effectKind" = 'SALE')
                   AS "porOrden"
        ) liga
        CROSS JOIN LATERAL (
          SELECT SUM(a.quantity) AS cantidad, MIN(a."createdAt") AS primero
            FROM "InventoryPosting" ap
            JOIN "InventoryPostingLine" al ON al."postingId" = ap.id AND al.id <> reg."lineaId"
             AND (al."effectKey" = reg."effectKey" OR liga."porOrden")
            JOIN "InventoryMovement" a ON a."postingLineId" = al.id
           WHERE ap."venueId" = ${venueId}
             AND ap."orderId" = reg."orderId"
             AND ap."effectKind" = 'CUSTOMER_RETURN'
             AND a."inventoryId" = reg."inventoryId"
             AND a.type = 'ADJUSTMENT'
             AND a.quantity > 0
             AND a."createdAt" < reg.desde
        ) antes
        CROSS JOIN LATERAL (
          SELECT SUM(x.cantidad) AS cantidad, SUM(x.costo) AS costo
            FROM (
              SELECT -s.quantity AS cantidad, -s.quantity * COALESCE(s."unitCost", 0) AS costo
                FROM "InventoryPosting" sp
                JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id AND (sl."effectKey" = reg."effectKey" OR liga."porOrden")
                JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
               WHERE sp."venueId" = ${venueId}
                 AND sp."sourceKind" = 'ORDER'
                 AND sp."sourceId" = reg."orderId"
                 AND sp."effectKind" = 'SALE'
                 AND s."inventoryId" = reg."inventoryId"
                 AND s.type = 'SALE'
                 AND s.quantity < 0
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND NOT ${salidaCancelada('s')}
              UNION ALL
              -- Vales por área (con costo desde hz:7dc9092c:D20) y ventas anteriores a los vales de inventario: la salida guarda la
              -- reserva del vale o la orden.
              SELECT -s.quantity, -s.quantity * COALESCE(s."unitCost", 0)
                FROM "InventoryMovement" s
               WHERE liga."porOrden"
                 AND s."inventoryId" = reg."inventoryId"
                 AND s.type = 'SALE'
                 AND s.quantity < 0
                 AND s."postingLineId" IS NULL
                 AND s."createdAt" <= COALESCE(antes.primero, reg.hasta)
                 AND s.reference = ANY (${referenciasDeLaOrden(venueId, Prisma.sql`reg."orderId"`)})
            ) x
        ) sal
       WHERE sal.cantidad > 0`

/**
 * Insumos que regresaron con su costo guardado y SIN liga (D33, o con la regla de D33 por B′), sin los de un renglón cuya salida
 * ya no cuenta por cancelada (Codex D33 código r1 #3). `filtro` acota `r`, `rl` y `rp`. Columnas: `credito`, `cantidad`.
 */
export const regresosGuardadosDeInsumos = (venueId: string, filtro: Prisma.Sql) => Prisma.sql`
      SELECT r."costImpact" AS credito, r.quantity AS cantidad
        FROM "RawMaterialMovement" r
        JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
       WHERE r."venueId" = ${venueId}
         AND r.type = 'ADJUSTMENT'
         AND r.quantity > 0
         AND ${filtro}
         AND NOT EXISTS (SELECT 1 FROM "RawMaterialReturnLink" lr WHERE lr."returnMovementId" = r.id)
         AND NOT EXISTS (
               SELECT 1
                 FROM "InventoryPosting" sp
                 JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                 JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
                WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = rp."orderId" AND sp."effectKind" = 'SALE'
                  AND sl."effectKey" = rl."effectKey"
                  AND s."rawMaterialId" = r."rawMaterialId" AND s.type = 'USAGE' AND s.quantity < 0
                  AND ${salidaCancelada('s')})`

/** Lo mismo para piezas (`unitCost` guardado, sin liga), redondeadas por movimiento como cada salida. */
export const regresosGuardadosDePiezas = (venueId: string, filtro: Prisma.Sql) => Prisma.sql`
      SELECT ROUND(r.quantity * r."unitCost", 2) AS credito, r.quantity AS cantidad
        FROM "InventoryMovement" r
        JOIN "InventoryPostingLine" rl ON rl.id = r."postingLineId"
        JOIN "InventoryPosting" rp ON rp.id = rl."postingId" AND rp."effectKind" = 'CUSTOMER_RETURN'
       WHERE rp."venueId" = ${venueId}
         AND r.type = 'ADJUSTMENT'
         AND r.quantity > 0
         AND r."unitCost" IS NOT NULL
         AND ${filtro}
         AND NOT EXISTS (SELECT 1 FROM "InventoryReturnLink" lr WHERE lr."returnMovementId" = r.id)
         AND NOT EXISTS (
               SELECT 1
                 FROM "InventoryPosting" sp
                 JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
                 JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
                WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = rp."orderId" AND sp."effectKind" = 'SALE'
                  AND sl."effectKey" = rl."effectKey"
                  AND s."inventoryId" = r."inventoryId" AND s.type = 'SALE' AND s.quantity < 0
                  AND ${salidaCancelada('s')})`

// ─── El escritor ───

/**
 * Una liga: cuánto de UNA salida de la venta deshace este regreso, y por cuánto (4 decimales). Sin salida (`null`): el excedente,
 * lo que regresó sin salida que deshacer, a $0; así todo regreso ligado tiene al menos una liga y se distingue de los de antes.
 */
export type Liga = { sourceMovementId: string | null; cantidad: Decimal; importe: Decimal }

type Salida = {
  id: string
  grupo: number
  cantidad: Prisma.Decimal
  costo: Prisma.Decimal
  ligadoCantidad: Prisma.Decimal | null
  ligadoImporte: Prisma.Decimal | null
}

/**
 * A qué salidas de la venta regresa `cantidad` del artículo devuelto por un renglón, y por cuánto cada una (hz:fadcb147:D37).
 * Devuelve `null` si ese artículo ya regresó en esta venta SIN liga (antes de D37): entonces sigue la regla de D33
 * (`valorDelRegreso`), sin liga, para no mezclar las dos lecturas en la misma venta (founder, 5-dic: «B′»). Se llama con el artículo
 * bloqueado, en la transacción que escribe el regreso y sus ligas: dos regresos del mismo artículo no se ligan a la misma salida dos
 * veces.
 *
 *   · De qué salidas: las de ESE renglón que cuentan (sin las que una cancelación devolvió): su línea del vale de venta o, en un vale
 *     por área, las reservas de SU renglón (`OrderItem.areaTicketLineId`, Codex D37 plan r1 #4) y lo que descontó sin reserva a su
 *     nombre (`orderItemId`, Codex D37 código r2 #1). Después, las de la orden sin renglón (venta de antes de los vales de
 *     inventario, o lo que un vale por área descontó sin reserva antes de D37), que comparten los renglones. Nunca las de otro.
 *   · En qué orden: la más antigua primero (como el FIFO de la venta), sin lo que ya ligaron otros regresos.
 *   · Por cuánto: lo proporcional, a 4 decimales; la liga que completa su salida se lleva exacto lo que le queda, y el regreso que
 *     agota el renglón se lleva exacto lo que falta acreditar: los redondeos no dejan centavos.
 *   · Lo que no alcanza salida regresa en una liga sin salida, a $0.
 */
export async function asignarRegreso(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    orderId: string
    orderItemId: string
    cantidad: Prisma.Decimal.Value
    articulo: { inventoryId: string } | { rawMaterialId: string }
  },
): Promise<Liga[] | null> {
  const { venueId, orderId, orderItemId } = args
  const cantidad = new Decimal(args.cantidad)
  if (cantidad.lte(0)) return []
  const esPieza = 'inventoryId' in args.articulo
  const articuloId = esPieza
    ? (args.articulo as { inventoryId: string }).inventoryId
    : (args.articulo as { rawMaterialId: string }).rawMaterialId

  // B′: ¿ya regresó este artículo en esta venta sin liga? Con la misma lectura del costo de ventas (D30 y D33).
  const deAntes = esPieza
    ? Prisma.sql`${regresosViejosDePiezas(venueId, Prisma.sql`rp."orderId" = ${orderId} AND r."inventoryId" = ${articuloId}`)}
        UNION ALL ${regresosGuardadosDePiezas(venueId, Prisma.sql`rp."orderId" = ${orderId} AND r."inventoryId" = ${articuloId}`)}`
    : Prisma.sql`${regresosViejosDeInsumos(venueId, Prisma.sql`p."orderId" = ${orderId} AND r."rawMaterialId" = ${articuloId}`)}
        UNION ALL ${regresosGuardadosDeInsumos(venueId, Prisma.sql`rp."orderId" = ${orderId} AND r."rawMaterialId" = ${articuloId}`)}`
  const [previo] = await tx.$queryRaw<Array<{ hay: boolean }>>`SELECT EXISTS (${deAntes}) AS hay`
  if (previo?.hay) return null

  // Todas las salidas del artículo en la venta que cuentan, con su grupo: 0 = de ESTE renglón; 1 = de la orden sin renglón (venta de
  // antes de los vales de inventario, o lo que un vale por área descontó sin reserva antes de D37); 2 = de otro renglón.
  const [modo] = await tx.$queryRaw<Array<{ porOrden: boolean; lineaDelVale: string | null }>>`
    SELECT EXISTS (SELECT 1 FROM "AreaTicket" t WHERE t."venueId" = ${venueId} AND t."orderId" = ${orderId})
           OR NOT EXISTS (
             SELECT 1 FROM "InventoryPosting" v
              WHERE v."venueId" = ${venueId} AND v."sourceKind" = 'ORDER' AND v."sourceId" = ${orderId} AND v."effectKind" = 'SALE')
           AS "porOrden",
           (SELECT oi."areaTicketLineId" FROM "OrderItem" oi WHERE oi.id = ${orderItemId} AND oi."orderId" = ${orderId}) AS "lineaDelVale"`
  const porOrden = !!modo?.porOrden
  const grupoPorReferencia = Prisma.sql`CASE WHEN res.id IS NOT NULL THEN CASE WHEN res."areaTicketLineId" = ${modo?.lineaDelVale ?? null}::text THEN 0 ELSE 2 END
                WHEN s."orderItemId" IS NULL THEN 1
                WHEN s."orderItemId" = ${orderItemId} THEN 0 ELSE 2 END`

  const salidas = esPieza
    ? await tx.$queryRaw<Salida[]>`
      WITH sal AS (
        SELECT s.id, s."createdAt", -s.quantity AS cantidad, ${costoDeSalidaDePieza('s')} AS costo,
               CASE WHEN sl."effectKey" = ${orderItemId} THEN 0 ELSE 2 END AS grupo
          FROM "InventoryPosting" sp
          JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
          JOIN "InventoryMovement" s ON s."postingLineId" = sl.id
         WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
           AND s."inventoryId" = ${articuloId} AND s.type = 'SALE' AND s.quantity < 0
           AND NOT ${salidaCancelada('s')}
        UNION ALL
        SELECT s.id, s."createdAt", -s.quantity, ${costoDeSalidaDePieza('s')}, ${grupoPorReferencia}
          FROM "InventoryMovement" s
          LEFT JOIN "AreaTicketInventoryReservation" res ON res.id = s.reference AND res."venueId" = ${venueId}
         WHERE ${porOrden}::boolean AND s."inventoryId" = ${articuloId} AND s.type = 'SALE' AND s.quantity < 0 AND s."postingLineId" IS NULL
           AND s.reference = ANY (${referenciasDeLaOrden(venueId, Prisma.sql`${orderId}`)})
      )
      SELECT sal.id, sal.cantidad, sal.costo, sal.grupo,
             (SELECT SUM(l.quantity) FROM "InventoryReturnLink" l WHERE l."sourceMovementId" = sal.id) AS "ligadoCantidad",
             (SELECT SUM(l.amount) FROM "InventoryReturnLink" l WHERE l."sourceMovementId" = sal.id) AS "ligadoImporte"
        FROM sal ORDER BY sal.grupo, sal."createdAt", sal.id`
    : await tx.$queryRaw<Salida[]>`
      WITH sal AS (
        SELECT s.id, s."createdAt", -s.quantity AS cantidad, -COALESCE(s."costImpact", 0) AS costo,
               CASE WHEN sl."effectKey" = ${orderItemId} THEN 0 ELSE 2 END AS grupo
          FROM "InventoryPosting" sp
          JOIN "InventoryPostingLine" sl ON sl."postingId" = sp.id
          JOIN "RawMaterialMovement" s ON s."postingLineId" = sl.id
         WHERE sp."venueId" = ${venueId} AND sp."sourceKind" = 'ORDER' AND sp."sourceId" = ${orderId} AND sp."effectKind" = 'SALE'
           AND s."rawMaterialId" = ${articuloId} AND s.type = 'USAGE' AND s.quantity < 0
           AND NOT ${salidaCancelada('s')}
        UNION ALL
        SELECT s.id, s."createdAt", -s.quantity, -COALESCE(s."costImpact", 0), ${grupoPorReferencia}
          FROM "RawMaterialMovement" s
          LEFT JOIN "AreaTicketInventoryReservation" res ON res.id = s.reference AND res."venueId" = ${venueId}
         WHERE ${porOrden}::boolean AND s."venueId" = ${venueId} AND s."rawMaterialId" = ${articuloId} AND s.type = 'USAGE' AND s.quantity < 0
           AND s."postingLineId" IS NULL
           AND s.reference = ANY (${referenciasDeLaOrden(venueId, Prisma.sql`${orderId}`)})
      )
      SELECT sal.id, sal.cantidad, sal.costo, sal.grupo,
             (SELECT SUM(l.quantity) FROM "RawMaterialReturnLink" l WHERE l."sourceMovementId" = sal.id) AS "ligadoCantidad",
             (SELECT SUM(l.amount) FROM "RawMaterialReturnLink" l WHERE l."sourceMovementId" = sal.id) AS "ligadoImporte"
        FROM sal ORDER BY sal.grupo, sal."createdAt", sal.id`
  const fondo = salidas.filter(s => s.grupo < 2)

  const suma = (f: (s: Salida) => Prisma.Decimal | null) => fondo.reduce((t, s) => t.add(d(f(s))), new Decimal(0))
  const porAcreditar = Decimal.max(suma(s => s.costo).minus(suma(s => s.ligadoImporte)), 0)
  let pendiente = fondo.reduce((t, s) => t.add(Decimal.max(d(s.cantidad).minus(d(s.ligadoCantidad)), 0)), new Decimal(0))

  const ligas: Liga[] = []
  let falta = cantidad
  for (const s of fondo) {
    const libre = Decimal.max(d(s.cantidad).minus(d(s.ligadoCantidad)), 0)
    if (libre.lte(0) || falta.lte(0)) continue
    const toma = Decimal.min(libre, falta)
    // La liga que completa su salida se lleva exacto lo que le queda: sin centavos de redondeo acumulados.
    const importe = toma.eq(libre) ? Decimal.max(d(s.costo).minus(d(s.ligadoImporte)), 0) : cuatro(toma.mul(d(s.costo)).div(d(s.cantidad)))
    ligas.push({ sourceMovementId: s.id, cantidad: toma, importe })
    falta = falta.minus(toma)
    pendiente = pendiente.minus(toma)
  }

  // El regreso que agota el renglón acredita exacto lo que falta; uno parcial, nunca más que eso. La diferencia va a la última liga
  // (y hacia atrás, sin bajar de 0).
  const nuevo = ligas.reduce((t, l) => t.add(l.importe), new Decimal(0))
  const objetivo = ligas.length && pendiente.lte(0) ? porAcreditar : Decimal.min(nuevo, porAcreditar)
  let ajuste = objetivo.minus(nuevo)
  for (let i = ligas.length - 1; i >= 0 && !ajuste.isZero(); i--) {
    const nuevoImporte = Decimal.max(ligas[i].importe.add(ajuste), 0)
    ajuste = ajuste.minus(nuevoImporte.minus(ligas[i].importe))
    ligas[i].importe = nuevoImporte
  }
  if (falta.gt(0)) ligas.push({ sourceMovementId: null, cantidad: falta, importe: new Decimal(0) })
  return ligas
}

/**
 * Los lotes de un regreso de insumo: uno por costo por unidad (lo acreditado entre lo que regresa, a 4 decimales), en el orden de
 * las ligas; el excedente (la liga sin salida) entra sin costo. Así cada lote vale lo que se acreditó (20 kg en gramos de dos costos
 * ya no entran en UN lote al promedio redondeado, Codex D33 código r2 #5).
 * ponytail: un lote guarda su costo por unidad a 4 decimales; si lo acreditado entre lo que regresa tiene más, su valor difiere de
 * lo acreditado en menos de cantidad × $0.00005.
 */
export function lotesDelRegreso(ligas: Liga[]): Array<{ porUnidad: Decimal; cantidad: Decimal; importe: Decimal; ligas: Liga[] }> {
  const lotes: Array<{ porUnidad: Decimal; cantidad: Decimal; importe: Decimal; ligas: Liga[] }> = []
  for (const l of ligas) {
    const porUnidad = cuatro(l.importe.div(l.cantidad))
    const lote = lotes.find(x => x.porUnidad.eq(porUnidad))
    if (lote) {
      lote.cantidad = lote.cantidad.add(l.cantidad)
      lote.importe = lote.importe.add(l.importe)
      lote.ligas.push(l)
    } else lotes.push({ porUnidad, cantidad: l.cantidad, importe: l.importe, ligas: [l] })
  }
  return lotes
}

/**
 * Los lotes de un regreso juntos en UNO, al promedio de lo acreditado (como D33). Para el insumo en negativo: el lote que entra
 * primero paga la deuda (D14) y, en lotes separados, su orden decidiría el costo de lo que queda (Codex D37 código r3 #3).
 */
export function unSoloLote(lotes: ReturnType<typeof lotesDelRegreso>): ReturnType<typeof lotesDelRegreso>[number] {
  const cantidad = lotes.reduce((t, l) => t.add(l.cantidad), new Decimal(0))
  const importe = lotes.reduce((t, l) => t.add(l.importe), new Decimal(0))
  return { porUnidad: cuatro(importe.div(cantidad)), cantidad, importe, ligas: lotes.flatMap(l => l.ligas) }
}

// ─── B′: la regla de D33, para un artículo que ya regresó en la venta antes de D37 (sin liga) ───

type Fila = {
  salCantidad: Prisma.Decimal | null
  salCosto: Prisma.Decimal | null
  maxUnitario: Prisma.Decimal | null
  antesCantidad: Prisma.Decimal | null
  antesGuardado: Prisma.Decimal | null
  antesSinCosto: Prisma.Decimal | null
}

/**
 * El valor del regreso y su costo por unidad. Piezas a centavos (como las cuenta el costo de ventas: cada movimiento redondeado);
 * insumos a 4 decimales (`costImpact`), el lote al mismo costo por unidad.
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
        SELECT -s.quantity AS cantidad, ${costoDeSalidaDePieza('s')} AS costo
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
        SELECT -s.quantity, ${costoDeSalidaDePieza('s')}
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
  // ponytail: el lote guarda su costo por unidad a 4 decimales; su valor puede diferir del regreso en menos de cantidad × $0.00005.
  return { valor: objetivo, porUnidad: objetivo.div(cantidad).toDecimalPlaces(4, Decimal.ROUND_HALF_UP) }
}
