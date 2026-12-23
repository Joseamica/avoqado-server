-- Medición, SÓLO LECTURA: ventas por pieza sin costo guardado (hz:7dc9092c:D21).
--
-- Desde hz:7dc9092c:D1 cada venta por pieza guarda en su InventoryMovement SALE el Product.cost vigente. Lo vendido antes
-- tiene "unitCost" vacío y suma $0 al costo de ventas. Esto cuenta, por negocio (id) y mes del negocio (su zona horaria):
--   sin_costo           movimientos SALE con "unitCost" vacío;
--   rellenables         de ésos, cuántos tienen hoy Product.cost > 0 (los que llenaría la opción «b»);
--   producto_sin_costo  cuántos no se pueden llenar: el producto no tiene costo (vacío o $0);
--   costo_que_sumaria   lo que subiría «Costo de ventas» de ese mes con el costo de HOY, en pesos, redondeado por movimiento
--                       como lo suma el sistema y SIN las ventas que después se cancelaron (el costo de ventas no las cuenta);
--   mes_cerrado         si el mes está cerrado en contabilidad (no se toca).
-- Sin nombres: sólo ids. Para correrla: psql "<url>" -f scripts/sql/medir-costo-de-ventas-por-pieza.sql

WITH mov AS (
  SELECT i."venueId",
         to_char((im."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE COALESCE(NULLIF(v.timezone, ''), 'America/Mexico_City'), 'YYYY-MM') AS mes,
         im.quantity,
         p.cost,
         -- Misma regla que computePeriodCogsCents: la salida que una cancelación devolvió no cuenta.
         (im.quantity < 0 AND EXISTS (
            SELECT 1
              FROM "InventoryPostingLine" l
              JOIN "InventoryPosting" s ON s.id = l."postingId" AND s."effectKind" = 'SALE'
              JOIN "InventoryPosting" c
                ON c."venueId" = s."venueId" AND c."sourceKind" = s."sourceKind" AND c."sourceId" = s."sourceId" AND c."effectKind" = 'CANCELLATION'
             WHERE l.id = im."postingLineId" AND im."createdAt" <= c."createdAt")) AS cancelada
    FROM "InventoryMovement" im
    JOIN "Inventory" i ON i.id = im."inventoryId"
    JOIN "Product" p ON p.id = i."productId"
    JOIN "Venue" v ON v.id = i."venueId"
   WHERE im.type = 'SALE'
     AND im."unitCost" IS NULL
),
-- Contribuyente del negocio, como resolveScopeOrNull: el RFC de su primer emisor, si no el del negocio.
alcance AS (
  SELECT v.id AS "venueId",
         v."organizationId",
         UPPER(TRIM(COALESCE((SELECT e.rfc FROM "FiscalEmisor" e WHERE e."venueId" = v.id ORDER BY e."createdAt" ASC LIMIT 1), v.rfc, ''))) AS rfc
    FROM "Venue" v
   WHERE v.id IN (SELECT DISTINCT "venueId" FROM mov)
)
SELECT m."venueId"                                                                   AS negocio,
       m.mes,
       COUNT(*)                                                                      AS sin_costo,
       COUNT(*) FILTER (WHERE m.cost > 0)                                            AS rellenables,
       COUNT(*) FILTER (WHERE m.cost IS NULL OR m.cost <= 0)                         AS producto_sin_costo,
       COALESCE(SUM(ROUND(ABS(m.quantity) * m.cost, 2)) FILTER (WHERE m.cost > 0 AND NOT m.cancelada), 0) AS costo_que_sumaria,
       COALESCE(BOOL_OR(l.status = 'CLOSED'), false)                                 AS mes_cerrado
  FROM mov m
  JOIN alcance a ON a."venueId" = m."venueId"
  LEFT JOIN "AccountingPeriodLock" l
         ON a.rfc <> '' AND l."organizationId" = a."organizationId" AND l.rfc = a.rfc AND l.period = m.mes
 GROUP BY m."venueId", m.mes
 ORDER BY m."venueId", m.mes;
