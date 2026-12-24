-- «Cobros por servicio» (`service-charges:read` / `service-charges:manage`, hz:bbceb700:D9): dar de alta en el panel el descorche, el
-- servicio por grupo y demás. Permiso nuevo de una pantalla que no existía: nadie pierde nada. Para que no nazca apagado en los puestos ya
-- guardados, se le da a quien hoy administra el catálogo hermano, «Formas de pago» (regla 3 de `permissions-policy.md`): quien lo ve, lo ve;
-- quien lo cambia, lo cambia (y lo ve). Lo que ya lo cubre (`service-charges:*`, `*:*`, `*:read`) no se toca.
--
-- Todas las filas de `VenueRolePermission` son listas exactas (`VenueRolePermission_exactSince_not_null`) y un `PermissionSet` también lo es.
-- IDEMPOTENTE: el WHERE excluye lo que ya lo tiene. Aparta las tablas como `20261214120000_permiso_editar_datos_de_la_sucursal`.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'service-charges:read'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE "exactPermissions" && ARRAY['tender-types:read', 'tender-types:manage', 'tender-types:*']::TEXT[]
  AND NOT ("exactPermissions" && ARRAY['service-charges:read', 'service-charges:*', '*:read', '*:*']::TEXT[]);

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'service-charges:manage'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE "exactPermissions" && ARRAY['tender-types:manage', 'tender-types:*']::TEXT[]
  AND NOT ("exactPermissions" && ARRAY['service-charges:manage', 'service-charges:*', '*:manage', '*:*']::TEXT[]);

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'service-charges:read'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE permissions && ARRAY['tender-types:read', 'tender-types:manage', 'tender-types:*']::TEXT[]
  AND NOT (permissions && ARRAY['service-charges:read', 'service-charges:*', '*:read', '*:*']::TEXT[]);

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'service-charges:manage'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE permissions && ARRAY['tender-types:manage', 'tender-types:*']::TEXT[]
  AND NOT (permissions && ARRAY['service-charges:manage', 'service-charges:*', '*:manage', '*:*']::TEXT[]);

COMMIT;
