-- hz:80ad6cb1:D1 «Corte que cuadra con el banco»: switch por sucursal, apagado de fábrica.
ALTER TABLE "VenueSettings" ADD COLUMN "corteQueCuadraEnabled" BOOLEAN NOT NULL DEFAULT false;
