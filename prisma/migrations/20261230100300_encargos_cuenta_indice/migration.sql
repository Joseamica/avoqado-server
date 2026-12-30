-- Encargos, bloque 1a-2 (hz:57ef22f9): las cuentas de un encargo. Parcial: las demás ventas no entran ni lo pagan al escribirse.
-- CONCURRENTLY, un solo statement y sin BEGIN/COMMIT: "Order" se escribe en cada venta.
-- Si se interrumpe deja una copia INVÁLIDA, que IF NOT EXISTS daría por buena. Antes de repetir el despliegue:
--   SELECT indisvalid FROM pg_index WHERE indexrelid = '"Order_workOrderId_idx"'::regclass;
--   DROP INDEX CONCURRENTLY IF EXISTS "Order_workOrderId_idx";  -- sólo si indisvalid = false
--   npx prisma migrate resolve --rolled-back 20261230100300_encargos_cuenta_indice
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_workOrderId_idx" ON "Order" ("workOrderId") WHERE "workOrderId" IS NOT NULL;
