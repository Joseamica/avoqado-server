-- Huella en lugar del PIN (hz:45c542ef:D1, Codex plan-c-r3 #8): el lector de huellas de una caja se apaga solo cuando la caja
-- se muda de sucursal o su estado pasa a «Retirado» o a «Activa» desde otro. Vale para TODO escritor de `Terminal` (el panel del
-- negocio, el SUPERADMIN, la migración de terminales entre sucursales, un UPDATE a mano): sin esto, una caja movida recibiría las
-- huellas de la sucursal nueva sin que ningún gerente de ahí la activara, y una caja retirada que vuelve a «Activa» traería su
-- activación vieja. Hay que activar el lector otra vez desde la caja. Reenviar el mismo estado no lo toca.
CREATE OR REPLACE FUNCTION "terminalApagaLectorDactilar"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."venueId" IS DISTINCT FROM OLD."venueId"
     OR (NEW."status" IS DISTINCT FROM OLD."status" AND NEW."status" IN ('RETIRED', 'ACTIVE')) THEN
    NEW."dactilarActivadaAt" := NULL;
    NEW."dactilarActivadaPorStaffVenueId" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "terminal_apaga_lector_dactilar" ON "Terminal";
CREATE TRIGGER "terminal_apaga_lector_dactilar"
  BEFORE UPDATE OF "venueId", "status" ON "Terminal"
  FOR EACH ROW EXECUTE FUNCTION "terminalApagaLectorDactilar"();
