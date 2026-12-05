-- «Permisos como Square», fase 3c (hz:e255fb63:D3): la base deja de aceptar filas heredadas de "VenueRolePermission".
--
-- NOT VALID: el ADD aparta la tabla (ACCESS EXCLUSIVE) sólo un instante y no la recorre; desde aquí toda fila que se inserte o se
-- actualice ya se revisa. La siguiente migración la valida en su propia transacción, con un candado que no frena lecturas ni
-- escrituras (Codex f3-plan r3 #5 y r4 #5: juntas retendrían el candado exclusivo durante el recorrido).
-- lock_timeout 2 s: si una transacción larga tiene la tabla, el despliegue falla sin cambiar nada en vez de formar a los demás
-- detrás del candado. Se repite con `prisma migrate resolve --rolled-back 20261205180000_vrp_solo_listas_exactas_agregar`.
--
-- Reversión (no se ejecuta; sólo hacia adelante, ver .claude/rules/critical-warnings.md):
--   ALTER TABLE "VenueRolePermission" DROP CONSTRAINT "VenueRolePermission_exactSince_not_null";
SET LOCAL lock_timeout = '2s';

ALTER TABLE "VenueRolePermission"
  ADD CONSTRAINT "VenueRolePermission_exactSince_not_null" CHECK ("exactSince" IS NOT NULL) NOT VALID;
