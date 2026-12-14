-- «Editar datos de la sucursal» (`venues:edit-info`, hz:a3cf9914:D31 / hz:b82ca1b7:D3, founder «A» 14-dic): guardar nombre, dirección,
-- teléfono, logo, portada y colores de la sucursal. Se parte de `venues:manage`, que sigue protegiendo lo demás (giro, zona horaria,
-- ventas, correo, borrar, suspender…). Por la regla 3 de `permissions-policy.md`, quien HOY puede guardar los datos (su lista le
-- concede `venues:manage`) recibe el nombre nuevo, para no perder nada. Qué concede `venues:manage` se midió con el evaluador real
-- (Codex r1 #7; lo fija `tests/unit/architecture/migracionEditarDatosDeLaSucursal.test.ts`):
--  - lista exacta (`filaConcede`, sin dependencias): `venues:manage` o `*:manage`, y SÓLO si ya lee la sucursal (`venues:read` o un
--    comodín que la cubra; Codex r2 #3): «Este local» la lee con `GET /venues/:venueId`, y darle la casilla a quien no puede abrirla
--    sería un permiso que no se puede usar (y darle también la lectura, dar de más). Como `20261209100300_permiso_administrar_cajas`.
--    El editor no deja guardar `venues:manage` sin `venues:read` (`DEPENDENCIAS_DEL_EDITOR`), así que esto sólo excluye listas hechas
--    a mano;
--  - fila heredada y `PermissionSet` (con dependencias): además `billing:subscriptions:manage` y `billing:payment-methods:manage`,
--    que por el alias de facturación traen `venues:manage` (una heredada con `venues:manage` negado no lo tiene).
-- Lo que ya lo cubre (`venues:edit-info`, `venues:*`, `*:*`) no se toca. Las demás empiezan apagadas: de fábrica la traen DUEÑO y
-- ADMIN por su `venues:*`. Medido en producción el 10-dic: ningún puesto debajo de ADMIN trae `venues:manage`.
--
-- IDEMPOTENTE: el WHERE excluye lo que ya lo tiene; una segunda corrida no cambia nada. `updatedAt` en UTC explícito.
-- Aparta las tablas como `20261209100300_permiso_administrar_cajas`: EXCLUSIVE choca con el ROW EXCLUSIVE de quien guarda un puesto o
-- un conjunto, así un «Guardar» que ya leyó termina primero y esta migración suma sobre lo que guardó. Las lecturas no esperan.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET permissions = CASE WHEN "exactSince" IS NULL THEN array_append(permissions, 'venues:edit-info') ELSE permissions END,
    "exactPermissions" = CASE
      WHEN "exactSince" IS NOT NULL THEN array_append("exactPermissions", 'venues:edit-info')
      ELSE "exactPermissions"
    END,
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE (
    "exactSince" IS NULL
    AND permissions && ARRAY['venues:manage', '*:manage', 'billing:subscriptions:manage', 'billing:payment-methods:manage']::TEXT[]
    AND NOT ('venues:manage' = ANY("deniedPermissions"))
    AND NOT (permissions && ARRAY['venues:edit-info', 'venues:*', '*:*']::TEXT[])
  )
  OR (
    "exactSince" IS NOT NULL
    AND "exactPermissions" && ARRAY['venues:manage', '*:manage']::TEXT[]
    AND NOT ("exactPermissions" && ARRAY['venues:edit-info', 'venues:*', '*:*']::TEXT[])
    AND ("exactPermissions" && ARRAY['venues:read', '*:read']::TEXT[])
  );

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'venues:edit-info'),
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE permissions && ARRAY['venues:manage', '*:manage', 'billing:subscriptions:manage', 'billing:payment-methods:manage']::TEXT[]
  AND NOT (permissions && ARRAY['venues:edit-info', 'venues:*', '*:*']::TEXT[]);

COMMIT;
