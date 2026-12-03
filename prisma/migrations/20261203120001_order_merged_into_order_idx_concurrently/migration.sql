-- hz:e9a77248:D5: índice de la marca de unión (lo usa el ON DELETE SET NULL al borrar una cuenta destino). CONCURRENTLY: "Order"
-- recibe escrituras en cada cobro y un CREATE INDEX normal las frenaría mientras se construye. Una sola sentencia por archivo:
-- Prisma manda el archivo como un lote y PostgreSQL rechaza CONCURRENTLY dentro de su transacción implícita. Si se interrumpe, el
-- índice queda INVÁLIDO e IF NOT EXISTS lo saltaría al reintentar: revisa pg_index.indisvalid, borra sólo esa copia con
-- DROP INDEX CONCURRENTLY "Order_mergedIntoOrderId_idx", marca la migración como revertida (prisma migrate resolve --rolled-back) y
-- vuelve a desplegar. Sin el índice todo da lo mismo, sólo más lento al borrar.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_mergedIntoOrderId_idx" ON "Order"("mergedIntoOrderId");
