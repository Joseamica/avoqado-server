-- hz:433063d4:D18: «este negocio ya vendió un paquete en su tienda». La pone la entrega del folio al entregar o retener un renglón
-- (`entregaDelFolio.ts`) y la lee la devolución sin venta. Sólo una columna nula, sin valor por defecto: no reescribe la tabla.
-- lock_timeout (molde 20261028100000): si una lectura larga tiene "CreditPack", falla a los 5 s en vez de dejar esperando a las ventas.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "CreditPack" ADD COLUMN "soldInStoreAt" TIMESTAMP(3);
