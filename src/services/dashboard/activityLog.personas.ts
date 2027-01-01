import prisma from '../../utils/prismaClient'
import { esContacto } from '../../lib/contactoDelCliente'
import { nombreDelCliente } from '../customers/contactoOculto'
import { clientesEnLosDatos, membresiasEnLosDatos } from './activityLog.format'

/** Postgres admite 32,767 parámetros por consulta; una descarga trae hasta 10,000 renglones, y cada lote hasta 100 clientes. */
const POR_CONSULTA = 5_000

/**
 * Permisos 4e-3 (hz:1c2e2347:D7): el nombre de cada persona que viene en `data` (quien autorizó, quien puso un descuento), por id de su
 * membresía. La bitácora guarda sólo el id y lo escrito no se toca: el nombre se busca al leer, en una sola consulta y nunca fuera de
 * `alcance` (las sucursales de la bitácora que se lee). A propósito sin filtrar `active`: un gerente dado de baja sigue saliendo con su
 * nombre. Y el de cada cliente del que habla el renglón (hz:2d85d6fc:D16), con la misma regla.
 *
 * Aparte de `activity-log.service` porque `tests/__helpers__/setup.ts` simula ese módulo en todas las pruebas (sólo `logAction`).
 */
export async function personasDeLaBitacora(
  filas: { data: unknown; entity?: string | null; entityId?: string | null }[],
  alcance: { venueId: string | { in: string[] } },
): Promise<Record<string, string>> {
  const nombres: Array<[string, string]> = []
  const ids = membresiasEnLosDatos(filas)
  if (ids.length > 0) {
    const membresias = await prisma.staffVenue.findMany({
      where: { id: { in: ids }, ...alcance },
      select: { id: true, staff: { select: { firstName: true, lastName: true } } },
      take: ids.length,
    })
    nombres.push(...membresias.map(m => [m.id, `${m.staff.firstName} ${m.staff.lastName}`.trim()] as [string, string]))
  }
  const clientes = clientesEnLosDatos(filas)
  for (let i = 0; i < clientes.length; i += POR_CONSULTA) {
    const tanda = clientes.slice(i, i + POR_CONSULTA)
    const fichas = await prisma.customer.findMany({
      where: { id: { in: tanda }, ...alcance },
      select: { id: true, firstName: true, lastName: true },
      take: tanda.length,
    })
    // 🔴 Un teléfono o un correo puesto como nombre no sale aquí: `personas` no pasa por donde se tapa el contacto (hz:e255fb63:D1).
    const legibles = fichas.filter(c => ![c.firstName, c.lastName, nombreDelCliente(c)].some(n => n && esContacto(n)))
    nombres.push(...legibles.map(c => [c.id, nombreDelCliente(c)] as [string, string]))
  }
  return Object.fromEntries(nombres.filter(([, nombre]) => nombre))
}
