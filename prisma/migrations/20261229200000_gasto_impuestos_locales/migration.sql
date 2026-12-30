-- Impuestos locales de un gasto (el de hospedaje de un hotel) y su retención (hz:f2a864fc:D1). Sin ellos la factura no cuadraba.
-- Sólo agrega dos columnas con valor fijo: no reescribe la tabla.
-- Reversión (no se ejecuta): ALTER TABLE "Expense" DROP COLUMN "impuestosLocalesCents", DROP COLUMN "retencionesLocalesCents";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Expense" ADD COLUMN "impuestosLocalesCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "retencionesLocalesCents" INTEGER NOT NULL DEFAULT 0;
