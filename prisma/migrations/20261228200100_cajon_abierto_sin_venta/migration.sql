-- «Abrir cajón» sin una venta (hz:e255fb63:D1): quién, cuándo, en qué aparato y quién lo autorizó. Tabla nueva y vacía: no toca nada de hoy.
CREATE TYPE "CashDrawerNoSaleResult" AS ENUM ('SENT', 'FAILED', 'UNKNOWN');

CREATE TABLE "CashDrawerNoSaleOpen" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "localId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "staffName" TEXT NOT NULL,
    "authorizedByStaffVenueId" TEXT,
    "authorizedByName" TEXT,
    "uploadedByStaffId" TEXT,
    "uploadedByName" TEXT,
    "deviceUid" TEXT,
    "result" "CashDrawerNoSaleResult" NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "openedAtIsArrival" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashDrawerNoSaleOpen_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CashDrawerNoSaleOpen_venueId_localId_key" ON "CashDrawerNoSaleOpen"("venueId", "localId");
CREATE INDEX "CashDrawerNoSaleOpen_venueId_openedAt_idx" ON "CashDrawerNoSaleOpen"("venueId", "openedAt");

ALTER TABLE "CashDrawerNoSaleOpen" ADD CONSTRAINT "CashDrawerNoSaleOpen_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
