-- Varias cajas (hz:de3ca3e4:D1): valida la llave `Payment_cashRegisterId_fkey`, creada NOT VALID en `20261204180000_varias_cajas`.
-- En su propia migración: VALIDATE toma SHARE UPDATE EXCLUSIVE y no frena los cobros mientras recorre la tabla.
ALTER TABLE "Payment" VALIDATE CONSTRAINT "Payment_cashRegisterId_fkey";
