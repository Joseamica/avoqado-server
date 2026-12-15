/**
 * El modo de «lotes con importe» para UNA transacción (hz:77bc0e80:D41, F1b): lo dice la BASE, no la memoria del proceso.
 *
 * Todo el que mueve lotes, los retiene o le pone costo a una salida lo llama al EMPEZAR su transacción, antes de bloquear un lote. La
 * fila se toma `FOR SHARE`: la carga del encendido la toma `FOR UPDATE`, así que espera a quien va a medias con la cuenta vieja, y
 * quien llega mientras carga la espera y lee el modo nuevo ANTES de calcular. Nadie calcula con una cuenta y escribe con la otra, y un
 * reintento vuelve a leer. Entre operaciones no se estorban. Tomar un lote ANTES de leer el modo cruzaría candados con la carga.
 *
 * Prendido no se vuelve a apagar: en cuanto este proceso lo sabe, ya no consulta la base. Apagado cuesta una lectura por llave.
 * ponytail: F2, al borrar el camino viejo, borra este archivo.
 */
import type { Prisma } from '@prisma/client'
import { fijarInterruptorDeLotes, interruptorDeLotes } from './importeDelLote'

export async function modoDeLotesEnTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<{ prendido: boolean; loadedAt: Date | null }> {
  const enMemoria = interruptorDeLotes()
  if (enMemoria.prendido) return enMemoria
  const filas = await tx.$queryRaw<Array<{ loadedAt: Date | null }>>`
    SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes' FOR SHARE`
  if (!filas[0]?.loadedAt) return enMemoria
  fijarInterruptorDeLotes(filas[0].loadedAt)
  return interruptorDeLotes()
}
