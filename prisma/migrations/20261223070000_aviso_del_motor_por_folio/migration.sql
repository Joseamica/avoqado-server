-- POS → TPV con el motor propio (hz:4583764e:D4): el aviso de Blumon de una venta (y su reverso) se busca por NUESTRO folio de 32 hex.
-- Parcial: AngelPay y las ventas del SDK de Blumon (UUID con guiones) no entran. Una consulta lo usa sólo si repite las dos condiciones.
-- CONCURRENTLY y sola en su archivo: no frena los avisos mientras se construye, y PostgreSQL la rechaza en un lote de varias sentencias. Si
-- se interrumpe, el índice queda INVÁLIDO e IF NOT EXISTS lo saltaría al reintentar: revisa pg_index.indisvalid, bórralo con
-- DROP INDEX CONCURRENTLY "ProviderEventLog_folio_del_motor_idx", marca la migración como revertida (prisma migrate resolve --rolled-back) y
-- vuelve a desplegar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ProviderEventLog_folio_del_motor_idx" ON "ProviderEventLog" (("payload"->>'reference')) WHERE "provider" = 'PAYMENT_PROCESSOR' AND ("payload"->>'reference') ~ '^[0-9a-f]{32}$';
