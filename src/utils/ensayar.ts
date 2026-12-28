/** Lo que lanza un ensayo al terminar: con eso su transacción se deshace. */
class Ensayo<T> extends Error {
  constructor(readonly va: T) {
    super('Ensayo terminado')
  }
}

/**
 * hz:39ee10e9:D9 · Corre la operación DE VERDAD y la deshace al final: lo que se le enseña a la persona sale del mismo código que va a guardar.
 * `terminar` se llama dentro de la transacción, cuando ya está todo escrito, con lo que haría. Lo que la operación rechace, se rechaza igual.
 */
export async function ensayar<T>(correr: (terminar: (va: T) => never) => Promise<unknown>): Promise<T> {
  try {
    await correr(va => {
      throw new Ensayo(va)
    })
  } catch (error) {
    if (error instanceof Ensayo) return error.va as T
    throw error
  }
  throw new Error('El ensayo terminó sin decir qué haría')
}
