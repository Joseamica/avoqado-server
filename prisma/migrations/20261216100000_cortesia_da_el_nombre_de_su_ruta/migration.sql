-- Permisos como Square 4d-1 (hz:a3cf9914:D28), opción 3 del founder (15-dic): la cortesía tiene un solo nombre, el de su ruta
-- (`orders:comp`). El nombre viejo de la terminal (`tpv-orders:comp`) ya no concede nada: sólo se genera en la lista que baja a la
-- terminal instalada, cuando la lista concede `orders:comp`.
--
-- Regla 5 de los permisos (un renombre le da el nombre nuevo a quien tenía el viejo): quien guardó SÓLO el viejo recibe también
-- `orders:comp`, para no perder la cortesía. Medido en producción el 15-dic: 0 listas así (66 puestos traen los dos). Sólo avanza
-- la versión de lo que cambia.
--
-- A propósito NO borra el nombre viejo ni pone un candado en la base (Codex 4d código r4 #2): mientras se publica, el servidor
-- anterior sigue contestando a las terminales con lo guardado, y quitárselo ahí les escondería la cortesía hasta 5 minutos. El
-- nombre viejo guardado no concede nada, y cada guardado nuevo lo quita. La limpieza de lo que quede y el candado van en la
-- fase 6 (hz:a3cf9914:D29), cuando ya no corra un servidor que lo lea.

UPDATE "PermissionSet"
SET permissions = array_append(permissions, 'orders:comp'),
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY(permissions)
  AND NOT ('orders:comp' = ANY(permissions));

UPDATE "VenueRolePermission"
SET "exactPermissions" = array_append("exactPermissions", 'orders:comp'),
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
WHERE 'tpv-orders:comp' = ANY("exactPermissions")
  AND NOT ('orders:comp' = ANY("exactPermissions"));
