-- Planes libres E6 (R38): una compra que se cobra sin la dueña siempre trae su tope (lo que vio, con IVA, en centavos).
-- Las filas con «cobroSinLaDuena» nacen en la migración anterior (default false): ninguna fila existente la incumple.
ALTER TABLE "HybridPurchase"
  ADD CONSTRAINT "HybridPurchase_tope_del_cobro_sin_la_duena"
  CHECK ("cobroSinLaDuena" = false OR "importeMaximoCents" IS NOT NULL);

-- E6: el importe nuevo del correo IMPORTE_CAMBIO viaja en su fila: el reintento de avisos lo manda sin volver a calcularlo.
ALTER TABLE "AvisoDelPlan" ADD COLUMN "importeCents" INTEGER;
