-- hz:be9ff982:D1: el barrido de vencidos sin llegada. CONCURRENTLY y una sola sentencia por archivo, como 20261120120001 (ahí la receta
-- si se interrumpe: revisa pg_index.indisvalid, DROP INDEX CONCURRENTLY de esa copia, migrate resolve --rolled-back y vuelve a desplegar).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OnlineOrder_status_pickupDeadlineAt_idx" ON "public"."OnlineOrder"("status", "pickupDeadlineAt");
