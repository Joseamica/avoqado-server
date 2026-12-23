-- «Permisos como Square» (fase 3): marca de un solo sentido; la escribe sólo el script de la migración a lista exacta.
ALTER TABLE "PlatformSettings" ADD COLUMN "listasExactasDesde" TIMESTAMP(3);
