-- hz:e255fb63:D3: el editor de «Roles y permisos» guarda la LISTA EXACTA de lo marcado. Columnas nuevas sin datos: las filas
-- de hoy no tienen sello, quedan en el modo heredado y se evalúan igual que antes.
-- AlterTable
ALTER TABLE "VenueRolePermission" ADD COLUMN     "decidedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "exactListSeal" TEXT;
