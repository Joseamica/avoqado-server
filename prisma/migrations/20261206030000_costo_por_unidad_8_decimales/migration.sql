-- Costo POR UNIDAD con 8 decimales (hz:ca369b5a:D1). Con 4, en unidades chicas el costo se deformaba: un insumo en miligramos a
-- $40 el kilo ($0.00004/mg) se guardaba en $0.0000, y en gramos o mililitros de menos de $0.10 el promedio se movía 0.05–0.5 %.
-- Mismo tope que antes (6 enteros: < $1,000,000), más escala. Los totales en pesos (costImpact, recetas) se quedan en 4.
--
-- Ensanche sin pérdida: todo valor de numeric(10,4) cabe exacto en numeric(14,8). Cambiar la escala reescribe la tabla con candado
-- exclusivo; en producción son tablas chicas (5-dic: StockBatch 495 filas, RawMaterial 265, SupplierPricing 32, las otras
-- dos con 1). Ninguna vista, regla ni CHECK depende de estas columnas.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "RawMaterial"
  ALTER COLUMN "costPerUnit" SET DATA TYPE DECIMAL(14,8),
  ALTER COLUMN "avgCostPerUnit" SET DATA TYPE DECIMAL(14,8);

ALTER TABLE "StockBatch" ALTER COLUMN "costPerUnit" SET DATA TYPE DECIMAL(14,8);

ALTER TABLE "InterVenueTransferAllocation" ALTER COLUMN "costPerUnit" SET DATA TYPE DECIMAL(14,8);

ALTER TABLE "PurchaseOrderItem" ALTER COLUMN "unitPrice" SET DATA TYPE DECIMAL(14,8);

-- El precio del proveedor es por unidad del insumo y la reposición lo copia a la orden (Codex D1 código r2 #4: con 4, un costo de
-- $0.00004/g quedaba en $0 y la orden de reposición salía en $0). 5-dic: 32 filas, ninguna en 0.
ALTER TABLE "SupplierPricing" ALTER COLUMN "pricePerUnit" SET DATA TYPE DECIMAL(14,8);

COMMIT;
