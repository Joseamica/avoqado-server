-- Cuánto se compró a cada tasa de IVA en un gasto (hz:45f9fb9c:D1). La DIOT lo pide y hasta hoy se calculaba desde el IVA.
-- Lo que no causa IVA se guarda para distinguirlo de un gasto que no dijo a qué tasa se compró.
-- Sólo agrega tres columnas con default constante (Postgres no reescribe la tabla).
-- Reversión (no se ejecuta): ALTER TABLE "Expense" DROP COLUMN "iva16BaseCents", DROP COLUMN "iva8BaseCents", DROP COLUMN "noObjetoBaseCents";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Expense" ADD COLUMN "iva16BaseCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "iva8BaseCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "noObjetoBaseCents" INTEGER NOT NULL DEFAULT 0;
