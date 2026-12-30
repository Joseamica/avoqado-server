import winston from 'winston'

/**
 * hz:aadb4841:D3 — El registro guardaba completos el teléfono y el correo de cada mensaje, y con eso se sabía quién tiene tarjeta de regalo.
 * Va al FINAL de cada salida de `config/logger.ts` y trabaja sobre el texto ya armado: así no importa si el contacto venía en el mensaje,
 * en un campo o dentro de un error, y el objeto de quien llama no se toca.
 *
 * 🔴 Se tapa TODO lo que tiene forma de teléfono mexicano (10 dígitos, juntos o en grupos), también en un motivo o una nota; no hay que
 * acordarse línea por línea. Se queda lo que trae etiqueta de serie, folio, referencia o id (`ETIQUETA`): con eso se investiga un cobro.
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
  /((?:tel[eé]fono|\btel\b|\bcel\b|\bwa\b|celular|whatsapp|phone|mobile|msisdn|wa_id|recipient_id)\w{0,12}[\\"']{0,3}\s{0,2}[:=.-]?\s{0,2}[\\"'(]{0,3}\s{0,3})((?:00)?\d(?:[\s().-]{0,2}\d){9,13})(?!\d)/gi

// 10 dígitos, separados como sea: no se enumeran formas (Codex r4 B1). `\n` escapado antes cuenta como espacio.
const S = String.raw`[ \u00a0().‐-―-]{0,3}`
const NO_ES_TELEFONO = [
  String.raw`20\d\d-\d\d-\d\d|\d\d-\d\d-20\d\d`, // fecha
  String.raw`\d{1,3}(?:\.\d{1,3}){3}(?![.\d])`, // IP
  String.raw`\d+\.\d+(?!${S}\d)`, // decimal
  String.raw`\d+\.\d\d[ -]{1,3}\d+\.\d\d(?!\d)`, // importes
].join('|')
const SUELTO = new RegExp(
  String.raw`(?:(?<![\p{L}\p{N}_]|\d\.|[A-Z\d_]-|avqd-|[\da-f]{4}-)|(?<=\\[nrt]))(?!${NO_ES_TELEFONO})` +
    String.raw`(?:(?:00)?52${S}(?:1${S})?|04[45]${S}|01${S})?\(?[2-9]\d(?:${S}\d){8}(?![\p{L}\p{N}_]|-[\da-f]{4}|[.:]\d)`,
  'gu',
)

/** La palabra que va pegada al número (`terminalSerial: `, `serial number: `) y dice que sirve para investigar un cobro. */
const ETIQUETA =
  /^(?:id|ids|serial|serie|sn|folio|referenc(?:e|es|ia|ias)|rrn|auth\w*|autorizaci[oó]n|orders?|orden|pedido|operation|operaci[oó]n|transaction|terminals?|sku|gtin|upc|barcode)$/
const CONECTOR = /^(?:number|n[uú]mero|num|no|code|c[oó]digo)$/

function esDeInvestigar(antes: string): boolean {
  const palabras = (/([\p{L}\p{N}_ ]+)[^\p{L}\p{N}]{0,6}$/u.exec(antes)?.[1] ?? '')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[ _]+/)
    .filter(Boolean)
  const ultima = palabras.pop() ?? ''
  return ETIQUETA.test(CONECTOR.test(ultima) ? (palabras.pop() ?? '') : ultima)
}

function sueltoTapado(numero: string, ...resto: unknown[]): string {
  const [donde, linea] = resto.slice(-2) as [number, string]
  const antes = linea.slice(Math.max(0, donde - 40), donde)
  if (esDeInvestigar(antes)) return numero
  if (/^\d+$/.test(numero) && /[:,[]$/.test(antes) && /^[,\]}]/.test(linea.slice(donde + numero.length, donde + numero.length + 1))) {
    // Número de JSON (`"bytes":2147483648,`): se queda. Si pudiera ser texto (`tels:55…,`), sale 0: la línea sigue siendo JSON.
    return /(?<!\\)":(?:\[[\d.,-]*)?$/.test(linea.slice(Math.max(0, donde - 200), donde)) ? numero : '0'
  }
  return telefonoTapado(numero)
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
    .replace(/\d(?:[^\p{L}\p{N}]*\d){6,}/gu, t => telefonoTapado(t))
}

const LINEA = Symbol.for('message')

export const sinContactos = winston.format(info => {
  const linea = info[LINEA]
  if (typeof linea === 'string') info[LINEA] = taparContactos(linea)
  return info
})
