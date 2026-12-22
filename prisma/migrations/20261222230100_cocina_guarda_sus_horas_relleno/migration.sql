-- Historial de cocina (hz:nube0000:na45839e): lo que ya existía toma sus horas de la bitácora. Se puede volver a correr.

-- Cuándo hubo pantalla: en cada estación, de que se prende a que se apaga o se borra (`kitchenDisplaySince` respalda un renglón de bitácora que no se guardó).
WITH pantallas AS MATERIALIZED (
  SELECT "venueId", prende, desde, COALESCE(lead(desde) OVER (PARTITION BY est ORDER BY desde), 'infinity') AS hasta
  FROM (SELECT a."venueId", a."entityId" AS est, a."createdAt" AS desde, COALESCE(a.data->>'enabled' = 'true', false) AS prende FROM "ActivityLog" a
        WHERE a.entity = 'PrintStation' AND a.action IN ('PRINT_STATION_KITCHEN_DISPLAY_SET', 'PRINT_STATION_DELETED')
        UNION ALL SELECT s."venueId", s.id, s."kitchenDisplaySince", true FROM "PrintStation" s WHERE s."kitchenDisplaySince" IS NOT NULL) e
)
UPDATE "KdsOrder" k SET "sentAt" = k."createdAt",
  "hadDisplay" = EXISTS (SELECT 1 FROM pantallas p WHERE p."venueId" = k."venueId" AND p.prende AND k."createdAt" >= p.desde AND k."createdAt" < p.hasta)
WHERE k."hadDisplay" IS NULL;

-- La hora de cada pieza, de la bitácora: la n-ésima es la última marca que pasó de menos de n a n o más. Lo cancelado no las mueve; lo que ya estaba suelto al entrar lleva la de su comanda.
-- Sólo llena lo vacío (si se corre otra vez, la hora del toque se queda) y, como `horaPorPieza`, no guarda ninguna de un producto de más de 999 piezas.
WITH marcas AS (
  SELECT x->>'id' AS renglon, (x->>'revision')::int AS rev, a."createdAt" AS llego, n.*
  FROM "ActivityLog" a CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.data->'items') = 'array' THEN a.data->'items' ELSE '[]' END) x
    CROSS JOIN LATERAL (SELECT (x#>>'{before,READY}')::int + (x#>>'{before,DELIVERED}')::int AS "listasAntes", (x#>>'{after,READY}')::int + (x#>>'{after,DELIVERED}')::int AS "listasDespues",
      (x#>>'{before,PENDING}')::int + (x#>>'{before,PREPARING}')::int + (x#>>'{before,READY}')::int + (x#>>'{before,DELIVERED}')::int AS "sueltasAntes",
      (x#>>'{after,PENDING}')::int + (x#>>'{after,PREPARING}')::int + (x#>>'{after,READY}')::int + (x#>>'{after,DELIVERED}')::int AS "sueltasDespues") n
  WHERE a.entity = 'KdsOrderItem' AND (x#>>'{after,CANCELLED}')::int <= (x#>>'{before,CANCELLED}')::int
), quedo AS (
  SELECT DISTINCT ON (renglon) renglon, "sueltasDespues" AS sueltas, "listasDespues" AS listas FROM marcas ORDER BY renglon, rev DESC
), piezas AS (
  SELECT q.renglon, q.listas, n, COALESCE((array_agg(m.llego ORDER BY m.rev DESC) FILTER (WHERE m."sueltasAntes" < n AND m."sueltasDespues" >= n))[1], k."sentAt") AS suelta,
         (array_agg(m.llego ORDER BY m.rev DESC) FILTER (WHERE m."listasAntes" < n AND m."listasDespues" >= n))[1] AS lista
  FROM quedo q JOIN "KdsOrderItem" i ON i.id = q.renglon AND i.quantity <= 999 JOIN "KdsOrder" k ON k.id = i."kdsOrderId" CROSS JOIN LATERAL generate_series(1, q.sueltas) n JOIN marcas m ON m.renglon = q.renglon
  GROUP BY q.renglon, q.listas, n, k."sentAt"
), horas AS (
  SELECT renglon, array_agg(suelta ORDER BY n) AS sueltas, array_agg(lista ORDER BY n) FILTER (WHERE n <= listas AND lista IS NOT NULL) AS listas FROM piezas GROUP BY renglon
)
UPDATE "KdsOrderItem" i SET "releasedTimes" = CASE WHEN i."releasedTimes" = '{}' THEN h.sueltas ELSE i."releasedTimes" END, "readyTimes" = COALESCE(h.listas, '{}')
FROM horas h WHERE h.renglon = i.id AND cardinality(i."readyTimes") = 0;

-- A qué hora salió en papel: la más vieja que quedó, en la comanda o en la marca que guardó la cola (a las de tiempos sólo les queda ésa). Sólo llena lo vacío.
WITH papel AS (
  SELECT id, "fallbackPrintedAt" AS hora FROM "KdsOrder" WHERE "fallbackPrintedAt" IS NOT NULL
  UNION ALL
  SELECT k.id, m."createdAt" FROM "PosSyncIntent" m JOIN "KdsOrder" k ON k."venueId" = m."venueId" AND k."sourceKey" = m."resultJson"->>'sourceKey'
  WHERE m.type = 'KDS_TICKET_MARK' AND m."resultJson"->>'action' = 'FALLBACK_PRINTED'
)
UPDATE "KdsOrder" k SET "paperAt" = p.hora
FROM (SELECT id, min(hora) AS hora FROM papel GROUP BY id) p WHERE p.id = k.id AND k."paperAt" IS NULL;
