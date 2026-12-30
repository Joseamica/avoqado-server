-- hz:57ef22f9:D4: desde cuándo hay que revisar el cobro de una liga que sigue sin venta. Aditiva: el SERVIDOR anterior no la lee.
ALTER TABLE "CheckoutSession" ADD COLUMN "chargeReviewAt" TIMESTAMP(3);
