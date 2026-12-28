-- hz:310453f8:D2: la caja puede quitar un producto de un vale por área, o bajarle piezas, sin quitar el vale completo.
-- Aditiva y sin relleno: lo vivo sigue en las columnas de hoy; aquí queda lo que el renglón traía al emitirse, sólo cuando la caja lo cambia.
ALTER TABLE "AreaTicketLine"
  ADD COLUMN "issuedQuantity" DECIMAL(12,3),
  ADD COLUMN "issuedDiscountAmount" DECIMAL(12,2),
  ADD COLUMN "issuedTotal" DECIMAL(12,2);

ALTER TABLE "AreaTicketInventoryReservation" ADD COLUMN "issuedQuantityBaseUnits" DECIMAL(12,3);
