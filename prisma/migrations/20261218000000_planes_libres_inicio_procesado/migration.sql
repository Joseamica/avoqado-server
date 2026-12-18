-- Planes libres (Codex b1d r4 #3): el barrido también atiende los INICIOS. Un contrato futuro que empieza después de que el negocio pasó
-- a Gratis dejaba `Venue.planTier` en Gratis durante el periodo pagado: nadie volvía a sincronizarlo al llegar su `startsAt`.
-- Aditiva: una columna opcional, su relleno y un índice parcial de los pendientes (Prisma no lo expresa; anotado en el modelo).

ALTER TABLE "ContratoLocal" ADD COLUMN "inicioProcesadoEn" TIMESTAMP(3);

-- Los que ya empezaron se sincronizaron al crearse (el escritor escribe el tier en ese momento).
UPDATE "ContratoLocal" SET "inicioProcesadoEn" = "startsAt" WHERE "startsAt" <= (NOW() AT TIME ZONE 'UTC');

-- Tabla chica (contratos locales nuevos): sin CONCURRENTLY.
CREATE INDEX "ContratoLocal_inicioPendiente_idx" ON "ContratoLocal" ("startsAt")
  WHERE "inicioProcesadoEn" IS NULL AND "endedAt" IS NULL;
