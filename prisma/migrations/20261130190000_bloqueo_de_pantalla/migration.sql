-- Bloqueo de pantalla con PIN del POS (diseño: docs/audit/2026-11-30-kiosco-lo-que-falto/bloqueo-final.md del workspace).
-- Columnas con default constante: PostgreSQL no reescribe la tabla (sólo toma el candado un instante).

-- El ajuste, por aparato. Apagado de fábrica; 2 minutos.
ALTER TABLE "Terminal" ADD COLUMN "screenLockEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Terminal" ADD COLUMN "screenLockMinutes" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "Terminal" ADD CONSTRAINT "Terminal_screenLockMinutes_check" CHECK ("screenLockMinutes" IN (1, 2, 5, 10));

-- La versión del PIN de cada persona en cada sucursal: el POS la compara con la de su verificador local.
ALTER TABLE "StaffVenue" ADD COLUMN "pinVersion" INTEGER NOT NULL DEFAULT 0;

-- 🔴 Sube SÓLO si el valor del PIN cambia (también a NULL), en la MISMA escritura, venga de donde venga: equipo del
-- DASHBOARD, invitaciones, SUPERADMIN, sincronización, MCP, SQL a mano. Escribir el mismo PIN no la mueve, y nadie la
-- puede escribir directo (la base conserva la anterior).
CREATE OR REPLACE FUNCTION "staff_venue_pin_version"() RETURNS trigger AS $$
BEGIN
  IF NEW."pin" IS DISTINCT FROM OLD."pin" THEN
    NEW."pinVersion" := OLD."pinVersion" + 1;
  ELSE
    NEW."pinVersion" := OLD."pinVersion";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "staff_venue_pin_version"
  BEFORE UPDATE ON "StaffVenue"
  FOR EACH ROW EXECUTE FUNCTION "staff_venue_pin_version"();
