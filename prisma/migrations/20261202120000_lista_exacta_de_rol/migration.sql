-- «Permisos como Square» (tarjeta hz:e255fb63:D3), fase 1: la fila de un rol puede guardar su LISTA EXACTA.
--
-- Aditiva: ninguna fila cambia. `exactCatalogVersion` nulo = la fila se evalúa como siempre (heredada). Sólo el editor nuevo de
-- «Roles y permisos» escribe una lista exacta (camino `cambios`), y desde ahí la lee el lector único
-- (`src/lib/permisosDelRol.ts`). Detalle: docs/audit/2026-12-02-permisos-como-square/promesa.md (workspace).

ALTER TABLE "VenueRolePermission"
  ADD COLUMN "exactPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "exactCatalogVersion" INTEGER;
