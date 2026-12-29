/**
 * Los descuentos que la caja pone sola, firmados (hz:3d4be3d8:D3). Bajan con el catálogo (`GET /mobile/venues/:venueId/products`) para que la
 * caja los tenga también sin internet, y los lee cualquiera que pueda vender: no pide `discounts:read`.
 */
import { firmarReglaDeCaja } from '../../security'
import prisma from '../../utils/prismaClient'
import { reglasDeCaja, type ReglaConAlcance } from '../shared/reglasDeCaja'

export type AutomaticoDeLaCaja = ReglaConAlcance & { firma: string }

/**
 * Los vencidos no viajan; los que empiezan después sí, porque la caja puede seguir sin red para entonces. Si la lectura falla, LANZA: con una
 * lista vacía la caja borraría las reglas que ya tiene.
 */
export async function automaticosDeLaCaja(venueId: string, emitidaEn: Date): Promise<AutomaticoDeLaCaja[]> {
  // `firmarReglaDeCaja` firma sólo los campos de la regla: el alcance y la prioridad van aparte, sin firmar.
  return (await reglasDeCaja(prisma, venueId, emitidaEn)).map(regla => ({ ...regla, firma: firmarReglaDeCaja(venueId, regla, emitidaEn) }))
}
