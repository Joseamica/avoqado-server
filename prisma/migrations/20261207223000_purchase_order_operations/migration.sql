CREATE TABLE "PurchaseOrderOperation" (
    "venueId" TEXT NOT NULL,
    "operationId" UUID NOT NULL,
    "requestHash" TEXT NOT NULL,
    "result" JSONB NOT NULL,

    CONSTRAINT "PurchaseOrderOperation_pkey" PRIMARY KEY ("venueId", "operationId"),
    CONSTRAINT "PurchaseOrderOperation_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
