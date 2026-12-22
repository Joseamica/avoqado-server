-- Separar cuenta, «T-S» (hz:cf2c4372:D4): una aplicación (descuento de cuenta y cargo por servicio) con importes por producto, y el
-- registro de cada separación. Sólo columnas nuevas, opcionales y sin default, una tabla nueva y sus índices: SIN backfill (las filas de
-- antes quedan en null y se leen como hoy). El índice de PosSyncIntent va en la migración siguiente, con CONCURRENTLY.

-- AlterTable
ALTER TABLE "CouponRedemption" ADD COLUMN     "aplicacionId" TEXT;

-- AlterTable
ALTER TABLE "OrderDiscount" ADD COLUMN     "aplicacionId" TEXT,
ADD COLUMN     "beneficiarioCustomerId" TEXT,
ADD COLUMN     "nacioEnOrderId" TEXT;

-- AlterTable
ALTER TABLE "OrderServiceCharge" ADD COLUMN     "aplicacionId" TEXT,
ADD COLUMN     "renglones" JSONB;

-- AlterTable
ALTER TABLE "PosSyncIntent" ADD COLUMN     "localRefCreado" VARCHAR(64),
ADD COLUMN     "origenOrderId" TEXT;

-- CreateTable
CREATE TABLE "SeparacionDeCuenta" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "sourceOrderId" TEXT NOT NULL,
    "newOrderId" TEXT NOT NULL,
    "newLocalOrderId" VARCHAR(64),
    "movidos" TEXT[],
    "respuesta" JSONB NOT NULL,
    "huellaOrigen" TEXT NOT NULL,
    "huellaNueva" TEXT NOT NULL,
    "antes" JSONB NOT NULL,
    "deshechaAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SeparacionDeCuenta_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SeparacionDeCuenta_newOrderId_key" ON "SeparacionDeCuenta"("newOrderId");

-- CreateIndex
CREATE INDEX "SeparacionDeCuenta_venueId_sourceOrderId_idx" ON "SeparacionDeCuenta"("venueId", "sourceOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "SeparacionDeCuenta_venueId_newLocalOrderId_key" ON "SeparacionDeCuenta"("venueId", "newLocalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "CouponRedemption_aplicacionId_key" ON "CouponRedemption"("aplicacionId");

-- CreateIndex
CREATE INDEX "OrderDiscount_aplicacionId_idx" ON "OrderDiscount"("aplicacionId");
