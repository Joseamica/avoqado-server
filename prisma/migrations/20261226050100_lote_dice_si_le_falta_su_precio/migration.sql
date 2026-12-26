-- Si a un lote le falta su precio (hz:77bc0e80:D41). Nula y sin default. En su propia migración: así nunca tiene tomada una tabla
-- mientras espera la otra, que es lo que detendría las ventas.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "StockBatch" ADD COLUMN "priceMissing" BOOLEAN;
