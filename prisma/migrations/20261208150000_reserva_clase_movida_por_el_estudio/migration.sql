-- hz:6ecaa6e1:D2: cuándo el estudio movió la hora de la clase de una reserva ya hecha (nula = nunca). Columna nueva y nula: no toca filas.
ALTER TABLE "Reservation" ADD COLUMN "classTimeChangedAt" TIMESTAMP(3);
