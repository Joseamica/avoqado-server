-- Paquete en el folio (hz:433063d4:D18, Task 13): el dinero del paquete apartado en la cuenta.
-- · Tres tablas nuevas y vacías (lo absorbido, el aviso de la terminal y «Ya se devolvió por fuera») y una columna nula en la compra
--   (la decisión de la puerta). Sin valores por defecto que reescriban tablas.
-- · ADD CONSTRAINT toma un candado sobre "Order" y "Venue" hasta el COMMIT; con lock_timeout (molde 20261028100000) la migración falla
--   a los 5 s en vez de dejar las ventas formadas detrás.
-- · Al final, los renglones retenidos que ya existan (`CREDIT_PACK_LINE_HELD`) reciben su negocio en la columna y su folio.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "CreditPackPurchase" ADD COLUMN "refundDecision" JSONB;

-- CreateTable
CREATE TABLE "FolioPackAbsorption" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "absorbedCents" INTEGER NOT NULL,
    "faltanteVistoCents" INTEGER NOT NULL,
    "staffId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FolioPackAbsorption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FolioPackNotice" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "refundPaymentId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dismissedAt" TIMESTAMP(3),
    "dismissedByStaffId" TEXT,

    CONSTRAINT "FolioPackNotice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalRefundCapture" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "originalPaymentId" TEXT NOT NULL,
    "receiptNumber" TEXT,
    "description" TEXT,
    "staffId" TEXT NOT NULL,
    "refundPaymentIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalRefundCapture_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FolioPackAbsorption_orderId_key" ON "FolioPackAbsorption"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "FolioPackNotice_refundPaymentId_key" ON "FolioPackNotice"("refundPaymentId");

-- CreateIndex
CREATE INDEX "FolioPackNotice_orderId_dismissedAt_idx" ON "FolioPackNotice"("orderId", "dismissedAt");

-- CreateIndex
CREATE INDEX "ExternalRefundCapture_orderId_idx" ON "ExternalRefundCapture"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalRefundCapture_originalPaymentId_receiptNumber_key" ON "ExternalRefundCapture"("originalPaymentId", "receiptNumber");

-- AddForeignKey
ALTER TABLE "FolioPackAbsorption" ADD CONSTRAINT "FolioPackAbsorption_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FolioPackAbsorption" ADD CONSTRAINT "FolioPackAbsorption_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FolioPackNotice" ADD CONSTRAINT "FolioPackNotice_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FolioPackNotice" ADD CONSTRAINT "FolioPackNotice_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRefundCapture" ADD CONSTRAINT "ExternalRefundCapture_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalRefundCapture" ADD CONSTRAINT "ExternalRefundCapture_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Los retenidos de antes: el negocio en su columna (sin él la bandeja dice «Sin negocio») y el folio de su cuenta.
UPDATE "MoneyAnomaly"
SET "venueId" = "expectedState"->>'venueId'
WHERE category = 'CREDIT_PACK_LINE_HELD' AND "venueId" IS NULL AND NULLIF("expectedState"->>'venueId', '') IS NOT NULL;

UPDATE "MoneyAnomaly" m
SET "expectedState" = m."expectedState" || jsonb_build_object('folio', o."orderNumber")
FROM "Order" o
WHERE m.category = 'CREDIT_PACK_LINE_HELD'
  AND NOT (m."expectedState" ? 'folio')
  AND o.id = m."expectedState"->>'orderId';
