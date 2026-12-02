-- «Crear Conjunto» de permisos deja guardar los tres niveles (hz:e255fb63:D8).
--
-- ADMIN y OWNER traen ahora `tpv-payments:*` de fábrica (antes sólo `tpv-payments:send-receipt`), para que el candado de
-- conjuntos de permisos les deje otorgar «pagar después» (`tpv-payments:pay-later`), que ya traían mesero, cajero y gerente.
--
-- Por qué hace falta esta migración: un comodín no arrastra dependencias, así que el cambio no le abre nada a nadie... salvo
-- a la fila que ya tenía QUITADA una pieza de `tpv-payments`. Al quitar una pieza el comodín se abre en sus piezas sueltas,
-- entra `tpv-payments:pay-later` con su nombre, y ese permiso implica `orders:read`, `orders:create`, `customers:read` y
-- `payments:create`: lo implicado por un permiso que el rol conserva vuelve, aunque el negocio lo hubiera quitado. Para que
-- nada reviva, a esas filas se les deja quitado también «pagar después» (que hasta hoy no tenían).
--
-- No se toca la fila a la que el negocio ya le había DADO «pagar después» a mano (en `permissions`): ya lo tenía, así que no
-- gana nada, y quitárselo sí le cambiaría lo que puede hacer.
--
-- La regla la amarra `tests/unit/lib/permissions.nivelesDeConjuntos.test.ts` (lo efectivo antes y después, patrón por
-- patrón) y la ejecuta `tests/integration/permissions/pagarDespuesNoRevive.integration.test.ts`.
--
-- IDEMPOTENTE: el `NOT ('tpv-payments:pay-later' = ANY(...))` hace que una segunda corrida no encuentre filas. En la foto de
-- producción del 30-nov no hay ninguna fila así; es el seguro por si aparece una antes de publicar.

BEGIN;

UPDATE "VenueRolePermission"
SET "deniedPermissions" = array_append("deniedPermissions", 'tpv-payments:pay-later'),
    "updatedAt" = NOW()
WHERE role IN ('ADMIN', 'OWNER')
  AND EXISTS (SELECT 1 FROM unnest("deniedPermissions") AS quitado WHERE quitado LIKE 'tpv-payments:%')
  AND NOT ('tpv-payments:pay-later' = ANY ("deniedPermissions"))
  AND NOT (permissions && ARRAY['tpv-payments:pay-later', 'tpv-payments:*', '*:*']::text[]);

COMMIT;
