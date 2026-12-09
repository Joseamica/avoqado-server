-- hz:b269897f:D1 (founder 8-dic, «A»): la última entrega de cada renglón de una orden de compra, para que el SERVIDOR pregunte
-- «¿Son otras?» cuando alguien vuelve a capturar lo mismo a los pocos minutos. La escribe un trigger: así la ven TODOS los caminos que
-- suben «Recibido» (tablet, panel, «Recibir todo», factura, chatbot), también los que se agreguen después. Bajar «Recibido» (una
-- corrección, «Dañado», «No recibido») la borra: lo que viene después ya no es la misma entrega.
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "lastReceiptAt" TIMESTAMP(3), ADD COLUMN "lastReceiptQuantity" DECIMAL(12,3);

CREATE OR REPLACE FUNCTION "PurchaseOrderItem_ultima_recepcion"() RETURNS trigger AS $$
BEGIN
  IF NEW."quantityReceived" > OLD."quantityReceived" THEN
    -- UTC, como lo que escribe Prisma.
    NEW."lastReceiptAt" := (now() AT TIME ZONE 'UTC');
    NEW."lastReceiptQuantity" := NEW."quantityReceived" - OLD."quantityReceived";
  ELSIF NEW."quantityReceived" < OLD."quantityReceived" THEN
    NEW."lastReceiptAt" := NULL;
    NEW."lastReceiptQuantity" := NULL;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PurchaseOrderItem_ultima_recepcion"
  BEFORE UPDATE OF "quantityReceived" ON "PurchaseOrderItem"
  FOR EACH ROW EXECUTE FUNCTION "PurchaseOrderItem_ultima_recepcion"();
