-- «Configurar reservaciones» (`reservations:configure`, hz:0e9fdf20:D25): depósito, cancelación, horario en línea y marca. Hasta hoy
-- guardarlos pedía `reservations:update`, el mismo permiso con el que se mueve una cita. Se parte en dos para poder darle la agenda a
-- quien cobra sin darle las reglas del negocio. Por la regla 3 de `permissions-policy.md`, un puesto o conjunto YA GUARDADO que hoy puede
-- guardarlos lo recibe: nadie pierde nada (como Toast y Square al partir un permiso; founder, 15-dic). Sólo cambia la fábrica.
-- La agenda que gana CASHIER de fábrica no se le agrega a un CASHIER guardado: esa lista la decidió su dueño.
--
-- Todas las filas de `VenueRolePermission` y todo `PermissionSet` son listas exactas. IDEMPOTENTE: el WHERE excluye lo que ya lo tiene.
-- Aparta las tablas como `20261214120000_permiso_editar_datos_de_la_sucursal`; `clock_timestamp()` por `20261215180000`.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'reservations:configure'), "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactPermissions" && ARRAY['reservations:update', '*:update']::TEXT[]
  AND NOT ("exactPermissions" && ARRAY['reservations:configure', 'reservations:*', '*:configure', '*:*']::TEXT[]);

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'reservations:configure'), "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE permissions && ARRAY['reservations:update', '*:update']::TEXT[]
  AND NOT (permissions && ARRAY['reservations:configure', 'reservations:*', '*:configure', '*:*']::TEXT[]);

-- A quien un comodín ya se lo da sólo le avanza la fecha: un editor abierto desde antes guardaría la lista del catálogo viejo, sin la
-- casilla nueva. Con la fecha nueva recibe «Recarga la página» (409), como en `20261215180000`.
UPDATE "VenueRolePermission"
SET "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactPermissions" && ARRAY['reservations:*', '*:configure', '*:*']::TEXT[];

COMMIT;
