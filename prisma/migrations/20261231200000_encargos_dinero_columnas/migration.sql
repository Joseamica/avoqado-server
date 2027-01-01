-- Encargos, bloque 1a-3 (hz:57ef22f9): lo recibido antes de usar Avoqado, la entrega y el plazo de lo que se quedó a deber. Sólo agrega:
-- los encargos de hoy quedan en NULL y nadie las lee todavía. Sin default, así que no reescribe la tabla.
-- La llave hacia "Staff" detiene un instante sus escrituras: si no consigue el candado en 5 s, falla completa. No queda nada a medias:
-- `prisma migrate resolve --rolled-back 20261231200000_encargos_dinero_columnas` y se vuelve a desplegar.
-- "Order" va en su propio archivo, para no tener las dos tablas tomadas a la vez.
-- Reversión (no se ejecuta): ALTER TABLE "WorkOrder" DROP COLUMN "receivedBefore", DROP COLUMN "deliveredAt",
--   DROP COLUMN "deliveredByStaffId", DROP COLUMN "creditDueOn";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "WorkOrder"
  ADD COLUMN "receivedBefore" DECIMAL(10,2),
  ADD COLUMN "deliveredAt" TIMESTAMP(3),
  ADD COLUMN "deliveredByStaffId" TEXT,
  ADD COLUMN "creditDueOn" DATE,
  ADD CONSTRAINT "WorkOrder_receivedBefore_check" CHECK ("receivedBefore" >= 0);

ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_deliveredByStaffId_fkey"
  FOREIGN KEY ("deliveredByStaffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;
