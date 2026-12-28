-- Historial de cocina (hz:nube0000:na45839e): las comandas de un periodo, por la hora en que se mandaron.
-- CONCURRENTLY y sola en su archivo: no frena las comandas mientras se construye, y PostgreSQL la rechaza en un lote de varias sentencias. Si
-- se interrumpe, el índice queda INVÁLIDO e IF NOT EXISTS lo saltaría al reintentar: revisa pg_index.indisvalid, bórralo con
-- DROP INDEX CONCURRENTLY "KdsOrder_venueId_sentAt_idx", marca la migración como revertida (prisma migrate resolve --rolled-back) y vuelve a
-- desplegar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KdsOrder_venueId_sentAt_idx" ON "KdsOrder"("venueId", "sentAt");
