-- hz:ddfcd1d0:D4 · «Lo hacemos aquí» en el insumo y las corridas de «Registrar producción».
-- Columna con default constante: en Postgres 11+ sólo cambia el catálogo (no reescribe la tabla).
ALTER TABLE "RawMaterial" ADD COLUMN "producedInHouse" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "InventoryProductionRun" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryProductionRun_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InventoryProductionRun_venueId_idempotencyKey_key" ON "InventoryProductionRun"("venueId", "idempotencyKey");

ALTER TABLE "InventoryProductionRun" ADD CONSTRAINT "InventoryProductionRun_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
