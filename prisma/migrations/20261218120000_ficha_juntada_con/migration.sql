-- D13 (hz:95925cb6:D13): una ficha de cliente que se juntó con otra apunta a la que quedó. Sólo agrega: columna nula, su llave
-- foránea a la misma tabla (al borrar la que quedó, se pone en nulo) y su índice. Ninguna fila existente cambia.
ALTER TABLE "Customer" ADD COLUMN "juntadaConId" TEXT;

CREATE INDEX "Customer_juntadaConId_idx" ON "Customer"("juntadaConId");

ALTER TABLE "Customer" ADD CONSTRAINT "Customer_juntadaConId_fkey" FOREIGN KEY ("juntadaConId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
