-- hz:de3ca3e4:D1 (v10.2, P2/P7): los avisos pendientes se toman por la marca, no por fecha. Parcial: casi ninguna fila entra.
-- CONCURRENTLY y sola en su archivo: la tabla recibe una escritura por cada cobro en efectivo (Postgres rechaza CONCURRENTLY dentro
-- del lote de varias sentencias que Prisma manda por archivo).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CashDrawerEvent_posteriorAlCierre_pendiente_idx" ON "CashDrawerEvent"("createdAt", "id") WHERE "posteriorAlCierre" = true AND "avisadoAt" IS NULL;
