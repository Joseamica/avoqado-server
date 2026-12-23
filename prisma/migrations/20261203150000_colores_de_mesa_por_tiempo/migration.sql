-- Colores de mesa por tiempo: columnas aditivas con default (las filas existentes quedan prendidas, 45/90 min).
ALTER TABLE "VenueSettings"
  ADD COLUMN "tableTimeColorsEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "tableTimeOrangeMinutes" INTEGER NOT NULL DEFAULT 45,
  ADD COLUMN "tableTimeRedMinutes" INTEGER NOT NULL DEFAULT 90,
  ADD COLUMN "tableTimeColorsRevision" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "VenueSettings_tableTimeRed_gt_orange_check" CHECK ("tableTimeRedMinutes" > "tableTimeOrangeMinutes");
