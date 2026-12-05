-- hz:fadcb147:D37 · cada regreso al inventario por un reembolso apunta a la salida exacta de la venta que deshace.
-- Dos tablas nuevas y vacías y una columna opcional en los movimientos (sin valor por omisión: no reescribe filas). Las llaves foráneas toman un candado breve sobre los movimientos; con tope de espera.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "InventoryReturnLink" (
    "id" TEXT NOT NULL,
    "returnMovementId" TEXT NOT NULL,
    "sourceMovementId" TEXT,
    "quantity" DECIMAL(12,3) NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryReturnLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RawMaterialReturnLink" (
    "id" TEXT NOT NULL,
    "returnMovementId" TEXT NOT NULL,
    "sourceMovementId" TEXT,
    "quantity" DECIMAL(12,3) NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RawMaterialReturnLink_pkey" PRIMARY KEY ("id")
);

-- AlterTable: el renglón de lo que un vale por área descontó sin apartado.
ALTER TABLE "InventoryMovement" ADD COLUMN "orderItemId" TEXT;
ALTER TABLE "RawMaterialMovement" ADD COLUMN "orderItemId" TEXT;

-- CreateIndex
CREATE INDEX "InventoryReturnLink_sourceMovementId_idx" ON "InventoryReturnLink"("sourceMovementId");

-- CreateIndex
CREATE UNIQUE INDEX "InventoryReturnLink_returnMovementId_sourceMovementId_key" ON "InventoryReturnLink"("returnMovementId", "sourceMovementId");

-- CreateIndex
CREATE INDEX "RawMaterialReturnLink_sourceMovementId_idx" ON "RawMaterialReturnLink"("sourceMovementId");

-- CreateIndex
CREATE UNIQUE INDEX "RawMaterialReturnLink_returnMovementId_sourceMovementId_key" ON "RawMaterialReturnLink"("returnMovementId", "sourceMovementId");

-- AddForeignKey
ALTER TABLE "InventoryReturnLink" ADD CONSTRAINT "InventoryReturnLink_returnMovementId_fkey" FOREIGN KEY ("returnMovementId") REFERENCES "InventoryMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryReturnLink" ADD CONSTRAINT "InventoryReturnLink_sourceMovementId_fkey" FOREIGN KEY ("sourceMovementId") REFERENCES "InventoryMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawMaterialReturnLink" ADD CONSTRAINT "RawMaterialReturnLink_returnMovementId_fkey" FOREIGN KEY ("returnMovementId") REFERENCES "RawMaterialMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RawMaterialReturnLink" ADD CONSTRAINT "RawMaterialReturnLink_sourceMovementId_fkey" FOREIGN KEY ("sourceMovementId") REFERENCES "RawMaterialMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
