-- hz:5e629f81:D1 · «Cerrar lo que falta»: lo pedido antes del primer cierre (null = nunca se cerró). Aditiva.
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "quantityOrderedOriginal" DECIMAL(12,3);
