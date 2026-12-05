import type { PrismaClient } from '@prisma/client'

/**
 * «Permisos como Square», fase 3c (hz:e255fb63:D3): desde las migraciones `…_vrp_solo_listas_exactas_*` la base no acepta filas
 * heredadas (CHECK `exactSince IS NOT NULL`) y la marca `PlatformSettings.listasExactasDesde` ya está puesta. Las pruebas de la
 * TRANSICIÓN (el script de la fase 3 y el corte en un solo paso) necesitan el piso de antes: filas heredadas y la marca vacía.
 * `pisoAntesDe3c` lo pone al empezar el archivo y devuelve con qué dejarlo como estaba (el CHECK, validado, y la marca).
 *
 * 🔴 Sólo con una base PROPIA del proceso (`CI_DB_POR_PROCESO=1`, como el CI y la nube, o `PERMISOS_F3_BASE_PROPIA=1`): quitar el
 * CHECK y la marca le cambia el piso a cualquier otro archivo que corra a la vez en la misma base.
 */
export const BASE_PROPIA = process.env.CI_DB_POR_PROCESO === '1' || process.env.PERMISOS_F3_BASE_PROPIA === '1'

export async function pisoAntesDe3c(prisma: PrismaClient): Promise<() => Promise<void>> {
  const [{ existia }] = await prisma.$queryRaw<Array<{ existia: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VenueRolePermission_exactSince_not_null') AS existia`
  const marca = (await prisma.platformSettings.findUnique({ where: { id: 'default' } }))?.listasExactasDesde ?? null
  await prisma.$executeRaw`ALTER TABLE "VenueRolePermission" DROP CONSTRAINT IF EXISTS "VenueRolePermission_exactSince_not_null"`
  await prisma.platformSettings.updateMany({ where: { id: 'default' }, data: { listasExactasDesde: null } })
  return async () => {
    if (marca)
      await prisma.platformSettings.upsert({
        where: { id: 'default' },
        create: { id: 'default', listasExactasDesde: marca },
        update: { listasExactasDesde: marca },
      })
    // Validado de una vez: si el archivo dejó una fila heredada, esto truena y lo dice en vez de dejar la base sin el CHECK.
    if (existia)
      await prisma.$executeRaw`ALTER TABLE "VenueRolePermission" ADD CONSTRAINT "VenueRolePermission_exactSince_not_null" CHECK ("exactSince" IS NOT NULL)`
  }
}
