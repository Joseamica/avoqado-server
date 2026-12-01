-- hz:e255fb63:D3: el editor de «Roles y permisos» guarda la LISTA EXACTA de lo marcado. Columnas nuevas con default: las filas
-- de hoy quedan en el modo heredado (exactList = false) y se evalúan igual que antes.
-- AlterTable
ALTER TABLE "VenueRolePermission" ADD COLUMN     "decidedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "exactList" BOOLEAN NOT NULL DEFAULT false;
