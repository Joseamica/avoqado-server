-- Huella en lugar del PIN (hz:45c542ef:D1): la plantilla del dedo de cada persona por sucursal, cifrada, y la versión de la
-- lista de huellas de cada sucursal. Quitar una huella deja la constancia (plantilla en null) y sube `cambio` y `version`.

-- AlterTable
ALTER TABLE "Terminal" ADD COLUMN     "dactilarActivadaAt" TIMESTAMP(3),
ADD COLUMN     "dactilarActivadaPorStaffVenueId" TEXT;

-- CreateTable
CREATE TABLE "PlantillaDactilar" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "staffVenueId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "cambio" INTEGER NOT NULL DEFAULT 1,
    "formato" TEXT,
    "plantillasCifradas" BYTEA,
    "registradaAt" TIMESTAMP(3),
    "registradaPorStaffVenueId" TEXT,
    "registradaPorNombre" TEXT,
    "consentimientoVersion" TEXT,
    "consentimientoSha256" TEXT,
    "aceptadaConPinAt" TIMESTAMP(3),
    "registradaEnTerminalId" TEXT,
    "quitadaAt" TIMESTAMP(3),
    "quitadaPor" TEXT,
    "quitadaPorStaffVenueId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlantillaDactilar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DactilarDeLaSucursal" (
    "venueId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DactilarDeLaSucursal_pkey" PRIMARY KEY ("venueId")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlantillaDactilar_staffVenueId_key" ON "PlantillaDactilar"("staffVenueId");

-- CreateIndex
CREATE INDEX "PlantillaDactilar_venueId_quitadaAt_idx" ON "PlantillaDactilar"("venueId", "quitadaAt");

-- AddForeignKey
ALTER TABLE "PlantillaDactilar" ADD CONSTRAINT "PlantillaDactilar_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlantillaDactilar" ADD CONSTRAINT "PlantillaDactilar_staffVenueId_fkey" FOREIGN KEY ("staffVenueId") REFERENCES "StaffVenue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DactilarDeLaSucursal" ADD CONSTRAINT "DactilarDeLaSucursal_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- La BAJA de la persona quita su huella aquí, en la base, en la misma escritura: así vale para todo escritor (también los
-- que no saben de huellas, una versión vieja del SERVIDOR o un UPDATE a mano), igual que `StaffVenue.pinVersion`.
-- Un solo orden de candados en todo el sistema: Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal. Por eso cada
-- disparador toma primero la huella y luego la versión de la sucursal (una quitada en curso toma los dos en ese orden y no se
-- traba con la baja), y varias sucursales siempre en orden de `venueId`. Ningún disparador inserta en DactilarDeLaSucursal:
-- borrar una sucursal no choca con su llave foránea. La hora va en UTC, como la escribe Prisma (`now()` sola daría la de la
-- zona de la sesión).

-- Baja en una sucursal: `StaffVenue.active` pasa a false.
CREATE OR REPLACE FUNCTION "plantillaDactilarBajaStaffVenue"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sucursal TEXT;
BEGIN
  UPDATE "PlantillaDactilar"
     SET "plantillasCifradas" = NULL, "formato" = NULL, "quitadaAt" = (now() AT TIME ZONE 'UTC'), "quitadaPor" = 'baja',
         "quitadaPorStaffVenueId" = NULL, "cambio" = "cambio" + 1, "updatedAt" = (now() AT TIME ZONE 'UTC')
   WHERE "staffVenueId" = NEW."id" AND "quitadaAt" IS NULL
  RETURNING "venueId" INTO sucursal;
  IF sucursal IS NOT NULL THEN
    UPDATE "DactilarDeLaSucursal" SET "version" = "version" + 1 WHERE "venueId" = sucursal;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "plantilla_dactilar_baja_staff_venue" ON "StaffVenue";
CREATE TRIGGER "plantilla_dactilar_baja_staff_venue"
  AFTER UPDATE OF "active" ON "StaffVenue"
  FOR EACH ROW WHEN (OLD."active" AND NOT NEW."active")
  EXECUTE FUNCTION "plantillaDactilarBajaStaffVenue"();

-- Baja en toda la organización: `Staff.active` pasa a false. Quita su huella en cada sucursal donde la tenga vigente.
CREATE OR REPLACE FUNCTION "plantillaDactilarBajaStaff"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sucursales TEXT[];
BEGIN
  PERFORM 1
     FROM "PlantillaDactilar" p
     JOIN "StaffVenue" sv ON sv."id" = p."staffVenueId"
    WHERE sv."staffId" = NEW."id" AND p."quitadaAt" IS NULL
    ORDER BY p."venueId"
      FOR UPDATE OF p;
  WITH quitadas AS (
    UPDATE "PlantillaDactilar" p
       SET "plantillasCifradas" = NULL, "formato" = NULL, "quitadaAt" = (now() AT TIME ZONE 'UTC'), "quitadaPor" = 'baja',
           "quitadaPorStaffVenueId" = NULL, "cambio" = p."cambio" + 1, "updatedAt" = (now() AT TIME ZONE 'UTC')
      FROM "StaffVenue" sv
     WHERE sv."id" = p."staffVenueId" AND sv."staffId" = NEW."id" AND p."quitadaAt" IS NULL
    RETURNING p."venueId"
  )
  SELECT array_agg(DISTINCT "venueId" ORDER BY "venueId") INTO sucursales FROM quitadas;
  IF sucursales IS NOT NULL THEN
    PERFORM 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ANY (sucursales) ORDER BY "venueId" FOR UPDATE;
    UPDATE "DactilarDeLaSucursal" SET "version" = "version" + 1 WHERE "venueId" = ANY (sucursales);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "plantilla_dactilar_baja_staff" ON "Staff";
CREATE TRIGGER "plantilla_dactilar_baja_staff"
  AFTER UPDATE OF "active" ON "Staff"
  FOR EACH ROW WHEN (OLD."active" AND NOT NEW."active")
  EXECUTE FUNCTION "plantillaDactilarBajaStaff"();

-- Borrar la fila (en cascada al borrar la ficha StaffVenue) también cambia la lista: sube la versión de su sucursal, si la
-- fila de la sucursal todavía existe (al borrar la sucursal entera ya puede no estar, y no pasa nada).
CREATE OR REPLACE FUNCTION "plantillaDactilarBorrada"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "DactilarDeLaSucursal" SET "version" = "version" + 1 WHERE "venueId" = OLD."venueId";
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "plantilla_dactilar_borrada" ON "PlantillaDactilar";
CREATE TRIGGER "plantilla_dactilar_borrada"
  AFTER DELETE ON "PlantillaDactilar"
  FOR EACH ROW EXECUTE FUNCTION "plantillaDactilarBorrada"();
