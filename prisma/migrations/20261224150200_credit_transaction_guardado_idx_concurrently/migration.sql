-- Los movimientos de crédito de un pedido guardado (hz:a5bfc2b4:D1). CONCURRENTLY y sola en su archivo: no frena los canjes mientras se
-- construye, y PostgreSQL la rechaza en un lote de varias sentencias. Si se interrumpe, el índice queda INVÁLIDO e IF NOT EXISTS lo saltaría
-- al reintentar: revisa pg_index.indisvalid, bórralo con DROP INDEX CONCURRENTLY "CreditTransaction_guardadoId_idx", marca la migración como
-- revertida (prisma migrate resolve --rolled-back) y vuelve a desplegar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CreditTransaction_guardadoId_idx" ON "CreditTransaction"("guardadoId");
