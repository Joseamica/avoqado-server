-- Valida el CHECK que 20261205180000 puso NOT VALID (hz:e255fb63:D3, fase 3c). VALIDATE toma SHARE UPDATE EXCLUSIVE: recorre la
-- tabla sin frenar lecturas ni escrituras (sólo choca con el LOCK EXCLUSIVE del script de la fase 3 y con otro DDL).
-- La migración anterior ya comprobó que no quedaban heredadas y puso la marca, así que «Roles y permisos» guarda aunque esto falle.
-- Si fallara (una heredada escrita en el instante entre esa comprobación y el CHECK), no cambia nada: el CHECK sigue NOT VALID y
-- revisando lo nuevo. Conviértela con scripts/permisos-f3-migrar-a-lista-exacta.ts y repite con
-- `prisma migrate resolve --rolled-back 20261205180001_vrp_solo_listas_exactas_validar`. Repetirla ya validada no hace nada.
ALTER TABLE "VenueRolePermission" VALIDATE CONSTRAINT "VenueRolePermission_exactSince_not_null";
