import { Prisma } from '@prisma/client'
import { ConflictError, ServiceUnavailableError } from '../../errors/AppError'
import { PresupuestoDeEspera, tomarCandado } from '../../utils/esperaDeCandados'

type ShiftLifecycleLockClient = Pick<Prisma.TransactionClient, '$queryRaw'>

/**
 * Autoridad DB compartida del lifecycle OPEN/CLOSING de un venue.
 *
 * Se toma dentro de una transacción corta y luego se relee Shift. PostgreSQL lo libera al
 * commit/rollback, incluso si el proceso muere. Los writers de cobro conservan su lock de fila OPEN
 * y nunca intentan adquirir éste, por lo que no existe el ciclo fila → advisory.
 *
 * Orden D10 (IVA por producto, plan 6b): en las transacciones del POS externo (`posSyncShift.service.ts`)
 * la guardia `exigirIvaApagadoTx` —admisión `iva-emision:<org>` → Organización `FOR SHARE`— va ANTES
 * que este candado; nadie toma la admisión o la organización después de él.
 */
export async function lockShiftLifecycleForVenue(tx: ShiftLifecycleLockClient, venueId: string): Promise<void> {
  const key = `avoqado:shift-lifecycle:v1:${venueId}`
  // `pg_advisory_xact_lock` devuelve `void`, y Prisma NO sabe deserializar una columna `void` por
  // `$queryRaw` («Failed to deserialize column of type 'void'»): sin el cast, TODA apertura de caja o
  // de turno respondía 500 en un Postgres real (cazado por /full-testing el 5-sep-2026; las pruebas
  // unitarias mockean `$queryRaw`). El cast a texto no cambia el candado — se toma igual y se
  // suelta al cerrar la transacción — sólo le da a Prisma una columna que sí sabe leer. Prueba:
  // tests/integration/shared/shiftLifecycleLock.integration.test.ts (dos sesiones reales).
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`)
}

/** D1 v9.2 (r2 #7): lo más que un cobro, una devolución o un retiro esperan a que la caja se desocupe. Menor que la transacción más corta
 * que lo toma (`/fast` y TPV, 10 s), así la espera nunca llega a su P2028. */
export const TOPE_CANDADO_DE_LA_CAJA_MS = 5_000
const CAJA_OCUPADA = 'CAJA_OCUPADA'

/**
 * Un solo escritor por caja (D1 v9.2): quien MUEVE efectivo toma el MISMO candado que la apertura, el relevo y los cierres, como primera
 * sentencia de su transacción raíz (antes sólo van la llave propia de la operación, `primer-sobre` y la admisión del IVA), y escribe su
 * movimiento dentro de esa transacción. Así un cierre nunca cuenta a medias un cobro que entra en el mismo instante.
 *
 * Con tope de espera: si la caja sigue ocupada (un cierre lento), 503 `CAJA_OCUPADA`, que las apps tratan como transitorio y repiten con
 * su llave (ANDROID lo encola). Nunca 409: ANDROID lo pinta como rechazo. El tope se restaura después de tomarlo (`tomarCandado`).
 */
export async function tomarLaCajaParaMoverEfectivo(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  try {
    await tomarCandado(tx, () => lockShiftLifecycleForVenue(tx, venueId), {
      presupuesto: new PresupuestoDeEspera(TOPE_CANDADO_DE_LA_CAJA_MS),
      codigo: CAJA_OCUPADA,
    })
  } catch (e) {
    if (e instanceof ConflictError && e.code === CAJA_OCUPADA)
      throw new ServiceUnavailableError('La caja se está cerrando en este momento. Intenta de nuevo en unos segundos.', CAJA_OCUPADA)
    throw e
  }
}
