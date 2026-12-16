-- Permisos como Square 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): la cortesía se guarda con UN solo nombre, el de su ruta
-- (`orders:comp`). `tpv-orders:comp` ya no se guarda: el SERVIDOR lo genera sólo en la lista que baja a las terminales instaladas,
-- con la misma decisión que la ruta (`conNombresViejosDeLaTerminal`).
-- 1. Lo guardado con el viejo pasa al nuevo, sin repetirlo, y la fecha avanza (un editor abierto antes recibe «Recarga la página»).
-- 2. La base ya no deja guardar el viejo. Un servidor de antes que guarde durante el despliegue recibe el error y no escribe.
-- La tabla se aparta como en las otras migraciones de puestos: un «Guardar Cambios» en curso termina antes o espera.
-- Idempotente en sus UPDATE: una segunda corrida no encuentra nada. Medido en producción el 15-dic: 66 de 73 puestos con el
-- viejo, todos con el nuevo también (nadie gana ni pierde la cortesía); 0 conjuntos.
BEGIN;
LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;
LOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;

UPDATE "PermissionSet"
SET permissions = array_remove(CASE WHEN 'orders:comp' = ANY(permissions) THEN permissions ELSE array_append(permissions, 'orders:comp') END, 'tpv-orders:comp'),
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY(permissions);

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_remove(CASE WHEN 'orders:comp' = ANY("exactPermissions") THEN "exactPermissions" ELSE array_append("exactPermissions", 'orders:comp') END, 'tpv-orders:comp'),
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY("exactPermissions");

ALTER TABLE "PermissionSet" ADD CONSTRAINT "PermissionSet_cortesia_un_solo_nombre" CHECK (NOT ('tpv-orders:comp' = ANY(permissions)));
ALTER TABLE "VenueRolePermission" ADD CONSTRAINT "VenueRolePermission_cortesia_un_solo_nombre" CHECK (NOT ('tpv-orders:comp' = ANY("exactPermissions")));

COMMIT;
