import { loVistoCambio } from '@/services/shared/loVistoCambio'
import { operationHash } from '@/utils/operationHash'

/** Lo que lanza un ensayo al terminar: con eso su transacción se deshace. */
class Ensayo<T> extends Error {
  constructor(readonly va: T) {
    super('Ensayo terminado')
  }
}

/** Lo que una operación llama dentro de su transacción, ya con todo escrito, con lo que hizo. Si lanza, no se guarda nada. */
export type Revisar<T> = (hizo: T) => void

/**
 * hz:39ee10e9:D9 · Corre la operación DE VERDAD y la deshace al final: lo que se le enseña a la persona sale del mismo código que va a guardar.
 * Lo que la operación rechace, se rechaza igual. `null`: terminó sin escribir nada, porque ya estaba hecha.
 */
export async function ensayar<T>(correr: (terminar: (va: T) => never) => Promise<unknown>): Promise<T | null> {
  try {
    await correr(va => {
      throw new Ensayo(va)
    })
  } catch (error) {
    if (error instanceof Ensayo) return error.va as T
    throw error
  }
  return null
}

/** Para guardar: se detiene si ya no va a hacer lo que se enseñó. `exacto` escoge qué de lo que hizo es lo autorizado. */
export const soloSiEs =
  <T>(visto: unknown, exacto: (hizo: T) => unknown): Revisar<T> =>
  hizo => {
    if (operationHash(exacto(hizo)) !== operationHash(visto)) throw loVistoCambio()
  }
