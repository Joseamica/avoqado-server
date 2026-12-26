-- Lo que se debe por ventas sin existencia y su costo provisional, y si a un lote le falta su precio (hz:77bc0e80:D41).
-- Nulas y sin default: no reescribe las tablas.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "RawMaterial" ADD COLUMN "negativeStockQuantity" DECIMAL(12,3), ADD COLUMN "negativeStockValue" DECIMAL(18,2);

ALTER TABLE "StockBatch" ADD COLUMN "priceMissing" BOOLEAN;
