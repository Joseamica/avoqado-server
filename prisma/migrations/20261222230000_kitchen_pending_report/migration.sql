-- Las comandas de cocina que cada aparato todavía debe (hz:ffa5d034:D3). Tabla nueva: no toca datos.
SET lock_timeout = '5s';

CREATE TABLE "KitchenPendingReport" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "deviceId" VARCHAR(128) NOT NULL,
    "rev" BIGINT NOT NULL,
    "total" INTEGER NOT NULL,
    "stations" JSONB NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KitchenPendingReport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "KitchenPendingReport_venueId_deviceId_key" ON "KitchenPendingReport"("venueId", "deviceId");

ALTER TABLE "KitchenPendingReport" ADD CONSTRAINT "KitchenPendingReport_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
