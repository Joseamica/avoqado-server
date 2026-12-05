-- Valida el CHECK que 20261205180000 puso NOT VALID (hz:e255fb63:D3, fase 3c). VALIDATE toma SHARE UPDATE EXCLUSIVE: recorre la
-- tabla sin frenar lecturas ni escrituras (sólo choca con el LOCK EXCLUSIVE del script de la fase 3 y con otro DDL).
-- Si queda una fila heredada falla sin cambiar nada (el CHECK sigue NOT VALID y revisando lo nuevo): conviértela con
-- scripts/permisos-f3-migrar-a-lista-exacta.ts y repite con `prisma migrate resolve --rolled-back 20261205180001_vrp_solo_listas_exactas_validar`.
ALTER TABLE "VenueRolePermission" VALIDATE CONSTRAINT "VenueRolePermission_exactSince_not_null";

-- Validado el CHECK no queda ninguna heredada: la escritura nueva de «Roles y permisos» queda abierta también donde nunca corrió
-- el script (bases nuevas, la del CI, la local). Sin la marca, el editor nuevo contestaría «Recarga…» y el panel viejo intentaría
-- escribir una heredada que la base rechaza. Donde el script ya la puso (producción) no cambia nada.
INSERT INTO "PlatformSettings" ("id", "listasExactasDesde", "updatedAt")
VALUES ('default', NOW() AT TIME ZONE 'UTC', NOW() AT TIME ZONE 'UTC')
ON CONFLICT ("id") DO UPDATE
  SET "listasExactasDesde" = EXCLUDED."listasExactasDesde", "updatedAt" = EXCLUDED."updatedAt"
  WHERE "PlatformSettings"."listasExactasDesde" IS NULL;
