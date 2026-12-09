-- Varias cajas (hz:de3ca3e4:D1): valida la llave `Payment_cashRegisterId_fkey`, creada NOT VALID en `20261209100000_varias_cajas`.
-- En su propia migración: VALIDATE toma SHARE UPDATE EXCLUSIVE y no frena los cobros mientras recorre la tabla. Los dos topes
-- acotan la espera del candado y el recorrido, como `20260808121150_validate_h1a_hot_parent_fks`.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_cashRegisterId_fkey";
COMMIT;
