/**
 * El modo de «lotes con importe» para UNA transacción (hz:77bc0e80:D41, F1b): lo dice la BASE, no la memoria del proceso.
 *
 * Todo el que mueve lotes, los retiene o le pone costo a una salida lo llama en su transacción ANTES de calcular. La fila queda tomada
 * `FOR SHARE` hasta que confirme, y la carga del encendido no puede entrar mientras alguien la tenga (se quita y lo intenta después).
 * Quien llega mientras carga la espera un instante y lee el modo nuevo. Nadie calcula con una cuenta y escribe con la otra, y un
 * reintento vuelve a leer. Entre operaciones no se estorban.
 *
 * Prendido no se vuelve a apagar: en cuanto este proceso lo sabe, ya no consulta la base. Apagado cuesta una lectura por llave.
 * ponytail: F2, al borrar el camino viejo, borra este archivo.
 */
import type { Prisma } from '@prisma/client'
import { fijarInterruptorDeLotes, interruptorDeLotes } from './importeDelLote'

/** La carga pasó entre que se revisó lo capturado y se abrió la transacción. No se escribió nada. */
class CambioElModo extends Error {}

/**
 * `alRevisar`: el modo con el que se revisó lo capturado ANTES de abrir esta transacción (decimales, topes). Si ya es otro, la
 * revisión no sirve: lanza, y `repetirSiCambioElModo` corre la operación otra vez desde el principio.
 */
export async function modoDeLotesEnTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  alRevisar?: boolean,
): Promise<{ prendido: boolean; loadedAt: Date | null }> {
  if (!interruptorDeLotes().prendido) {
    const filas = await tx.$queryRaw<Array<{ loadedAt: Date | null }>>`
    SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes' FOR SHARE`
    if (filas[0]?.loadedAt) fijarInterruptorDeLotes(filas[0].loadedAt)
  }
  const modo = interruptorDeLotes()
  if (alRevisar !== undefined && alRevisar !== modo.prendido) throw new CambioElModo('Lotes con importe: el modo cambió a media operación')
  return modo
}

/**
 * Lo PRIMERO de una transacción SERIALIZABLE que mueve lotes y NO se repite sola: el cierre del cobro de un vale, con el dinero ya
 * registrado. Toma la tabla del interruptor antes de su primera consulta, o sea antes de su foto: si la carga va a medias la espera un
 * instante y su foto ya es de después; si llegó primero, la carga no entra hasta que confirme. Sin esto, una foto de antes de la carga
 * salía con 40001 y el vale se quedaba por conciliar, cobrado y sin poder entregarse (Codex r4 #4).
 */
export async function antesDeLaFoto(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  if (!interruptorDeLotes().prendido) await tx.$executeRaw`LOCK TABLE "ValuationSwitch" IN ROW SHARE MODE`
}

/** Para quien revisa lo capturado fuera de su transacción. Se repite a lo más UNA vez: el modo sólo cambia una vez en la vida de la base. */
export async function repetirSiCambioElModo<T>(operacion: () => Promise<T>): Promise<T> {
  try {
    return await operacion()
  } catch (error) {
    if (!(error instanceof CambioElModo)) throw error
    return operacion()
  }
}
