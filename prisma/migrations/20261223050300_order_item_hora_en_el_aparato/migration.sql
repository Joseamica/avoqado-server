-- Historial de cocina (hz:nube0000:na45839e). Va sola: junto con las comandas se cruzaría con un armado en curso, que tiene OrderItem y espera KdsOrder.
ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "sentAt" TIMESTAMP(3);
