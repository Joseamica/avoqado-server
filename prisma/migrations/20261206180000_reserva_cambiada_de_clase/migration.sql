-- hz:ea4f509b:D2: una reserva de clase cambiada de clase queda cancelada apuntando a la nueva. Nullable: las reservas de hoy no cambian.
ALTER TABLE "Reservation" ADD COLUMN "changedToReservationId" TEXT;

CREATE UNIQUE INDEX "Reservation_changedToReservationId_key" ON "Reservation"("changedToReservationId");

ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_changedToReservationId_fkey" FOREIGN KEY ("changedToReservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
