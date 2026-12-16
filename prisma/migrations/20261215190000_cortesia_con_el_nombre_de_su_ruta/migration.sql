-- Permisos como Square 4d (hz:a3cf9914:D28, Codex 4d código r3 #3): `tpv-orders:comp` ya no concede la cortesía; la concede
-- `orders:comp`, el nombre de su ruta. Regla 5 de los permisos: un renombre va con la migración que le da el nombre nuevo a quien
-- guardó el viejo. Lo guardado con el viejo y sin el nuevo recibe el nuevo (el viejo se queda: no concede nada y las terminales
-- instaladas lo reciben de `orders:comp`). La fecha avanza en lo que cambia, para que un editor abierto antes recargue (409).
-- Idempotente: una segunda corrida no encuentra nada. Medido en producción el 15-dic: 0 conjuntos y 0 puestos con sólo el viejo.
UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'orders:comp'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY(permissions) AND NOT ('orders:comp' = ANY(permissions));

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'orders:comp'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY("exactPermissions") AND NOT ('orders:comp' = ANY("exactPermissions"));
