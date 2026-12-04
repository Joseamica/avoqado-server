-- Huella en lugar del PIN (hz:45c542ef:D1), revisión final de la rama #2 y #3.
-- · El secreto de cada caja: al activar el lector, el SERVIDOR le da a la caja un secreto al azar y aquí guarda SÓLO su sha256.
--   Bajar la lista, registrar, quitar y leer personas o el permiso desde la caja lo exigen (`X-Dactilar-Caja`). Un usuario con el
--   identificador de una caja activada ya no basta para bajar las huellas. Reactivar da otro.
-- · La constancia guarda el texto lleno que la persona aceptó, junto a su sha256.

-- AlterTable
ALTER TABLE "Terminal" ADD COLUMN "dactilarSecretoHash" TEXT;

-- AlterTable
ALTER TABLE "PlantillaDactilar" ADD COLUMN "consentimientoTexto" TEXT;

-- El disparador de `Terminal` (migración …_terminal_apaga_lector) también borra el hash del secreto cuando apaga el lector: mudar
-- la caja de sucursal o pasarla a «Retirado» o a «Activa» desde otro estado. El secreto viejo ya no sirve; hay que activar otra vez.
CREATE OR REPLACE FUNCTION "terminalApagaLectorDactilar"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."venueId" IS DISTINCT FROM OLD."venueId"
     OR (NEW."status" IS DISTINCT FROM OLD."status" AND NEW."status" IN ('RETIRED', 'ACTIVE')) THEN
    NEW."dactilarActivadaAt" := NULL;
    NEW."dactilarActivadaPorStaffVenueId" := NULL;
    NEW."dactilarSecretoHash" := NULL;
  END IF;
  RETURN NEW;
END;
$$;
