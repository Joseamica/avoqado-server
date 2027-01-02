import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'
import { CASOS_POR_CORRIDA, type CandidatoDelVigilante } from '@/services/moneyCases/casosDelVigilante'
import prisma from '@/utils/prismaClient'

/**
 * Los casos de dinero que el vigilante abriría en esas sucursales. Es la consulta de producción sin su tope por corrida: lee toda la base, y lo que
 * dejan otras suites (más de mil) no dejaría salir lo de aquí.
 */
export async function delVigilante(...venueIds: string[]): Promise<CandidatoDelVigilante[]> {
  const { casos } = buildWatchdogSql()
  const tope = new RegExp(`LIMIT ${CASOS_POR_CORRIDA}\\s*$`)
  if (!tope.test(casos)) throw new Error('La consulta del vigilante ya no termina en su tope: revisa esta ayuda.')
  return prisma.$queryRawUnsafe(`SELECT * FROM (${casos.replace(tope, '')}) c WHERE c.venue_id = ANY($1)`, venueIds)
}
