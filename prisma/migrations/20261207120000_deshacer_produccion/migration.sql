-- hz:ddfcd1d0:D4 (7-dic) · «¿Es otra tanda?» y «Deshacer producción». Aditiva: dos columnas nulas en tablas nuevas o casi y una
-- columna nula en RawMaterial (sin default: sólo cambia el catálogo, no reescribe la tabla).
ALTER TABLE "RawMaterial" ADD COLUMN "lastProductionRunId" TEXT;

ALTER TABLE "InventoryProductionRun" ADD COLUMN "undoneAt" TIMESTAMP(3);
ALTER TABLE "InventoryProductionRun" ADD COLUMN "undoneById" TEXT;

CREATE INDEX "InventoryProductionRun_venueId_createdAt_idx" ON "InventoryProductionRun"("venueId", "createdAt");
