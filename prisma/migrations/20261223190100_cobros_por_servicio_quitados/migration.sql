-- Los cobros por servicio que ya no se ponen solos en una cuenta (hz:bbceb700:D9). Agregar una columna con default constante no reescribe la tabla.
ALTER TABLE "Order" ADD COLUMN "cobrosPorServicioQuitados" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
