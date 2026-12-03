-- hz:e9a77248:D5: relleno de la marca para las cuentas unidas ANTES de que existiera. Su única huella es el texto exacto que deja
-- `mergeOrdersInTransaction` en el origen: «Fusionada en <número de la cuenta destino>». Se marca con la cuenta del MISMO negocio
-- cuyo número es exactamente ese texto, y sólo si hay UNA (el número no es único por negocio). Si hay cero o varias, se queda sin
-- marca y sigue contando como cancelada, como hasta hoy: nunca se adivina. No pisa una marca existente (se puede correr dos veces)
-- y no toca "updatedAt" (el listado ordena por él). Candados: el UPDATE sólo bloquea las filas que marca (cuentas canceladas que
-- nadie escribe) y VALIDATE toma SHARE UPDATE EXCLUSIVE, que no frena lecturas ni escrituras de "Order".
WITH "unidas" AS (
  SELECT o."id", o."venueId", substr(o."specialRequests", length('Fusionada en ') + 1) AS "numeroDestino"
  FROM "Order" o
  WHERE o."status" = 'CANCELLED'
    AND o."mergedIntoOrderId" IS NULL
    AND left(o."specialRequests", length('Fusionada en ')) = 'Fusionada en '
),
"conUnSoloDestino" AS (
  SELECT u."id", min(d."id") AS "destinoId"
  FROM "unidas" u
  JOIN "Order" d ON d."venueId" = u."venueId" AND d."orderNumber" = u."numeroDestino" AND d."id" <> u."id"
  GROUP BY u."id"
  HAVING count(*) = 1
)
UPDATE "Order" o
SET "mergedIntoOrderId" = c."destinoId"
FROM "conUnSoloDestino" c
WHERE o."id" = c."id";

ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_mergedIntoOrderId_fkey";
