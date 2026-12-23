-- hz:9509ef76:D2: forma de pago del SAT comprobada por el dueño en un cobro de una app (Rappi, Uber Eats, DiDi Food).
-- Aditiva y nullable: ningún lector viejo la ve.
ALTER TABLE "Payment" ADD COLUMN "formaPagoComprobada" VARCHAR(2);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_formaPagoComprobada_valida" CHECK ("formaPagoComprobada" IS NULL OR "formaPagoComprobada" IN ('04', '28', '31'));
