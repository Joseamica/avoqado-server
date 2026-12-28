-- hz:0e9fdf20:D8 · cuándo le cambió el servicio una persona del negocio a una reserva. Columna opcional, sin valor por omisión: no reescribe
-- la tabla y las reservas de antes quedan en nulo (siguen con el servicio con que se reservaron).
ALTER TABLE "Reservation" ADD COLUMN "servicesChangedAt" TIMESTAMP(3);
