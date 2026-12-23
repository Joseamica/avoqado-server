-- hz:e9a77248:D5 (3-dic-2026): una cuenta UNIDA a otra («Fusionar cuentas») queda CANCELLED en $0 con el texto «Fusionada en …»,
-- pero no es una cancelación: sus productos se cobran en la cuenta destino. "mergedIntoOrderId" es la marca que leen el listado de
-- pedidos del panel, su resumen, sus exportes y el MCP para dejarla fuera de «Cancelados». Sólo agrega.
-- Columna simple, SIN llave foránea ni índice: borrar la cuenta destino no debe quitar la marca. Anulable y sin default: en
-- Postgres es un cambio de catálogo, no reescribe ni recorre "Order".
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "mergedIntoOrderId" TEXT;

-- Una versión anterior de esta rama (nunca publicada) creó en bases locales una llave foránea y un índice sobre la columna. En
-- producción no existen y estas dos líneas no hacen nada; en una base local la dejan igual que producción.
ALTER TABLE "Order" DROP CONSTRAINT IF EXISTS "Order_mergedIntoOrderId_fkey";
DROP INDEX IF EXISTS "Order_mergedIntoOrderId_idx";
