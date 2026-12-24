-- Shake al salir de clase (hz:a5bfc2b4:D1): «Mi cuenta» busca lo que ELLA apuntó para una salida (vivo, o ya cuenta) sin recorrer los
-- guardados de todo el negocio. Índice PARCIAL: los pedidos guardados normales no entran. CONCURRENTLY y en una sola sentencia; si se
-- interrumpe, DROP INDEX CONCURRENTLY de la copia inválida y reintenta.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "OnlineOrderGuardado_customerId_salida_idx"
  ON "OnlineOrderGuardado"("customerId")
  WHERE "salidaDeReservaId" IS NOT NULL;
