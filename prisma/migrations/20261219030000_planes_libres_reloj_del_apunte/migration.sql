-- Planes libres E (ola r3 #3): el reloj del error persistente del cobro al vencer. El primer error de una revisión del apunte (que no
-- sea una carrera) guarda su hora y su revisión; si la misma revisión sigue fallando una hora después, el apunte pasa a FALLO con el
-- correo COBRO_FALLIDO, una vez. Una revisión nueva (otra tarjeta, otro intervalo, vuelve de COBRANDO) empieza otro reloj. Aditiva.
ALTER TABLE "CobroAlVencer" ADD COLUMN "primerErrorEn" TIMESTAMP(3),
ADD COLUMN "primerErrorRevision" INTEGER;
