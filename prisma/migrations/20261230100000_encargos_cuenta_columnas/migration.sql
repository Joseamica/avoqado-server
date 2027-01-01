-- Encargos, bloque 1a-2 (hz:57ef22f9): de qué encargo es una cuenta y «ya la facturó mi contador». Sólo agrega: las ventas de hoy quedan
-- en NULL y nadie las lee todavía. Sin default, así que no reescribe la tabla.
-- La liga nace NOT VALID para no recorrer "Order" con el candado del ALTER puesto (las filas nuevas se revisan igual); la valida
-- 20261230100200. RESTRICT: al borrar un negocio de prueba, sus cuentas se borran antes que sus encargos (`deleteVenue`).
-- "OrderItem" va en su propio archivo: con las dos tablas tomadas a la vez, un cobro en curso podría cruzarse con esta migración.
-- `lock_timeout`: si "Order" está ocupada, falla a los 5 s en vez de formar cobros detrás. No queda nada a medias:
-- `prisma migrate resolve --rolled-back 20261230100000_encargos_cuenta_columnas` y se vuelve a desplegar.
-- Reversión (no se ejecuta): ALTER TABLE "Order" DROP COLUMN "workOrderId", DROP COLUMN "invoicedOutsideAt";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "Order"
  ADD COLUMN "workOrderId" TEXT,
  ADD COLUMN "invoicedOutsideAt" TIMESTAMP(3);

ALTER TABLE "Order" ADD CONSTRAINT "Order_workOrderId_fkey"
  FOREIGN KEY ("workOrderId") REFERENCES "WorkOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
