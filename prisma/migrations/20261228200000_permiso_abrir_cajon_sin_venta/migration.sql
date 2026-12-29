-- «Abrir el cajón sin una venta» (`cash-drawer:open-no-sale`, hz:e255fb63:D1; founder, 28-dic). Hoy el POS se lo deja a cualquiera. Desde
-- aquí lo decide esta casilla: cajera, gerente, administrador y dueño la reciben en sus listas guardadas, para que nadie de ellos pierda el
-- cajón al actualizar la app. Mesero, cocina, recepción y consulta NO, a propósito: lo abren con el PIN de un gerente.
-- Un conjunto de permisos reemplaza la lista del puesto: la recibe sólo si todas las personas ACTIVAS que lo usan son de esos puestos.
--
-- IDEMPOTENTE: el WHERE excluye lo que ya la tiene o la cubre (medido con el evaluador real en `cajonSinVenta.test.ts`). Aparta las tablas
-- como `20261215180000_casillas_de_secciones_del_pos`, y la fecha es la real de la escritura por la misma razón.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'cash-drawer:open-no-sale'),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactSince" IS NOT NULL
  AND role IN ('CASHIER', 'MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')
  AND NOT ("exactPermissions" && ARRAY['*:*', '*:open-no-sale', 'cash-drawer:*', 'cash-drawer:open-no-sale']::TEXT[]);

-- Los puestos que un comodín ya cubre no la reciben, pero su fecha también avanza: un editor abierto desde antes recibe «Recarga la
-- página» (409) en vez de guardar la lista vieja, sin la casilla.
UPDATE "VenueRolePermission"
SET "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactSince" IS NOT NULL
  AND "exactPermissions" && ARRAY['*:*', '*:open-no-sale', 'cash-drawer:*']::TEXT[];

UPDATE "PermissionSet" ps
SET permissions = array_append(ps.permissions, 'cash-drawer:open-no-sale'),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
FROM (
  SELECT sv."permissionSetId" AS id
  FROM "StaffVenue" sv
  JOIN "Staff" s ON s.id = sv."staffId" AND s.active
  WHERE sv."permissionSetId" IS NOT NULL AND sv.active
  GROUP BY sv."permissionSetId"
  HAVING bool_and(sv.role IN ('CASHIER', 'MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN'))
) m
WHERE m.id = ps.id
  AND NOT (ps.permissions && ARRAY['*:*', '*:open-no-sale', 'cash-drawer:*', 'cash-drawer:open-no-sale']::TEXT[]);

COMMIT;
