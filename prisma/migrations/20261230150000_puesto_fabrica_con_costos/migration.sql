-- «Ver costos y márgenes» (hz:e255fb63:D1, etapa A): sólo la columna; ninguna fila la prende todavía.
--  · VenueRolePermission.fabricaConCostos: el puesto tiene la fábrica de hoy más ese permiso, sin que nadie lo haya personalizado.
-- Con valor por omisión constante: Postgres no reescribe la tabla.
-- Reversión (no se ejecuta): ALTER TABLE "VenueRolePermission" DROP COLUMN "fabricaConCostos";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "VenueRolePermission" ADD COLUMN "fabricaConCostos" BOOLEAN NOT NULL DEFAULT false;
