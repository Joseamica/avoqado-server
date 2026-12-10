-- hz:de3ca3e4:D1 (v10.2, P2/P7): los avisos pendientes se toman por la marca, no por fecha. Parcial: casi ninguna fila entra.
-- CONCURRENTLY y sola en su archivo: la tabla recibe una escritura por cada cobro en efectivo (Postgres rechaza CONCURRENTLY dentro
-- del lote de varias sentencias que Prisma manda por archivo, así que aquí no cabe un DROP previo).
-- Sin IF NOT EXISTS (Codex v12 r1 #14): si una creación concurrente se interrumpe, deja el índice INVÁLIDO con este nombre; con
-- IF NOT EXISTS el reintento lo daría por bueno en silencio. Así el reintento falla a la vista. Receta: en la base,
-- DROP INDEX CONCURRENTLY IF EXISTS "CashDrawerEvent_posteriorAlCierre_pendiente_idx"; luego
-- prisma migrate resolve --rolled-back 20261209100600_caja_movimiento_posterior_pendiente_idx_concurrently y otra vez deploy.
CREATE INDEX CONCURRENTLY "CashDrawerEvent_posteriorAlCierre_pendiente_idx" ON "CashDrawerEvent"("createdAt", "id") WHERE "posteriorAlCierre" = true AND "avisadoAt" IS NULL;
