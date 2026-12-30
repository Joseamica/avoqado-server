-- Se prenden juntas dos casillas que hasta hoy venían incluidas (hz:e255fb63:D1; founder, 29-dic: como Square):
--   · «Ver teléfono y correo del cliente» (customers:view-contact)
--   · «Entrar al panel (computadora)»     (panel:access)
-- Nadie de los negocios de hoy pierde nada: TODA lista guardada recibe las dos, sin mirar qué más trae (Codex, plan del panel r1 #3), y los
-- puestos de piso que nadie personalizó conservan la fábrica de hoy más las dos (`fabricaConContacto`, lo lee `efectivosDeFila`).
-- Gerente, recepción, lector, administrador y dueño sin lista no necesitan fila: la fábrica nueva se las da.
--
-- IDEMPOTENTE hasta que alguien quite una: correrla otra vez se la devolvería. Prisma la corre una sola vez.
-- Aparta las tablas como `20261228200000_permiso_abrir_cajon_sin_venta`: quien guarda un puesto espera y lee ya la lista con las dos.

BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'customers:view-contact'),
    "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
WHERE NOT ("exactPermissions" && ARRAY['*:*', '*:view-contact', 'customers:*', 'customers:view-contact']::TEXT[]);

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'panel:access'),
    "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
WHERE NOT ("exactPermissions" && ARRAY['*:*', '*:access', 'panel:*', 'panel:access']::TEXT[]);

UPDATE "PermissionSet"
SET "permissions" = array_append("permissions", 'customers:view-contact'),
    "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
WHERE NOT ("permissions" && ARRAY['*:*', '*:view-contact', 'customers:*', 'customers:view-contact']::TEXT[]);

UPDATE "PermissionSet"
SET "permissions" = array_append("permissions", 'panel:access'),
    "updatedAt" = GREATEST("updatedAt" + interval '1 millisecond', clock_timestamp() AT TIME ZONE 'UTC')
WHERE NOT ("permissions" && ARRAY['*:*', '*:access', 'panel:*', 'panel:access']::TEXT[]);

-- Mesero, cajera y cocina sin lista guardada. `exactPermissions` no se lee mientras la marca esté prendida; lleva la fábrica de ese día para que
-- un SERVIDOR de antes de la marca, si hubiera que regresar tan atrás, conceda lo mismo. `modifiedBy` es obligatorio: el dueño, o quien haya.
INSERT INTO "VenueRolePermission" ("id", "venueId", "role", "exactPermissions", "fabricaConContacto", "modifiedBy", "updatedAt")
SELECT 'c' || substr(md5(v.id || f.role::text || random()::text || clock_timestamp()::text), 1, 24),
       v.id, f.role, f.lista, true, quien.id, (clock_timestamp() AT TIME ZONE 'UTC')
FROM "Venue" v
CROSS JOIN (VALUES
  ('WAITER'::"StaffRole", ARRAY['analytics:read','area-tickets:deliver','area-tickets:issue','calendar:connect_self','cash-out:view_own','cash-out:withdraw','class-sessions:read-assigned','commissions:view_own','coupons:read','coupons:redeem','creditPacks:read','creditPacks:redeem','creditPacks:sell','customers:create','customers:read','customers:view-contact','delivery-channels:snooze','discounts:apply','discounts:read','estimates:create','home:read','inventory:log-waste','inventory:read','loyalty:read','marketing:read','menu:read','orders:cancel-unpaid','orders:create','orders:read','orders:read-all','orders:update','panel:access','payments:create','payments:read','products:read','referral:read','reviews:read','scale:use','serialized-inventory:create','serialized-inventory:sell','shifts:close','shifts:create','shifts:read','tables:read','tables:update','teams:read','tpv-payments:pay-later','tpv-shifts:close','tpv-shifts:create','tpv-sim-custody:accept','tpv-sim-custody:reject','tpv-tables:assign','tpv-time-entries:write','tpv:read','upsells:read']::TEXT[]),
  ('CASHIER'::"StaffRole", ARRAY['analytics:read','area-tickets:checkout','calendar:connect_self','cash-drawer:open-no-sale','cash-drawer:pos-section','commissions:view_own','coupons:read','coupons:redeem','creditPacks:read','creditPacks:redeem','creditPacks:sell','customers:create','customers:read','customers:view-contact','delivery-channels:snooze','discounts:apply','discounts:read','estimates:create','giftCards:read','giftCards:redeem','giftCards:sell','home:read','inventory:log-waste','inventory:read','loyalty:read','marketing:read','menu:read','orders:cancel-unpaid','orders:create','orders:read','orders:read-all','orders:update','panel:access','payments:create','payments:pos-section','payments:read','payments:reconcile-uncharged','payments:refund','products:read','referral:read','reservations:cancel','reservations:create','reservations:read','reservations:update','reviews:read','self-service:check-in','serialized-inventory:create','serialized-inventory:sell','shifts:close','shifts:create','shifts:read','tables:pay-any','tables:read','tables:update','teams:read','tpv-payments:pay-later','tpv-products:read','tpv-shifts:close','tpv-shifts:create','tpv-sim-custody:accept','tpv-sim-custody:reject','tpv-tables:assign','tpv-time-entries:write','upsells:read']::TEXT[]),
  ('KITCHEN'::"StaffRole", ARRAY['analytics:read','area-tickets:deliver','area-tickets:issue','calendar:connect_self','customers:view-contact','delivery-channels:snooze','home:read','inventory:read','menu:read','orders:read','orders:read-all','orders:update','panel:access','payments:read','products:read','scale:use']::TEXT[])
) AS f(role, lista)
CROSS JOIN LATERAL (
  SELECT c.id FROM (
    SELECT sv."staffId" AS id, CASE sv.role WHEN 'OWNER' THEN 0 WHEN 'ADMIN' THEN 2 ELSE 3 END AS orden FROM "StaffVenue" sv WHERE sv."venueId" = v.id
    UNION ALL
    SELECT so."staffId", 1 FROM "StaffOrganization" so WHERE so."organizationId" = v."organizationId" AND so.role = 'OWNER'
  ) c
  ORDER BY c.orden, c.id
  LIMIT 1
) quien
ON CONFLICT ("venueId", "role") DO NOTHING;

COMMIT;
