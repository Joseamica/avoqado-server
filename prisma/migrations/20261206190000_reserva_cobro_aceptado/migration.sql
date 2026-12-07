-- hz:cf6cbc51:D1: lo que la clienta aceptó al reservar una cita (nulo en lo demás). Aditiva y opcional.
ALTER TABLE "Reservation" ADD COLUMN "cobroAceptado" JSONB;
