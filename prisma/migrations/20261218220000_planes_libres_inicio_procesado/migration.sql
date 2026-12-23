-- Planes libres (Codex b1d r4 #3): el barrido también atiende los INICIOS. Un contrato futuro que empieza después de que el negocio pasó
-- a Gratis dejaba `Venue.planTier` en Gratis durante el periodo pagado: nadie volvía a sincronizarlo al llegar su `startsAt`.
-- Aditiva: una columna opcional, su relleno y un índice parcial de los pendientes (Prisma no lo expresa; anotado en el modelo).

ALTER TABLE "ContratoLocal" ADD COLUMN "inicioProcesadoEn" TIMESTAMP(3);

-- Sólo los que ya habían empezado AL CREARSE quedan procesados: el escritor sincronizó el tier en ese momento. Los demás (futuros al
-- crearse, hayan empezado o no) quedan en null y el barrido les hace UNA resincronización de INICIO, que no daña (revisión de r4, M1).
UPDATE "ContratoLocal" SET "inicioProcesadoEn" = "createdAt" WHERE "startsAt" <= "createdAt";

-- Tabla chica (contratos locales nuevos): sin CONCURRENTLY.
CREATE INDEX "ContratoLocal_inicioPendiente_idx" ON "ContratoLocal" ("startsAt")
  WHERE "inicioProcesadoEn" IS NULL AND "endedAt" IS NULL;
