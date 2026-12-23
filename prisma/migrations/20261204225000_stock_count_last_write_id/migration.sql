-- hz:fadcb147:D35: el último envío del aparato aceptado en un conteo, para reconocer que el mismo envío sigue escribiendo
-- encima de lo que él mismo dejó tras perder una respuesta. Columnas que admiten nulos, sin valor por omisión: no reescribe
-- la tabla ni toca filas existentes.
ALTER TABLE "StockCount" ADD COLUMN "lastWriteId" TEXT;
ALTER TABLE "StockCount" ADD COLUMN "lastWriteBase" INTEGER;
ALTER TABLE "StockCount" ADD COLUMN "lastWriteRevision" INTEGER;
ALTER TABLE "StockCount" ADD COLUMN "lastWriteSeq" INTEGER;
