-- CEDIS fase 2 (hz:5e629f81:D4): surtir en presentación, con área, precio y ubicación. Todo opcional: las filas de hoy quedan en NULL y
-- se comportan igual.
ALTER TABLE "RawMaterialPresentation" ADD COLUMN "transferPrice" DECIMAL(12,2);
ALTER TABLE "RawMaterialPresentation"
  ADD CONSTRAINT "RawMaterialPresentation_transferPrice_no_negativo" CHECK ("transferPrice" IS NULL OR "transferPrice" >= 0);

ALTER TABLE "RawMaterial" ADD COLUMN "storageLocation" TEXT;

ALTER TABLE "InterVenueTransferItem"
  ADD COLUMN "presentationName" TEXT,
  ADD COLUMN "presentationFactor" DECIMAL(14,6),
  ADD COLUMN "presentationQuantityRequested" DECIMAL(12,3),
  ADD COLUMN "presentationQuantityDispatched" DECIMAL(12,3),
  ADD COLUMN "presentationQuantityReceived" DECIMAL(12,3),
  ADD COLUMN "unitPrice" DECIMAL(12,2),
  ADD COLUMN "destinationArea" TEXT,
  ADD COLUMN "rawMaterialName" TEXT,
  ADD COLUMN "storageLocation" TEXT;

-- Nombre, factor y lo pedido van juntos o ninguno; lo despachado, lo recibido y el precio sólo con presentación.
ALTER TABLE "InterVenueTransferItem"
  ADD CONSTRAINT "InterVenueTransferItem_presentacion_completa" CHECK (
    ("presentationName" IS NULL AND "presentationFactor" IS NULL AND "presentationQuantityRequested" IS NULL
      AND "presentationQuantityDispatched" IS NULL AND "presentationQuantityReceived" IS NULL AND "unitPrice" IS NULL)
    OR ("presentationName" IS NOT NULL AND "presentationFactor" > 0 AND "presentationQuantityRequested" > 0
      AND ("unitPrice" IS NULL OR "unitPrice" >= 0))
  );

-- El mismo insumo puede ir varias veces en un traslado (a otra área o en otra presentación): cada renglón es su propia línea.
DROP INDEX "InterVenueTransferItem_transferId_sourceRawMaterialId_desti_key";
CREATE INDEX "InterVenueTransferItem_transferId_idx" ON "InterVenueTransferItem"("transferId");

-- Lo que ya salió conserva el nombre que hoy tiene su insumo: sin esto, la remisión de un folio de antes cambiaría sola al renombrarlo.
UPDATE "InterVenueTransferItem" i
SET "rawMaterialName" = rm."name"
FROM "RawMaterial" rm, "InterVenueTransfer" t
WHERE rm."id" = i."sourceRawMaterialId" AND t."id" = i."transferId" AND t."dispatchedAt" IS NOT NULL;
