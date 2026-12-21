-- Shake al salir de clase (hz:a5bfc2b4:D1): casi todo pedido guardado NO sale de una reserva, de ahí el índice parcial.
-- CONCURRENTLY y un solo statement por archivo; si se interrumpe, DROP INDEX CONCURRENTLY la copia inválida y repite.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OnlineOrderGuardado_salida_idx"
  ON "OnlineOrderGuardado"("venueId", "createdAt")
  WHERE "salidaDeReservaId" IS NOT NULL;
