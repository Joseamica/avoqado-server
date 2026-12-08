import { Prisma } from '@prisma/client'
import { PresupuestoDeEspera, esEsperaVencida } from '../../utils/esperaDeCandados'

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

/** D1 v9.3: lo más que un movimiento de efectivo espera a que la caja se desocupe (menos, si a su transacción le queda menos). */
export const TOPE_CANDADO_DE_LA_CAJA_MS = 5_000

/**
 * Un solo escritor por caja (D1 v9.3): quien MUEVE efectivo toma el MISMO candado que la apertura, el relevo y los cierres, como primera
 * sentencia de su transacción raíz (antes sólo van el candado del intento o de referencia de la TPV, la llave del «Cambio» y
 * `primer-sobre`), y escribe su movimiento dentro de esa transacción. Así un cierre nunca cuenta a medias un cobro que entra en el mismo
 * instante.
 *
 * 🔴 Nunca tumba un cobro (Codex v9-plan r3 #3, #4, #5): se intenta dentro de un SAVEPOINT con espera acotada (lo menor entre 5 s y lo que
 * le queda al `presupuesto` de la transacción, que quien llama crea al abrirla). Si no se obtiene, regresa al savepoint (eso deshace
 * también el `SET LOCAL`) y devuelve `false`: quien llama sigue como hoy, sin escribir el movimiento dentro, y lo escribe el camino de
 * después del commit (y el conciliador). Con `true`, el tope previo ya quedó restaurado.
 */
export async function tomarLaCajaParaMoverEfectivo(
  tx: Prisma.TransactionClient,
  venueId: string,
  o: { presupuesto?: PresupuestoDeEspera } = {},
): Promise<boolean> {
  const presupuesto = o.presupuesto ?? new PresupuestoDeEspera(TOPE_CANDADO_DE_LA_CAJA_MS)
  const espera = Math.min(TOPE_CANDADO_DE_LA_CAJA_MS, presupuesto.restanteMs())
  if (espera < 1) return false
  await tx.$executeRaw`SAVEPOINT caja_un_escritor`
  const [{ previo }] = await tx.$queryRaw<Array<{ previo: string }>>`SELECT current_setting('lock_timeout') AS previo`
  await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${espera}ms'`)
  const t0 = Date.now()
  try {
    await lockShiftLifecycleForVenue(tx, venueId)
  } catch (e) {
    presupuesto.descontar(Date.now() - t0)
    if (!esEsperaVencida(e)) throw e
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT caja_un_escritor`
    return false
  }
  presupuesto.descontar(Date.now() - t0)
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${previo}, true)`
  await tx.$executeRaw`RELEASE SAVEPOINT caja_un_escritor`
  return true
}
