import winston, { type Logform } from 'winston'

/**
 * hz:3e3883b6:D3 — Un error de axios (o de gaxios, el de Google) trae la petición completa: la llave del negocio en `Authorization` y lo
 * que se mandó (correo, token de la tarjeta). Registrado entero, la llave quedaba en la bitácora hasta seis veces por línea.
 *
 * Este formato va antes de `splat()` en `config/logger.ts`, porque `splat()` mezcla el error en la línea y en el texto. Quita la petición por
 * donde venga y deja lo que sirve para investigar: mensaje, código, estado, a dónde iba (sin parámetros) y qué contestó.
 * Una línea sin un error de red pasa intacta: es el mismo objeto.
 */
const SPLAT = Symbol.for('splat')
const CON_VALORES = /%[scdjifoO%]/ // la misma regla con la que winston decide si copia el dato a la línea o lo mezcla en el texto
const TOPE_DE_LA_RESPUESTA = 2000

type Objeto = Record<PropertyKey, unknown>
const esObjeto = (v: unknown): v is Objeto => typeof v === 'object' && v !== null && !ArrayBuffer.isView(v)

const METODO_HTTP = /^(get|post|put|patch|delete|head|options)$/i

/**
 * El error, su respuesta, o la línea donde winston ya copió sus campos: los tres llevan `config` con sus encabezados. axios siempre pone el
 * método y gaxios la dirección completa; sin eso, es una tabla o un ajuste que se llama igual y se queda como está.
 */
const esDeRed = ({ config }: Objeto): boolean =>
  esObjeto(config) &&
  esObjeto(config.headers) &&
  !Array.isArray(config.headers) &&
  (METODO_HTTP.test(String(config.method)) || /^https?:/i.test(String(config.url)))

/** De un Error también cuentan los campos que JSON no ve (`message`, `stack`, `cause`): `%o` y la consola sí los escriben. */
const claves = (o: Objeto): string[] => (o instanceof Error ? Object.getOwnPropertyNames(o) : Object.keys(o))

function contieneErrorDeRed(v: unknown, vistos = new Set<unknown>()): boolean {
  if (!esObjeto(v) || vistos.has(v)) return false
  vistos.add(v)
  return esDeRed(v) || claves(v).some(k => contieneErrorDeRed(v[k], vistos))
}

/** Sin parámetros ni usuario: ahí también viajan llaves (`?key=`). */
function destino({ method, baseURL, url }: Objeto): string {
  const ruta = String(url ?? '')
  const completa =
    !baseURL || /^[a-z][a-z\d+.-]*:/i.test(ruta) ? ruta : `${String(baseURL).replace(/\/+$/, '')}/${ruta.replace(/^\/+/, '')}`
  const verbo = String(method ?? 'get').toUpperCase()
  try {
    const { origin, pathname } = new URL(completa)
    return `${verbo} ${origin}${pathname}`
  } catch {
    return `${verbo} ${completa.split(/[?#]/)[0]}`
  }
}

/** Lo que contestó, con tope. Un archivo o un stream no se escriben. */
function recortar(data: unknown): unknown {
  if (typeof data === 'string') return data.slice(0, TOPE_DE_LA_RESPUESTA)
  if (typeof data !== 'object' || data === null) return data
  if (!Array.isArray(data) && !(esObjeto(data) && [Object.prototype, null].includes(Object.getPrototypeOf(data)))) return undefined
  const texto = JSON.stringify(data)
  return texto.length <= TOPE_DE_LA_RESPUESTA ? data : texto.slice(0, TOPE_DE_LA_RESPUESTA)
}

/** gaxios escribe la dirección completa en el mensaje del error, y ahí también viajan llaves. */
const sinParametros = (texto: unknown): unknown =>
  typeof texto === 'string' ? texto.replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, '$1') : texto

function sinPeticion(v: unknown, arriba: unknown[] = []): unknown {
  if (!esObjeto(v) || !contieneErrorDeRed(v)) return v
  if (arriba.includes(v)) return '[Circular]'
  const camino = [...arriba, v]
  if (Array.isArray(v)) return v.map(x => sinPeticion(x, camino))
  const limpiar = (o: Objeto): Objeto => Object.fromEntries(Object.keys(o).map(k => [k, sinPeticion(o[k], camino)]))

  const campos: Objeto = Object.fromEntries(claves(v).map(k => [k, v[k]]))
  if (v instanceof Error) campos.name = v.name
  if (!esDeRed(v)) return limpiar(campos)

  // `cause` y `error` son el error original: el mismo mensaje y código, otra vez con la dirección completa.
  const { config, request, response, headers, cause, error, data, ...resto } = campos
  const limpio = limpiar(resto)
  for (const k of ['message', 'stack']) if (k in limpio) limpio[k] = sinParametros(limpio[k])
  limpio.peticion = destino(config as Objeto)
  if (data !== undefined) limpio.data = recortar(data)
  if (esObjeto(response)) limpio.respuesta = { status: response.status, data: recortar(response.data) }
  return limpio
}

/**
 * Los datos sueltos (`logger.error('texto', error)`). Sin `%s`, winston ya copió el primero a la línea y `splat()` los vuelve a copiar
 * encima: el mensaje del error de axios borraba el texto de quien llamó («No se pudo cobrar»).
 */
function datosSinPeticion(datos: unknown, mensaje: unknown): unknown {
  if (!Array.isArray(datos) || CON_VALORES.test(String(mensaje))) return sinPeticion(datos)
  return datos.map((d, i) => (esObjeto(d) && esDeRed(d) ? (i === 0 ? {} : { error: sinPeticion(d) }) : sinPeticion(d)))
}

export const sinLlaves = winston.format(info => {
  const linea = info as unknown as Objeto
  try {
    const splat = linea[SPLAT]
    const vistos = new Set<unknown>() // los datos sueltos son los mismos objetos de la línea: no se recorren dos veces
    if (!contieneErrorDeRed(linea, vistos) && !contieneErrorDeRed(splat, vistos)) return info
    const simbolos = Object.fromEntries(Object.getOwnPropertySymbols(linea).map(s => [s, linea[s]]))
    return {
      ...(sinPeticion(linea) as Objeto),
      ...simbolos,
      [SPLAT]: datosSinPeticion(splat, linea.message),
    } as unknown as Logform.TransformableInfo
  } catch {
    // Un dato que truena al leerse no tumba el registro ni se escribe sin revisar: queda la línea con sus textos y números.
    const simples = Reflect.ownKeys(linea).filter(k => {
      const campo = Object.getOwnPropertyDescriptor(linea, k)
      return k !== SPLAT && campo && 'value' in campo && !esObjeto(campo.value)
    })
    return Object.fromEntries(simples.map(k => [k, linea[k]])) as unknown as Logform.TransformableInfo
  }
})
