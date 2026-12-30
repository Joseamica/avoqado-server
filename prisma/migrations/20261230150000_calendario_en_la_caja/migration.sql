-- hz:d3f49dab:D1: ¿sale el Calendario en las cajas de esta sucursal? NULL = nadie decidió (se deduce al leer).
ALTER TABLE "ReservationSettings" ADD COLUMN "calendarInPos" BOOLEAN;
