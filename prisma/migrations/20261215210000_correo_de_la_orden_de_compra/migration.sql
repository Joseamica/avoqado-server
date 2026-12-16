-- hz:99a60f18:D1 · Cada correo de una orden de compra al proveedor es una fila, guardada antes de llamar a Resend. Aditiva.
CREATE TABLE "PurchaseOrderEmail" (
    "id" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "staffId" TEXT,
    "to" TEXT NOT NULL,
    "orderVersion" TIMESTAMP(3) NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" "PurchaseOrderEmailStatus" NOT NULL DEFAULT 'SENDING',
    "failureReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "revision" INTEGER NOT NULL,
    "confirmedRevision" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PurchaseOrderEmail_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrderEmail_purchaseOrderId_revision_key" ON "PurchaseOrderEmail"("purchaseOrderId", "revision");

-- AddForeignKey
ALTER TABLE "PurchaseOrderEmail" ADD CONSTRAINT "PurchaseOrderEmail_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
