-- Cómo estaba una promoción publicada antes de editarla o archivarla (hz:2790c379:D1): la venta cobrada sin internet que sube después
-- entra con las condiciones con que se cobró. Sólo agrega una columna opcional (Postgres no reescribe la tabla).
-- Reversión (no se ejecuta): ALTER TABLE "Promotion" DROP COLUMN "versionesAnteriores";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Promotion" ADD COLUMN "versionesAnteriores" JSONB;
