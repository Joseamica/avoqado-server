import type { TxConReintento } from '@/utils/serializableRetry'
import { phoneLast10 } from '@/utils/phone'

/**
 * hz:c222f6db:D1 · Dar de alta a una persona y buscarla por teléfono van juntas: lo toman el alta normal y la importación ANTES de buscar, así dos altas
 * del mismo número a la vez, aunque esté escrito distinto, dejan una sola ficha (el único de la base compara el texto tal cual).
 * Se usa en READ COMMITTED: en SERIALIZABLE la búsqueda leería una foto anterior al candado.
 */
export async function candadoDelTelefono(tx: TxConReintento, venueId: string, telefono: string): Promise<void> {
  const llave = `alta-por-telefono:${venueId}:${phoneLast10(telefono) ?? telefono}`
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llave}, 0))::text`
}
