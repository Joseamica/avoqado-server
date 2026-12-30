-- Parcial: sólo los cobros mandados que siguen sin venta (los que lee el barrido cada 5 min).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "CheckoutSession_charge_review_idx" ON "CheckoutSession" ("chargeReviewAt") WHERE "paymentId" IS NULL AND "chargeReviewAt" IS NOT NULL;
