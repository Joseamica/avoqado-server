import { Prisma } from '@prisma/client'

/**
 * La versión que dijo la terminal `t` en su último latido: `h."appVersionCode"` y su nombre, `h."appVersion"`, o null si no ha dicho ninguna
 * en esta sucursal. Guarda un latido cada pocos minutos y nadie los borra: el LIMIT por terminal y la sucursal (así empieza su índice) hacen
 * que la base lea sólo ése. Un `healthMetrics: { take: 1 }` de Prisma los lee todos.
 */
export const conSuUltimaVersionSql = Prisma.sql`LEFT JOIN LATERAL (
        SELECT th."appVersionCode", th."appVersion" FROM "TerminalHealth" th
        WHERE th."venueId" = t."venueId" AND th."terminalId" = t.id
        ORDER BY th."createdAt" DESC LIMIT 1
      ) h ON true`
