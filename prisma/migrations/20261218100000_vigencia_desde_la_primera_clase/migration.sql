-- Vigencia del paquete desde la primera clase (hz:79185340:D6).
--
-- Dos columnas nuevas, sin llenar nada: ninguna compra existente cambia. El interruptor del paquete nace apagado y
-- `daysFromFirstClass` nulo es una compra normal. Un default constante no reescribe la tabla en PostgreSQL 11+.
ALTER TABLE "CreditPack" ADD COLUMN "validityStartsOnFirstClass" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CreditPackPurchase" ADD COLUMN "daysFromFirstClass" INTEGER;
