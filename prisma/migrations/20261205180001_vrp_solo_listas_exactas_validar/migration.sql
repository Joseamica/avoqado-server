-- Valida el CHECK que 20261205180000 puso NOT VALID (hz:e255fb63:D3, fase 3c). VALIDATE toma SHARE UPDATE EXCLUSIVE: recorre la
-- tabla sin frenar lecturas ni escrituras (sólo choca con el LOCK EXCLUSIVE del script de la fase 3 y con otro DDL).
-- La migración anterior comprobó, con los escritores frenados, que no quedaba ninguna heredada, y desde su CHECK no entra otra:
-- esto no puede fallar por una heredada. Si fallara por el candado (otro DDL sobre la tabla más de 5 s), no cambia nada, la marca
-- ya está y «Roles y permisos» sigue guardando; se repite con
-- `prisma migrate resolve --rolled-back 20261205180001_vrp_solo_listas_exactas_validar`. Repetirla ya validada no hace nada.
ALTER TABLE "VenueRolePermission" VALIDATE CONSTRAINT "VenueRolePermission_exactSince_not_null";
