-- «Administrar cajas» (`cash-registers:manage`, varias cajas hz:de3ca3e4:D1, D-M12): crear, renombrar, fondo sugerido, archivar y
-- elegir la caja de un aparato. Nace de fábrica en GERENTE, ADMINISTRADOR y DUEÑO (`DEFAULT_PERMISSIONS`). Por la regla 3 de
-- `permissions-policy.md` esta migración se lo da también a las filas GUARDADAS de esos tres puestos:
--  - heredadas (`exactSince` nulo): ya lo reciben de fábrica; se agrega a `permissions` para que quede explícito.
--  - exactas: se agrega a `exactPermissions`, salvo que ya lo cubra un comodín (`*:*`, `cash-registers:*`) o que el dueño haya
--    dejado el puesto SIN permisos (lista vacía o sólo `sin-permisos:ninguno`): esa decisión no se pisa.
-- Los demás puestos guardados empiezan apagados.
--
-- IDEMPOTENTE: el WHERE excluye las filas que ya lo tienen; una segunda corrida no cambia nada. Un solo UPDATE (atómico). `updatedAt`
-- en UTC explícito: la columna guarda UTC y la sesión local está en America/Mexico_City.
--
-- Codex vc-codigo-r1 #9: aparta la tabla igual que el script de listas exactas (`permisos-f3-migrar-a-lista-exacta.ts`): EXCLUSIVE
-- choca con el ROW EXCLUSIVE que todo escritor de un puesto toma en `candadosDePuestos` ANTES de leer su fila, así un «Guardar» del
-- editor que ya leyó termina primero y la migración suma el permiso sobre lo que guardó (o el editor espera y lee lo nuevo). Las
-- lecturas no esperan. Dura lo que el UPDATE.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET permissions = CASE WHEN "exactSince" IS NULL THEN array_append(permissions, 'cash-registers:manage') ELSE permissions END,
    "exactPermissions" = CASE
      WHEN "exactSince" IS NOT NULL THEN array_append("exactPermissions", 'cash-registers:manage')
      ELSE "exactPermissions"
    END,
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE role IN ('MANAGER', 'ADMIN', 'OWNER')
  AND (
    ("exactSince" IS NULL AND NOT ('cash-registers:manage' = ANY(permissions)))
    OR (
      "exactSince" IS NOT NULL
      AND NOT ("exactPermissions" && ARRAY['cash-registers:manage', 'cash-registers:*', '*:*']::TEXT[])
      AND EXISTS (SELECT 1 FROM unnest("exactPermissions") AS p WHERE p <> 'sin-permisos:ninguno')
    )
  );

COMMIT;
