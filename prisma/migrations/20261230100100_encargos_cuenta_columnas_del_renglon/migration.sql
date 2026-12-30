-- Encargos, bloque 1a-2 (hz:57ef22f9): las claves del SAT de un renglón sin producto. Sólo agrega, sin default: los renglones de hoy
-- quedan en NULL. `lock_timeout`: si la tabla está ocupada, falla a los 5 s y se vuelve a desplegar tras
-- `prisma migrate resolve --rolled-back 20261230100100_encargos_cuenta_columnas_del_renglon`.
-- Reversión (no se ejecuta): ALTER TABLE "OrderItem" DROP COLUMN "satProductKey", DROP COLUMN "satUnitKey";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "OrderItem"
  ADD COLUMN "satProductKey" TEXT,
  ADD COLUMN "satUnitKey" TEXT;
