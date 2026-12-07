-- hz:ea4f509b:D2 (dirección B): la llave del cambio de clase. Sólo agrega: columna opcional y su índice único por negocio.
ALTER TABLE "Reservation" ADD COLUMN "changeRequestKey" TEXT;

CREATE UNIQUE INDEX "Reservation_venueId_changeRequestKey_key" ON "Reservation"("venueId", "changeRequestKey");
