-- hz:e9a77248:D5: relleno de la marca para las cuentas unidas ANTES de que existiera, desde la bitácora de la unión: cada unión
-- deja una fila `ORDERS_MERGED` con la cuenta destino ("entityId") y la de origen (data.sourceOrderId). Sólo con ids exactos: la
-- bitácora es del mismo negocio que el origen, el origen sigue CANCELLED y sin marca, y todas sus bitácoras nombran el MISMO
-- destino. Nunca se lee el texto «Fusionada en …» (una nota con ese texto no es una unión). Una unión sin bitácora sigue contando
-- como cancelada, como hasta hoy. No pisa marcas, no toca "updatedAt" (el listado ordena por él) y se puede correr dos veces.
-- La conciliación del arranque (src/jobs/cuentas-unidas-conciliacion.job.ts) corre este mismo UPDATE sobre las últimas 24 h.
WITH "unionesDeLaBitacora" AS (
  SELECT a."data" ->> 'sourceOrderId' AS "origenId", a."venueId", min(a."entityId") AS "destinoId"
  FROM "ActivityLog" a
  WHERE a."action" = 'ORDERS_MERGED'
    AND a."entity" = 'Order'
    AND a."entityId" IS NOT NULL
    AND a."venueId" IS NOT NULL
  GROUP BY 1, 2
  HAVING count(DISTINCT a."entityId") = 1
)
UPDATE "Order" o
SET "mergedIntoOrderId" = u."destinoId"
FROM "unionesDeLaBitacora" u
WHERE o."id" = u."origenId"
  AND o."venueId" = u."venueId"
  AND o."status" = 'CANCELLED'
  AND o."mergedIntoOrderId" IS NULL
  AND u."destinoId" <> o."id";
