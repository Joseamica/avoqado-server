-- Valida la liga que 20261230100000 creó NOT VALID (hz:57ef22f9). VALIDATE no frena ventas ni cobros; va en archivo propio porque en el
-- mismo el candado del ALTER seguiría puesto mientras recorre la tabla. Si se corta, no deja nada a medias:
-- `npx prisma migrate resolve --rolled-back 20261230100200_encargos_cuenta_validar` y se vuelve a desplegar.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_workOrderId_fkey";
COMMIT;
