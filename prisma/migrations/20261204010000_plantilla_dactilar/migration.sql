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
-- Un solo orden de candados en todo el sistema: Venue → Session → Terminal → Staff → StaffVenue → PlantillaDactilar → DactilarDeLaSucursal
-- (los disparadores sólo toman los cuatro últimos; una quitada en curso toma la huella y luego la sucursal, y no se traba con la
-- baja). Los disparadores son POR SENTENCIA: una sola escritura puede dar de baja a varias personas o fichas (`updateMany` al
-- bajar de plan, al eliminar a alguien en varias sucursales); uno por fila tomaría la sucursal de la primera antes que la huella
-- de la segunda. Así, cada sentencia toma
-- TODAS sus huellas en orden de `staffVenueId` y después TODAS sus sucursales en orden de `venueId`.
-- Ningún disparador inserta en DactilarDeLaSucursal: borrar una sucursal no choca con su llave foránea. La hora va en UTC,
-- como la escribe Prisma (`now()` sola daría la de la zona de la sesión).

-- Quita las huellas vigentes de esas fichas y sube la versión de cada sucursal una vez por huella quitada. Sólo sube si de
-- verdad quitó alguna (una ya quitada, también por una quitada que la baja tuvo que esperar, no cuenta otra vez).
CREATE OR REPLACE FUNCTION "plantillaDactilarQuitarPorBaja"(fichas TEXT[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  sucursales TEXT[];
  cuantas INT[];
BEGIN
  IF coalesce(cardinality(fichas), 0) = 0 THEN
    RETURN;
  END IF;
  PERFORM 1 FROM "PlantillaDactilar"
    WHERE "staffVenueId" = ANY (fichas) AND "quitadaAt" IS NULL
    ORDER BY "staffVenueId"
      FOR UPDATE;
  WITH quitadas AS (
    UPDATE "PlantillaDactilar"
       SET "plantillasCifradas" = NULL, "formato" = NULL, "quitadaAt" = (now() AT TIME ZONE 'UTC'), "quitadaPor" = 'baja',
           "quitadaPorStaffVenueId" = NULL, "cambio" = "cambio" + 1, "updatedAt" = (now() AT TIME ZONE 'UTC')
     WHERE "staffVenueId" = ANY (fichas) AND "quitadaAt" IS NULL
    RETURNING "venueId"
  ), porSucursal AS (
    SELECT "venueId", count(*)::int AS n FROM quitadas GROUP BY "venueId"
  )
  SELECT array_agg("venueId" ORDER BY "venueId"), array_agg(n ORDER BY "venueId") INTO sucursales, cuantas FROM porSucursal;
  IF sucursales IS NOT NULL THEN
    PERFORM 1 FROM "DactilarDeLaSucursal" WHERE "venueId" = ANY (sucursales) ORDER BY "venueId" FOR UPDATE;
    UPDATE "DactilarDeLaSucursal" d
       SET "version" = d."version" + c.n
      FROM unnest(sucursales, cuantas) AS c("venueId", n)
     WHERE d."venueId" = c."venueId";
  END IF;
END;
$$;

-- Baja en una sucursal: `StaffVenue.active` pasa de true a false. Postgres no deja poner columnas (`UPDATE OF`) junto con
-- las tablas de transición, así que el filtro va adentro.
CREATE OR REPLACE FUNCTION "plantillaDactilarBajaStaffVenue"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "plantillaDactilarQuitarPorBaja"(ARRAY(
    SELECT n."id"
      FROM fichas_nuevas n
      JOIN fichas_viejas o ON o."id" = n."id"
     WHERE o."active" AND NOT n."active"
  ));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "plantilla_dactilar_baja_staff_venue" ON "StaffVenue";
CREATE TRIGGER "plantilla_dactilar_baja_staff_venue"
  AFTER UPDATE ON "StaffVenue"
  REFERENCING OLD TABLE AS fichas_viejas NEW TABLE AS fichas_nuevas
  FOR EACH STATEMENT EXECUTE FUNCTION "plantillaDactilarBajaStaffVenue"();

-- Baja en toda la organización: `Staff.active` pasa de true a false. Quita su huella en cada sucursal donde la tenga.
CREATE OR REPLACE FUNCTION "plantillaDactilarBajaStaff"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "plantillaDactilarQuitarPorBaja"(ARRAY(
    SELECT sv."id"
      FROM personas_nuevas n
      JOIN personas_viejas o ON o."id" = n."id"
      JOIN "StaffVenue" sv ON sv."staffId" = n."id"
     WHERE o."active" AND NOT n."active"
  ));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "plantilla_dactilar_baja_staff" ON "Staff";
CREATE TRIGGER "plantilla_dactilar_baja_staff"
  AFTER UPDATE ON "Staff"
  REFERENCING OLD TABLE AS personas_viejas NEW TABLE AS personas_nuevas
  FOR EACH STATEMENT EXECUTE FUNCTION "plantillaDactilarBajaStaff"();

-- Borrar la fila (en cascada al borrar la ficha StaffVenue) también cambia la lista: sube la versión de su sucursal, si la
-- fila de la sucursal todavía existe (al borrar la sucursal entera ya puede no estar, y no pasa nada). Va por fila: la
-- cascada borra la huella de cada ficha en su propia sentencia, así que uno por sentencia no cambiaría el orden. Borrar a una
-- persona en varias sucursales no forma ciclo (cada huella espera, a lo más, a una quitada de su propia sucursal); sólo
-- borrar una sucursal entera, con una quitada en curso ahí, puede cruzarse, y Postgres cancela una (aceptado en el spec).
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
