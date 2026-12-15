-- CEDIS fase 1 (hz:8c61d087:D1): «Empaque vacío» de una presentación del insumo, en su unidad base. Opcional: las filas de hoy
-- quedan en NULL y se comportan igual.
ALTER TABLE "RawMaterialPresentation" ADD COLUMN "tareWeight" DECIMAL(14,6);

ALTER TABLE "RawMaterialPresentation"
  ADD CONSTRAINT "RawMaterialPresentation_tareWeight_no_negativo" CHECK ("tareWeight" IS NULL OR "tareWeight" >= 0);

-- Peso variable (v4.1): la primera entrega pesada de un renglón en cajas. NULL en todas las filas de hoy: se comportan igual.
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "weighedAt" TIMESTAMP(3);
