-- Historial de cocina (hz:nube0000:na45839e): la comanda y cada pieza guardan su hora cuando pasa, y lo cancelado queda en su propia tabla.
-- Sólo agrega: el servidor anterior no lee ni escribe nada de esto. Se puede volver a correr.
-- lock_timeout (molde 20261028100000): si una lectura larga tiene una de estas tablas, falla a los 5 s en vez de dejar las ventas formadas
-- detrás. OrderItem va al final: su candado queda tomado hasta el COMMIT.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "KdsOrder" ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN IF NOT EXISTS "tableNumber" TEXT,
ADD COLUMN IF NOT EXISTS "stationName" TEXT,
ADD COLUMN IF NOT EXISTS "hadDisplay" BOOLEAN,
ADD COLUMN IF NOT EXISTS "paperAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "KdsOrderItem" ADD COLUMN IF NOT EXISTS "releasedTimes" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
ADD COLUMN IF NOT EXISTS "readyTimes" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[];

-- CreateTable
CREATE TABLE IF NOT EXISTS "KdsCancelledOrder" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "orderId" TEXT,
    "orderNumber" TEXT NOT NULL,
    "orderType" TEXT NOT NULL,
    "sourceKey" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "printStationId" TEXT,
    "stationName" TEXT,
    "tableNumber" TEXT,
    "hadDisplay" BOOLEAN,
    "items" JSONB NOT NULL,

    CONSTRAINT "KdsCancelledOrder_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KdsCancelledOrder_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "KdsCancelledOrder_printStationId_fkey" FOREIGN KEY ("printStationId") REFERENCES "PrintStation"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "KdsCancelledOrder_venueId_sentAt_idx" ON "KdsCancelledOrder"("venueId", "sentAt");

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMP(3);
