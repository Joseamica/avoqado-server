import { ConflictError } from '@/errors/AppError'

export const LO_VISTO_CAMBIO = 'LO_VISTO_CAMBIO'

/**
 * hz:39ee10e9:D9 · Quien confirma ya vio qué iba a pasar. El servicio vuelve a leer con el candado puesto y, si ya no es lo mismo, no guarda
 * nada: comprobarlo sólo antes de entrar dejaba pasar lo que cambia en ese instante.
 */
export const loVistoCambio = () =>
  new ConflictError('Esto cambió mientras lo confirmabas. No se guardó nada: vuelve a pedirlo.', LO_VISTO_CAMBIO)
