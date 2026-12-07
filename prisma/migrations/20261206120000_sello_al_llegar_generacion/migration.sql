-- Tarjeta de sellos, fase 3 (hz:ca384958:D4), código r3 #2: la generación de la marca del sello de llegada.
--
-- Cada escritor de la llegada (check-in, «Sí llegó», agregar a la clase ya llegada) sube `stampGeneration` en la MISMA escritura que
-- pone la marca (`stampEligibleAt`). El barrido lee la generación con la candidata, y la tx del sello y la escritura que la manda al
-- final exigen la misma: un intento viejo nunca decide ni mueve una llegada vuelta a marcar, aunque el reloj del servidor repita el
-- milisegundo de la marca anterior. El canje, mandar al final y deshacer no la tocan.
--
-- NOT NULL con un default constante: Postgres (11+) no reescribe la tabla; el candado de la tabla dura milisegundos.

ALTER TABLE "Reservation" ADD COLUMN "stampGeneration" INTEGER NOT NULL DEFAULT 0;
