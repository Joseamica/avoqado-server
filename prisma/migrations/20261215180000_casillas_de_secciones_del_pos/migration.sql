-- «Entrar a Inventario / Ventas / Caja en el POS» (hz:a3cf9914:D28, bloque 4c; dirección A del founder, 14-dic).
-- Hasta hoy el POS decide estas tres secciones por PUESTO (`RoleManager.kt`): Inventario = gerente para arriba; Ventas,
-- Caja y Cierre del día = cajero para arriba. Desde 4c las decide por estas casillas. Por la regla 3 de `permissions-policy.md`,
-- cada casilla nace prendida SÓLO para quien hoy entra, para que nadie gane ni pierda una sección al actualizar:
--  - lista exacta de esos puestos (la base ya no admite listas heredadas desde la fase 3c);
--  - conjunto de permisos que usan SÓLO personas ACTIVAS de esos puestos (un conjunto reemplaza la lista del puesto). Uno que
--    comparten un gerente y un mesero no la recibe: dársela le abriría la sección al mesero; el gerente la pierde y el dueño la ve
--    apagada en el editor del conjunto (Codex r1 #11; medido el 15-dic: 0 conjuntos en producción). Uno sin personas activas
--    tampoco: no hay a quién dejarle lo de hoy, y el editor lo enseña apagado.
--  - y sólo si la lista ya trae lo que la sección necesita (la dependencia del editor): Inventario, `inventory:read`; Ventas,
--    `payments:read`; Caja, `payments:read` y `payments:create` (Codex r2 #1). Medido el 15-dic: las 68 listas exactas de esos
--    puestos ya lo traen, así que nadie pierde una sección por esto; sin la condición, el editor enseñaría la casilla prendida
--    con su dependencia apagada.
-- Lo que ya la cubre (la casilla, su comodín de recurso, `*:pos-section`, `*:*`) no se toca; esa lista la mide con el evaluador
-- real `tests/unit/architecture/seccionesDelPos.test.ts`. Medido en producción el 15-dic: ninguna lista de mesero, cocina,
-- recepción o consulta trae `inventory:*`, `payments:*` ni `cash-drawer:*`, así que nadie más gana una sección por comodín.
-- Son casillas de NAVEGACIÓN: ninguna ruta del SERVIDOR las pide; cada dato lo sigue cuidando su propio permiso.
--
-- IDEMPOTENTE: el WHERE excluye lo que ya la tiene; una segunda corrida no cambia nada. `updatedAt` en UTC explícito y con la
-- hora REAL de la escritura (`clock_timestamp()`, no la del inicio de la transacción, que puede quedar antes de un guardado que
-- terminó mientras esta migración esperaba el candado; Codex r2 #7).
-- Aparta las tablas como `20261214120000_permiso_editar_datos_de_la_sucursal`. El editor de puestos toma ROW EXCLUSIVE ANTES
-- de leer (`candadosDePuestos`), así que un «Guardar» en curso termina primero y uno que empieza después lee ya con la casilla;
-- un editor abierto desde antes recibe «el puesto cambió, recarga» (409) porque `updatedAt` cambia; uno de un puesto de fábrica,
-- porque su versión lleva la huella del catálogo (`versionDeFabrica`, Codex r2 #10).

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

-- casilla: inventory:pos-section
UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'inventory:pos-section'),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactSince" IS NOT NULL
  AND role IN ('MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')
  AND NOT ("exactPermissions" && ARRAY['*:*', '*:pos-section', 'inventory:*', 'inventory:pos-section']::TEXT[])
  AND "exactPermissions" && ARRAY['*:*', '*:read', 'inventory:*', 'inventory:read']::TEXT[];

-- casilla: payments:pos-section
UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'payments:pos-section'),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactSince" IS NOT NULL
  AND role IN ('CASHIER', 'MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')
  AND NOT ("exactPermissions" && ARRAY['*:*', '*:pos-section', 'payments:*', 'payments:pos-section']::TEXT[])
  AND "exactPermissions" && ARRAY['*:*', '*:read', 'payments:*', 'payments:read']::TEXT[];

-- casilla: cash-drawer:pos-section
UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'cash-drawer:pos-section'),
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
WHERE "exactSince" IS NOT NULL
  AND role IN ('CASHIER', 'MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')
  AND NOT ("exactPermissions" && ARRAY['*:*', '*:pos-section', 'cash-drawer:*', 'cash-drawer:pos-section']::TEXT[])
  AND "exactPermissions" && ARRAY['*:*', '*:read', 'payments:*', 'payments:read']::TEXT[]
  AND "exactPermissions" && ARRAY['*:*', '*:create', 'payments:*', 'payments:create']::TEXT[];

-- conjuntos: UNA sentencia para las tres casillas, así todas leen la misma foto de quién usa cada conjunto (Codex r2 #7).
-- Sólo cuentan las personas activas, en la sucursal Y en la plataforma: una baja no le quita la sección a quien sigue
-- (Codex r2 #6, r3 #5). Un conjunto concede también lo que sus permisos implican (`resolvePermissions`): con «Cambiar
-- inventario» ya lee el inventario. Por eso sus listas de «ya trae lo que la sección necesita» son más largas que las de un
-- puesto; las calcula el evaluador real en `seccionesDelPos.test.ts` (Codex r3 #6).
WITH miembros AS (
  SELECT sv."permissionSetId" AS id,
         bool_and(sv.role IN ('MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')) AS gerentes,
         bool_and(sv.role IN ('CASHIER', 'MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN')) AS cajeros
  FROM "StaffVenue" sv
  JOIN "Staff" s ON s.id = sv."staffId" AND s.active
  WHERE sv."permissionSetId" IS NOT NULL AND sv.active
  GROUP BY sv."permissionSetId"
), nuevas AS (
  SELECT ps.id, array_remove(ARRAY[
      CASE WHEN m.gerentes
            AND NOT (ps.permissions && ARRAY['*:*', '*:pos-section', 'inventory:*', 'inventory:pos-section']::TEXT[])
            AND ps.permissions && ARRAY['*:*', '*:read', 'area-tickets:checkout', 'area-tickets:configure', 'area-tickets:issue', 'coupons:redeem', 'discounts:apply', 'inventory-transfers:approve', 'inventory-transfers:dispatch', 'inventory-transfers:read', 'inventory-transfers:receive', 'inventory-transfers:request', 'inventory:*', 'inventory:adjust', 'inventory:create', 'inventory:delete', 'inventory:org-manage', 'inventory:read', 'inventory:update', 'orders:create', 'orders:merge', 'orders:update', 'serialized-inventory:change-category', 'sim-custody:approve-registration', 'sim-custody:assign-to-promoter', 'sim-custody:assign-to-promoter-direct', 'sim-custody:assign-to-supervisor', 'sim-custody:collect-from-promoter', 'sim-custody:collect-from-supervisor', 'sim-custody:reassign', 'sim-custody:reassign-supervisor', 'sim-custody:view-all-supervisors', 'tpv-orders:comp', 'tpv-orders:discount', 'tpv-orders:void', 'tpv-payments:pay-later', 'tpv:create']::TEXT[]
           THEN 'inventory:pos-section' END,
      CASE WHEN m.cajeros
            AND NOT (ps.permissions && ARRAY['*:*', '*:pos-section', 'payments:*', 'payments:pos-section']::TEXT[])
            AND ps.permissions && ARRAY['*:*', '*:read', 'accounting:manage', 'accounting:read', 'accounting:reconcile', 'analytics:export', 'analytics:read', 'area-tickets:cancel', 'area-tickets:checkout', 'area-tickets:configure', 'area-tickets:deliver', 'cash-machine:resolve', 'commissions:approve', 'commissions:create', 'commissions:delete', 'commissions:org-manage', 'commissions:payout', 'commissions:read', 'commissions:update', 'coupons:redeem', 'discounts:apply', 'estimates:create', 'goals:org-manage', 'home:read', 'online-orders:manage', 'online-orders:pause', 'orders:attach-customer', 'orders:cancel', 'orders:cancel-unpaid', 'orders:create', 'orders:merge', 'orders:read', 'orders:update', 'payment:create-manual', 'payments:*', 'payments:create', 'payments:read', 'payments:refund', 'payments:refund-to-cash', 'payments:routing-manage', 'payments:routing-read', 'reviews:read', 'scale:configure', 'settlements:read', 'settlements:simulate', 'shifts:close', 'shifts:create', 'shifts:read', 'shifts:update', 'tables:read', 'tpv-factory-reset:execute', 'tpv-kiosk:enable', 'tpv-messages:read', 'tpv-messages:send', 'tpv-orders:comp', 'tpv-orders:discount', 'tpv-orders:void', 'tpv-payments:pay-later', 'tpv-payments:send-receipt', 'tpv-reports:export', 'tpv-reports:pay-later-aging', 'tpv-reports:read', 'tpv-settings:read', 'tpv-settings:update', 'tpv-shifts:close', 'tpv-shifts:create', 'tpv-tables:assign', 'tpv-terminal:settings', 'tpv:command', 'tpv:command:bulk', 'tpv:command:config', 'tpv:command:geofence', 'tpv:command:lock', 'tpv:command:maintenance', 'tpv:command:restart', 'tpv:command:schedule', 'tpv:command:shutdown', 'tpv:command:wipe', 'tpv:create', 'tpv:delete', 'tpv:read']::TEXT[]
           THEN 'payments:pos-section' END,
      CASE WHEN m.cajeros
            AND NOT (ps.permissions && ARRAY['*:*', '*:pos-section', 'cash-drawer:*', 'cash-drawer:pos-section']::TEXT[])
            AND ps.permissions && ARRAY['*:*', '*:read', 'accounting:manage', 'accounting:read', 'accounting:reconcile', 'analytics:export', 'analytics:read', 'area-tickets:cancel', 'area-tickets:checkout', 'area-tickets:configure', 'area-tickets:deliver', 'cash-machine:resolve', 'commissions:approve', 'commissions:create', 'commissions:delete', 'commissions:org-manage', 'commissions:payout', 'commissions:read', 'commissions:update', 'coupons:redeem', 'discounts:apply', 'estimates:create', 'goals:org-manage', 'home:read', 'online-orders:manage', 'online-orders:pause', 'orders:attach-customer', 'orders:cancel', 'orders:cancel-unpaid', 'orders:create', 'orders:merge', 'orders:read', 'orders:update', 'payment:create-manual', 'payments:*', 'payments:create', 'payments:read', 'payments:refund', 'payments:refund-to-cash', 'payments:routing-manage', 'payments:routing-read', 'reviews:read', 'scale:configure', 'settlements:read', 'settlements:simulate', 'shifts:close', 'shifts:create', 'shifts:read', 'shifts:update', 'tables:read', 'tpv-factory-reset:execute', 'tpv-kiosk:enable', 'tpv-messages:read', 'tpv-messages:send', 'tpv-orders:comp', 'tpv-orders:discount', 'tpv-orders:void', 'tpv-payments:pay-later', 'tpv-payments:send-receipt', 'tpv-reports:export', 'tpv-reports:pay-later-aging', 'tpv-reports:read', 'tpv-settings:read', 'tpv-settings:update', 'tpv-shifts:close', 'tpv-shifts:create', 'tpv-tables:assign', 'tpv-terminal:settings', 'tpv:command', 'tpv:command:bulk', 'tpv:command:config', 'tpv:command:geofence', 'tpv:command:lock', 'tpv:command:maintenance', 'tpv:command:restart', 'tpv:command:schedule', 'tpv:command:shutdown', 'tpv:command:wipe', 'tpv:create', 'tpv:delete', 'tpv:read']::TEXT[]
            AND ps.permissions && ARRAY['*:*', '*:create', 'area-tickets:cancel', 'area-tickets:checkout', 'area-tickets:configure', 'payments:*', 'payments:create', 'tpv-payments:pay-later', 'tpv:create']::TEXT[]
           THEN 'cash-drawer:pos-section' END
    ]::TEXT[], NULL) AS agregar
  FROM "PermissionSet" ps
  JOIN miembros m ON m.id = ps.id
)
UPDATE "PermissionSet" ps
SET permissions = ps.permissions || n.agregar,
    "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
FROM nuevas n
WHERE n.id = ps.id AND cardinality(n.agregar) > 0;

COMMIT;
