/**
 * B4 P6: la ÚNICA frase de un cobro de su plan que no se hizo, para «Tu plan», el bot y el correo. `FALLO`: el banco rechazó su tarjeta.
 * `REVISAR`: Avoqado no lo intentó porque ya no era lo que ella autorizó; no se le echa la culpa a su tarjeta.
 *
 * Una HOJA, sin importar nada: la usa el texto del bot, que no puede llegar a la base (`supportDataCapabilitiesNoDb`), ni por
 * `obligacionPublica.ts`.
 */
export type CobroSinHacer = 'FALLO' | 'REVISAR'

/** Las dos fechas, ya escritas por quien la llama: el día del cobro y hasta cuándo puede pagarlo. Sin punto final. */
export const fraseDelCobroSinHacer = (estado: CobroSinHacer, el: string, hasta: string): string =>
  estado === 'FALLO'
    ? `No pudimos cobrar tu tarjeta el ${el}. Tienes hasta el ${hasta}`
    : `No se hizo el cobro de tu plan del ${el}. Tienes hasta el ${hasta} para pagarlo`
