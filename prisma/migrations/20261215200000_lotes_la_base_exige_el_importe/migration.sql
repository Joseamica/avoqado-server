-- hz:77bc0e80:D41 · Lotes con importe, F1b: con la carga hecha ("ValuationSwitch"."loadedAt" de la fila `lotes`), la base no deja mover
-- la cantidad de un lote sin nombrar su importe, ni crear un lote sin importe. Así ningún proceso que siga con la cuenta vieja (otra
-- instancia, un script, el MCP de desarrollo) puede descuadrar un lote en silencio, y se puede cargar sin reiniciar el servidor.
-- Sin la carga hecha no cambia nada: todo entra como hoy.
--
--   · UPDATE: se exige que el SET nombre las DOS columnas. No se comparan valores, porque una salida que vale $0.00 deja el importe igual.
--     "StockBatch_a_nombra_el_importe" (BEFORE UPDATE OF "remainingValue") corre primero, por orden alfabético, y deja el id del lote en
--     una variable de la transacción; "StockBatch_b_exige_el_importe" (BEFORE UPDATE OF "remainingQuantity") la exige; y
--     "StockBatch_z_olvida_el_importe" (todo UPDATE, al final) la borra siempre: vale para UNA fila de UN update.
--   · El rechazo sale con 40001 (conflicto de serialización), el que los reintentos del código ya reconocen: al repetir, el proceso lee
--     el modo nuevo. Un escritor que olvide el importe falla siempre, en vez de descuadrar.
--   · Es la red de seguridad, no el camino: quien mueve lotes lee el modo en su transacción (`modoDeLotesEnTx`) y calcula ya con él.
--   · Sólo quien escribe sin importe lee el interruptor, y lo lee FOR SHARE: la carga cierra la tabla del interruptor, así que no entra
--     mientras alguien que escribió con la cuenta vieja no haya confirmado, y quien llega a media carga la espera y la ve hecha. En
--     REPEATABLE READ y SERIALIZABLE, donde la foto puede ser de antes, Postgres contesta 40001 por su cuenta.
--   · La hora de la carga ("boletoHasta") va en su propia fila, `lotes:hora`: se escribe la víspera, en horario de venta, y no debe
--     cambiar la fila que leen las ventas (una transacción SERIALIZABLE con la foto de antes saldría con 40001).
-- ponytail: mientras no se carga, cada salida de lote toma ese candado compartido (no se estorban entre sí). F2, al borrar el camino
-- viejo, vuelve "remainingValue" NOT NULL y quita la lectura del interruptor.
-- Reversión (no se ejecuta):
--   DROP TRIGGER IF EXISTS "StockBatch_b_exige_el_importe" ON "StockBatch";
--   DROP TRIGGER IF EXISTS "StockBatch_b_exige_el_importe_al_nacer" ON "StockBatch";
--   DROP TRIGGER IF EXISTS "StockBatch_a_nombra_el_importe" ON "StockBatch";
--   DROP TRIGGER IF EXISTS "StockBatch_z_olvida_el_importe" ON "StockBatch";
--   DROP FUNCTION IF EXISTS "loteOlvidaElImporte"();
--   DROP FUNCTION IF EXISTS "loteExigeElImporte"();
--   DROP FUNCTION IF EXISTS "loteNombraElImporte"();
--   DELETE FROM "ValuationSwitch" WHERE id = 'lotes:hora';
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "loteNombraElImporte"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('avoqado.lote_con_importe', NEW.id, true);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "loteExigeElImporte"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  nombrado boolean := true;
  cargado timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    nombrado := coalesce(current_setting('avoqado.lote_con_importe', true), '') = NEW.id;
  END IF;
  IF nombrado AND NEW."remainingValue" IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- Ya cargado es lo de siempre desde ese día: sin candado. Sin cargar, se relee con candado para no cruzarse con la carga.
  SELECT "loadedAt" INTO cargado FROM "ValuationSwitch" WHERE id = 'lotes';
  IF cargado IS NULL THEN
    SELECT "loadedAt" INTO cargado FROM "ValuationSwitch" WHERE id = 'lotes' FOR SHARE;
  END IF;
  IF cargado IS NOT NULL THEN
    RAISE EXCEPTION 'Lotes con importe: el lote % cambia de cantidad sin su importe', NEW.id
      USING ERRCODE = '40001', HINT = 'El proceso trae la cuenta de antes de la carga: se repite leyendo el modo otra vez.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "loteOlvidaElImporte"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('avoqado.lote_con_importe', '', true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "StockBatch_a_nombra_el_importe" ON "StockBatch";
CREATE TRIGGER "StockBatch_a_nombra_el_importe"
BEFORE UPDATE OF "remainingValue" ON "StockBatch"
FOR EACH ROW EXECUTE FUNCTION "loteNombraElImporte"();

DROP TRIGGER IF EXISTS "StockBatch_b_exige_el_importe" ON "StockBatch";
CREATE TRIGGER "StockBatch_b_exige_el_importe"
BEFORE UPDATE OF "remainingQuantity" ON "StockBatch"
FOR EACH ROW EXECUTE FUNCTION "loteExigeElImporte"();

DROP TRIGGER IF EXISTS "StockBatch_b_exige_el_importe_al_nacer" ON "StockBatch";
CREATE TRIGGER "StockBatch_b_exige_el_importe_al_nacer"
BEFORE INSERT ON "StockBatch"
FOR EACH ROW EXECUTE FUNCTION "loteExigeElImporte"();

DROP TRIGGER IF EXISTS "StockBatch_z_olvida_el_importe" ON "StockBatch";
CREATE TRIGGER "StockBatch_z_olvida_el_importe"
BEFORE UPDATE ON "StockBatch"
FOR EACH ROW EXECUTE FUNCTION "loteOlvidaElImporte"();

INSERT INTO "ValuationSwitch" (id) VALUES ('lotes:hora') ON CONFLICT (id) DO NOTHING;

COMMIT;
