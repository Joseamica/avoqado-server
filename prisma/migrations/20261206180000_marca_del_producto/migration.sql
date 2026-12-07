-- Marca del producto (hz:5fad4f26:D18): una columna opcional para el reporte «Ventas por artículo → Mostrar por: Marca».
-- ADITIVA: sólo agrega la columna, nula y sin valor por omisión. En Postgres eso no reescribe la tabla ni la recorre (cambio de
-- catálogo); toma un candado ACCESS EXCLUSIVE de un instante, acotado aquí para no formar una fila detrás de una transacción larga.
-- Las apps viejas no la leen ni la mandan: no cambia nada para ellas.
--
-- Reversión (no se ejecuta):
--   ALTER TABLE "Product" DROP COLUMN IF EXISTS "brand";
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "brand" TEXT;
