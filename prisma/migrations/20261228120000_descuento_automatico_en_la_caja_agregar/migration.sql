-- El descuento se pone solo en la caja (hz:3d4be3d8:D3). Sólo agrega una columna con valor de fábrica (Postgres no reescribe la tabla):
-- lo que ya existe nace sin marcar.
-- Reversión (no se ejecuta): ALTER TABLE "Discount" DROP COLUMN "autoApplyInPos";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Discount" ADD COLUMN "autoApplyInPos" BOOLEAN NOT NULL DEFAULT false;
