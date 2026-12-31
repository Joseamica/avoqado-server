-- «Ver las ventas de hoy» (hz:e255fb63:D1, fase 6, etapa A): sólo la columna; ninguna fila la prende todavía.
--  · VenueRolePermission.fabricaConVentas: el puesto tiene la fábrica de hoy más «Ver todas las ventas en Inicio», sin que nadie lo haya personalizado.
-- Con valor por omisión constante: Postgres no reescribe la tabla.
-- Reversión (no se ejecuta): ALTER TABLE "VenueRolePermission" DROP COLUMN "fabricaConVentas";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "VenueRolePermission" ADD COLUMN "fabricaConVentas" BOOLEAN NOT NULL DEFAULT false;
