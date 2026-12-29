-- hz:f0195707:D2: el código de quien recomendó, en un cobro POS → terminal sin orden (puro importe). Columna nueva y opcional: Postgres
-- no reescribe la tabla y las solicitudes de hoy quedan en NULL.
-- Reversión (no se ejecuta): ALTER TABLE "TerminalPaymentRequest" DROP COLUMN "referralCode";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "TerminalPaymentRequest" ADD COLUMN "referralCode" TEXT;
