-- Una checada que agregó el gerente desde Asistencia porque la persona no checó (hz:47a60776:D3). Sólo agrega una columna con valor
-- fijo: Postgres no reescribe la tabla y las filas de hoy quedan en `false`.
-- Reversión (no se ejecuta): ALTER TABLE "time_entries" DROP COLUMN "agregadaAMano";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "time_entries" ADD COLUMN "agregadaAMano" BOOLEAN NOT NULL DEFAULT false;
