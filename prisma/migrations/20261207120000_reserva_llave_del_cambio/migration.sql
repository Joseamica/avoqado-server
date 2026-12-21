-- hz:ea4f509b:D2 (dirección B): la llave del cambio de clase y la huella de lo que se pidió con ella. Sólo agrega: columnas
-- opcionales y el índice único de la llave por negocio.
ALTER TABLE "Reservation" ADD COLUMN "changeRequestKey" TEXT;
ALTER TABLE "Reservation" ADD COLUMN "changeRequestFingerprint" TEXT;

CREATE UNIQUE INDEX "Reservation_venueId_changeRequestKey_key" ON "Reservation"("venueId", "changeRequestKey");
