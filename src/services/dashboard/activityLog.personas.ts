import prisma from '../../utils/prismaClient'
import { membresiasEnLosDatos } from './activityLog.format'

/**
 * Permisos 4e-3 (hz:1c2e2347:D7): el nombre de cada persona que viene en `data` (quien autorizó, quien puso un descuento), por id de su
 * membresía. La bitácora guarda sólo el id y lo escrito no se toca: el nombre se busca al leer, en una sola consulta y nunca fuera de
 * `alcance` (las sucursales de la bitácora que se lee). A propósito sin filtrar `active`: un gerente dado de baja sigue saliendo con su
 * nombre.
 *
 * Aparte de `activity-log.service` porque `tests/__helpers__/setup.ts` simula ese módulo en todas las pruebas (sólo `logAction`).
 */
export async function personasDeLaBitacora(
  filas: { data: unknown }[],
  alcance: { venueId: string | { in: string[] } },
): Promise<Record<string, string>> {
  const ids = membresiasEnLosDatos(filas)
  if (ids.length === 0) return {}
  const membresias = await prisma.staffVenue.findMany({
    where: { id: { in: ids }, ...alcance },
    select: { id: true, staff: { select: { firstName: true, lastName: true } } },
    take: ids.length,
  })
  return Object.fromEntries(membresias.map(m => [m.id, `${m.staff.firstName} ${m.staff.lastName}`.trim()]).filter(([, nombre]) => nombre))
}
