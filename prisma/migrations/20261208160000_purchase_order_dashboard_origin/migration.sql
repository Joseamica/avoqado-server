ALTER TABLE "PurchaseOrder" ADD COLUMN "createdInDashboard" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "PurchaseOrder_recent_dashboard_idx"
ON "PurchaseOrder"("venueId", "supplierId", "createdInDashboard", "createdAt");
