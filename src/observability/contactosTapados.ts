import winston from 'winston'

/**
 * hz:aadb4841:D3 — El registro guardaba completos el teléfono y el correo de cada mensaje, y con eso se sabía quién tiene tarjeta de regalo.
 * Va al FINAL de cada salida de `config/logger.ts` y trabaja sobre el texto ya armado: así no importa si el contacto venía en el mensaje,
 * en un campo o dentro de un error, y el objeto de quien llama no se toca.
 *
 * 🔴 Un número suelto NO se tapa: el folio, la serie de la terminal o la referencia del banco también miden 10 a 13 dígitos y con ellos se
 * investiga un cobro. Se tapa el que lleva «+» o su palabra al lado («phone: …», «teléfono …»); quien escriba uno sin eso usa `telefonoTapado`.
 */

/** `…65`: alcanza para reconocerlo junto con la hora y el negocio, no para saber de quién es. */
export const telefonoTapado = (telefono: string | null | undefined): string => `…${(telefono ?? '').replace(/\D/g, '').slice(-2)}`

const correoTapado = (usuario: string): string => `${usuario.slice(0, Math.min(2, usuario.length - 1))}•••`

// La mirada hacia atrás hace que cada tramo se lea una sola vez: sin ella, un texto de 100 KB sin espacios (base64) congela el servidor.
// `\\u001b` es un carácter escapado de JSON pegado al correo: se salta para no romper la línea.
const CORREO = /(?<![\p{L}\p{N}_%+.-])((?:\\u[\da-f]{4})?)([\p{L}\p{N}_%+.-]+)(?=(?:@|%40)[\p{L}\p{N}.-]{1,255}\.\p{L}{2})/giu
const CON_MAS = /(?:\+|%2B)[1-9](?:[ ().-]{0,2}\d){9,13}(?!\d)/gi
const CON_SU_PALABRA =
  /((?:tel[eé]fono|celular|whatsapp|phone|mobile|msisdn|wa_id|recipient_id)\w{0,12}[\\"']{0,3}\s{0,2}[:=]?\s{0,2})([\\"'(]{0,3})(\d(?:[ ().-]{0,2}\d){9,12})(?!\d)/gi

export function taparContactos(texto: string): string {
  return texto
    .replace(CORREO, (_t, escapado: string, usuario: string) => escapado + correoTapado(usuario))
    .replace(CON_MAS, t => telefonoTapado(t))
    .replace(CON_SU_PALABRA, (_t, palabra: string, abre: string, telefono: string) => {
      const tapado = telefonoTapado(telefono)
      // Un número sin comillas en JSON (`"phone":5512345678`) las necesita al volverse texto, o la línea deja de ser JSON.
      return palabra + abre + (!abre && /":$/.test(palabra) ? `"${tapado}"` : tapado)
    })
}

/**
 * Lo que alguien escribió en un buscador: ahí un teléfono o un correo llega suelto y a medias. Un código de barras de 12 o 13 dígitos se
 * queda, salvo que empiece como un teléfono de México (52…).
 */
export function taparBusqueda(texto: string): string {
  return texto.replace(/[^\s@]+(?=@)/g, correoTapado).replace(/(?<![\w-])\d(?:[\s().-]*\d){6,}/g, n => {
    const digitos = n.replace(/\D/g, '')
    return digitos.length < 12 || digitos.startsWith('52') ? telefonoTapado(digitos) : n
  })
}

const LINEA = Symbol.for('message')

export const sinContactos = winston.format(info => {
  const linea = info[LINEA]
  if (typeof linea === 'string') info[LINEA] = taparContactos(linea)
  return info
})
