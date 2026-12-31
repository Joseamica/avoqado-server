-- Cuánto se compró a cada tasa de IVA en un gasto (hz:45f9fb9c:D1). La DIOT lo pide y hasta hoy se calculaba desde el IVA.
-- NULL = el gasto no lo dijo (los de antes); 0 = dijo que nada. Sólo agrega dos columnas que admiten NULL: no reescribe la tabla.
-- Reversión (no se ejecuta): ALTER TABLE "Expense" DROP COLUMN "iva16BaseCents", DROP COLUMN "iva8BaseCents";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Expense" ADD COLUMN "iva16BaseCents" INTEGER,
ADD COLUMN "iva8BaseCents" INTEGER;
