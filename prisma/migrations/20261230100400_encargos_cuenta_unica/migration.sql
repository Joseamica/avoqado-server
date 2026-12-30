-- Encargos, bloque 1a-2 (hz:57ef22f9): una sola cuenta sin cerrar por encargo. La base es la única autoridad: dos personas que abonan a la
-- vez no abren dos cuentas. Pagada o devuelta ya no ocupa su lugar: la siguiente («Adicional de E-0142») entra.
-- No puede encontrar repetidas al crearse: ninguna venta tiene encargo todavía.
-- CONCURRENTLY, un solo statement y sin BEGIN/COMMIT: "Order" se escribe en cada venta.
-- Si se interrumpe deja una copia INVÁLIDA, que IF NOT EXISTS daría por buena. Antes de repetir el despliegue:
--   SELECT indisvalid FROM pg_index WHERE indexrelid = '"Order_workOrder_sin_cerrar_key"'::regclass;
--   DROP INDEX CONCURRENTLY IF EXISTS "Order_workOrder_sin_cerrar_key";  -- sólo si indisvalid = false
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Order_workOrder_sin_cerrar_key" ON "Order" ("workOrderId")
  WHERE "workOrderId" IS NOT NULL AND "paymentStatus" NOT IN ('PAID', 'REFUNDED') AND "status" <> 'CANCELLED';
