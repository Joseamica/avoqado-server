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

/** El error, su respuesta, o la línea donde winston ya copió sus campos: los tres llevan `config` con sus encabezados. */
const esDeRed = (o: Objeto): boolean => esObjeto(o.config) && esObjeto(o.config.headers)

function contieneErrorDeRed(v: unknown, vistos = new Set<unknown>()): boolean {
  if (!esObjeto(v) || vistos.has(v)) return false
  vistos.add(v)
  return esDeRed(v) || Object.keys(v).some(k => contieneErrorDeRed(v[k], vistos))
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
  if (!Array.isArray(data) && !(esObjeto(data) && [Object.prototype, null].includes(Object.getPrototypeOf(data)))) return undefined
  const texto = JSON.stringify(data)
  return texto.length <= TOPE_DE_LA_RESPUESTA ? data : texto.slice(0, TOPE_DE_LA_RESPUESTA)
}

const deUnError = (v: Objeto): Objeto => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : {})

function sinPeticion(v: unknown, arriba: unknown[] = []): unknown {
  if (!esObjeto(v) || !contieneErrorDeRed(v)) return v
  if (arriba.includes(v)) return '[Circular]'
  const camino = [...arriba, v]
  if (Array.isArray(v)) return v.map(x => sinPeticion(x, camino))

  const { config, request, response, headers, data, ...resto } = { ...deUnError(v), ...v } as Objeto
  const deRed = esDeRed(v)
  // Un objeto cualquiera que sólo CONTIENE el error conserva todos sus campos, también si se llaman así.
  const campos: Objeto = deRed ? resto : { ...deUnError(v), ...v }
  const limpio: Objeto = Object.fromEntries(Object.keys(campos).map(k => [k, sinPeticion(campos[k], camino)]))
  if (!deRed) return limpio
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
    if (!contieneErrorDeRed(linea) && !contieneErrorDeRed(splat)) return info
    const simbolos = Object.fromEntries(Object.getOwnPropertySymbols(linea).map(s => [s, linea[s]]))
    return {
      ...(sinPeticion(linea) as Objeto),
      ...simbolos,
      [SPLAT]: datosSinPeticion(splat, linea.message),
    } as unknown as Logform.TransformableInfo
  } catch {
    // Un dato que truena al leerse no tumba el registro ni se escribe sin revisar: queda la línea con sus textos y números.
    const simples = Reflect.ownKeys(linea).filter(k => k !== SPLAT && !esObjeto(Object.getOwnPropertyDescriptor(linea, k)?.value))
    return Object.fromEntries(simples.map(k => [k, linea[k]])) as unknown as Logform.TransformableInfo
  }
})
