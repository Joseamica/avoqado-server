import winston from 'winston'

/**
 * hz:aadb4841:D3 — El registro guardaba completos el teléfono y el correo de cada mensaje, y con eso se sabía quién tiene tarjeta de regalo.
 * Va al FINAL de cada salida de `config/logger.ts` y trabaja sobre el texto ya armado: así no importa si el contacto venía en el mensaje,
 * en un campo o dentro de un error, y el objeto de quien llama no se toca.
 *
 * 🔴 Se tapa TODO lo que tiene forma de teléfono mexicano (10 dígitos, juntos o en grupos), también en un motivo o una nota; no hay que
 * acordarse línea por línea. Se queda lo que trae etiqueta de serie, folio, referencia o id (`DE_INVESTIGAR`): con eso se investiga un cobro.
 * Medido el 30-dic en 617,808 líneas: los únicos números sueltos con esa forma eran 12 `terminalId`.
 */

/** `…65`: alcanza para reconocerlo junto con la hora y el negocio, no para saber de quién es. */
export const telefonoTapado = (telefono: string | null | undefined): string =>
  `…${String(telefono ?? '')
    .replace(/\D/g, '')
    .slice(-2)}`

const correoTapado = (usuario: string): string => `${usuario.slice(0, Math.min(2, usuario.length - 1))}•••`

// Cada tramo se consume una sola vez, sea correo o no: un texto de 100 KB sin espacios (base64) no congela el servidor. Lo escapado de
// JSON (`\n`, `\u001b`) se salta entero para no partirlo.
const USUARIO = String.raw`[\p{L}\p{N}_%+.!#$&*^~-]+`
const CORREO = new RegExp(String.raw`\\u[\da-f]{4}|\\.|(${USUARIO})(?=(?:@|%40)[\p{L}\p{N}.-]{1,255}\.\p{L}{2})|${USUARIO}`, 'giu')
const CON_MAS = /(?:\+|%2B)[1-9](?:[\s().-]{0,2}\d){7,14}(?!\d)/gi
const CON_SU_PALABRA =
  /((?:tel[eé]fono|\btel\b|\bcel\b|celular|whatsapp|phone|mobile|msisdn|wa_id|recipient_id)\w{0,12}[\\"']{0,3}\s{0,2}[:=.-]?\s{0,2}[\\"'(]{0,3}\s{0,3})((?:00)?\d(?:[\s().-]{0,2}\d){9,13})(?!\d)/gi
const S = String.raw`[ \u00a0.)‐-―-]{1,2}`
const SUELTO = new RegExp(
  String.raw`(?<![\w./-])(?:(?:00)?52 ?1? ?|04[45] ?|01 ?)?\(?(?:[2-9]\d{9}|[2-9]\d${S}\d{4}${S}?\d{4}|[2-9]\d\d${S}\d{3}${S}?\d{4}|[2-9]\d(?:[ .-]\d\d){4})(?![\w-]|\.\d)`,
  'g',
)
const DE_INVESTIGAR =
  /(?:id|serial\w{0,8}|serie|sn|folio|referenc\w{0,12}|rrn|auth\w{0,12}|autorizaci[oó]n|order\w{0,8}|orden|sku|gtin|upc|barcode)[^\p{L}\p{N}]{0,6}$/iu

function sueltoTapado(numero: string, donde: number, linea: string): string {
  const antes = linea.slice(Math.max(0, donde - 40), donde)
  // Sin comillas dentro de JSON (`"bytes":2147483648,`) es un número de verdad: con texto, la línea dejaría de ser JSON.
  const numeroDeJson = /[:,[]$/.test(antes) && /^[,\]}]/.test(linea.slice(donde + numero.length, donde + numero.length + 1))
  return numeroDeJson || DE_INVESTIGAR.test(antes) ? numero : telefonoTapado(numero)
}

export function taparContactos(texto: string): string {
  const sinCorreos = /@|%40/.test(texto)
    ? texto.replace(CORREO, (tramo, usuario?: string) => (usuario ? correoTapado(usuario) : tramo))
    : texto
  return sinCorreos
    .replace(CON_MAS, t => telefonoTapado(t))
    .replace(CON_SU_PALABRA, (_t, palabra: string, telefono: string) =>
      // Un número sin comillas en JSON (`"phone":5512345678`) se cambia por otro número: con texto, la línea dejaría de ser JSON.
      /":$/.test(palabra) ? `${palabra}0` : palabra + telefonoTapado(telefono),
    )
    .replace(SUELTO, sueltoTapado)
}

/**
 * Lo que una persona escribió en un buscador: ahí un teléfono o un correo llega suelto, a medias o con otra clave de país. Todo número de 7
 * dígitos o más se tapa, aunque a veces sea un código de barras o una serie: no hay cómo distinguirlos, y la venta, el cobro o la terminal
 * que se encontró ya traen los suyos en sus propias líneas.
 */
export function taparLoEscrito(texto: unknown): string {
  // `String`: `?q=a&q=b` llega como lista, y el registro nunca debe tumbar la operación.
  return String(texto ?? '')
    .replace(/[^\s@]+@?/g, t => (t.endsWith('@') ? `${correoTapado(t.slice(0, -1))}@` : t))
    .replace(/(?<!\w|\w-)\d(?:[^\p{L}\p{N}]{0,12}\d){6,}/gu, t => telefonoTapado(t))
}

const LINEA = Symbol.for('message')

export const sinContactos = winston.format(info => {
  const linea = info[LINEA]
  if (typeof linea === 'string') info[LINEA] = taparContactos(linea)
  return info
})
