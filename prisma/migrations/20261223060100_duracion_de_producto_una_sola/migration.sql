-- hz:8241b8ca:D12 · La duración de un servicio es UNA: "Product"."duration". "durationMinutes" es su espejo (las apps viejas y
-- Catálogo la leen y la escriben; no se quita). Catálogo de las apps escribía sólo "durationMinutes" y la agenda de la tablet sólo
-- lee "duration": un servicio de 90 min se agendaba de 60.
-- Para deshacer: DROP TRIGGER "Product_duracion_unica" ON "Product"; DROP FUNCTION "avq_product_duracion_unica"();

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "avq_product_duracion_unica"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."duration" := COALESCE(NEW."duration", CASE WHEN NEW."durationMinutes" > 0 THEN NEW."durationMinutes" END);
  -- Sólo escribieron el espejo. Un 0 o un negativo nunca borra una duración buena; vaciarlo a propósito sí la quita.
  ELSIF NEW."duration" IS NOT DISTINCT FROM OLD."duration"
    AND NEW."durationMinutes" IS DISTINCT FROM OLD."durationMinutes"
    AND (NEW."durationMinutes" IS NULL OR NEW."durationMinutes" > 0) THEN
    NEW."duration" := NEW."durationMinutes";
  END IF;
  NEW."durationMinutes" := NEW."duration";
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "Product_duracion_unica" ON "Product";
CREATE TRIGGER "Product_duracion_unica"
  BEFORE INSERT OR UPDATE OF "duration", "durationMinutes" ON "Product"
  FOR EACH ROW EXECUTE FUNCTION "avq_product_duracion_unica"();

-- Lo ya guardado. Con los dos distintos manda "duration": es lo que la agenda del SERVIDOR ya usa. Primero lo que sólo tenía el
-- espejo; después se empareja el resto.
UPDATE "Product" SET "duration" = "durationMinutes" WHERE "duration" IS NULL AND "durationMinutes" > 0;
UPDATE "Product" SET "durationMinutes" = "duration" WHERE "durationMinutes" IS DISTINCT FROM "duration";
