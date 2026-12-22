-- hz:b7db38c8:D2 — «¿qué cuentas se juntaron en ésta?» (`cuentasUnidasEn`, en el detalle de la cuenta del POS).
--
-- Parcial: sólo las cuentas unidas (muy pocas). Prisma no lo expresa; queda anotado en el modelo `Order`.
-- CONCURRENTLY, un statement por archivo, sin BEGIN/COMMIT (precedente: 20261216180000).
--
-- RUNBOOK si falla a medias: un índice INVÁLIDO bloquea el reintento:
--   SELECT indisvalid FROM pg_index WHERE indexrelid = '"Order_mergedIntoOrderId_idx"'::regclass;
--   DROP INDEX CONCURRENTLY IF EXISTS "Order_mergedIntoOrderId_idx";  -- sólo si indisvalid = false, y volver a desplegar
CREATE INDEX CONCURRENTLY "Order_mergedIntoOrderId_idx"
  ON "Order" ("mergedIntoOrderId")
  WHERE "mergedIntoOrderId" IS NOT NULL;
