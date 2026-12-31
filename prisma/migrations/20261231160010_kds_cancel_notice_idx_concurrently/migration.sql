-- Parcial: casi ninguna comanda lo lleva y la pantalla lo pregunta cada 10 s (hz:0555ee15:D28). CONCURRENTLY y sola en su archivo: no frena las
-- comandas mientras se construye. Si se interrumpe queda INVÁLIDO e IF NOT EXISTS lo saltaría: revisa pg_index.indisvalid, bórralo con
-- DROP INDEX CONCURRENTLY "KdsOrder_cancel_notice_idx", marca la migración como revertida (prisma migrate resolve --rolled-back) y redespliega.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KdsOrder_cancel_notice_idx" ON "KdsOrder"("venueId", "cancelNoticeAt") WHERE "cancelNoticeAt" IS NOT NULL;
