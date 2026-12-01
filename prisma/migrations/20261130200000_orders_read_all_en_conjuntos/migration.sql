-- «Ver el historial de ventas de todo el equipo (POS y terminal)» (`orders:read-all`).
--
-- El permiso nace de fábrica en todo rol que hoy lee cuentas, y las filas de VenueRolePermission SUMAN a los de fábrica
-- (ningún rol de fábrica trae `*:*`), así que ahí no hace falta nada. Un conjunto de permisos (PermissionSet) en cambio
-- REEMPLAZA al rol: sin este backfill, quien tenga uno dejaría de ver el historial de sus compañeros al publicar.
--
-- Se le agrega a todo conjunto que HOY concede `orders:read` o `payments:read` (las dos puertas de las listas que el permiso
-- recorta), por sí, por una dependencia o por un comodín. La lista la
-- calcula el evaluador real y la amarra la prueba `tests/unit/lib/permissions.conjuntosLeenCuentas.test.ts`: si cambia el
-- catálogo, la prueba truena hasta que esta lista se ponga al día.
--
-- IDEMPOTENTE: el `NOT ('orders:read-all' = ANY(...))` hace que una segunda corrida no encuentre filas. Los conjuntos con
-- `*:*` u `orders:*` ya lo conceden y se dejan como están.

BEGIN;

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'orders:read-all'),
    "updatedAt" = NOW()
WHERE permissions && ARRAY[
-- <CONCEDEN_ORDERS_READ>
  '*:*',
  '*:read',
  'accounting:manage',
  'accounting:read',
  'accounting:reconcile',
  'analytics:export',
  'analytics:read',
  'area-tickets:cancel',
  'area-tickets:checkout',
  'area-tickets:deliver',
  'cash-machine:resolve',
  'commissions:read',
  'coupons:redeem',
  'discounts:apply',
  'estimates:create',
  'home:read',
  'online-orders:manage',
  'online-orders:pause',
  'orders:*',
  'orders:attach-customer',
  'orders:cancel',
  'orders:cancel-unpaid',
  'orders:create',
  'orders:merge',
  'orders:read',
  'orders:update',
  'payment:create-manual',
  'payments:*',
  'payments:create',
  'payments:read',
  'payments:refund',
  'payments:routing-manage',
  'payments:routing-read',
  'reviews:read',
  'settlements:read',
  'shifts:close',
  'shifts:read',
  'tables:read',
  'tpv-orders:comp',
  'tpv-orders:discount',
  'tpv-orders:void',
  'tpv-payments:pay-later',
  'tpv-payments:send-receipt',
  'tpv-reports:pay-later-aging',
  'tpv-reports:read',
  'tpv-shifts:close',
  'tpv-tables:assign',
  'tpv:command',
  'tpv:read'
-- </CONCEDEN_ORDERS_READ>
]::text[]
  AND NOT ('orders:read-all' = ANY (permissions))
  AND NOT ('orders:*' = ANY (permissions))
  AND NOT ('*:*' = ANY (permissions));

COMMIT;
