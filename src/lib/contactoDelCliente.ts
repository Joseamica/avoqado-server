/**
 * «Ver teléfono y correo del cliente» (hz:e255fb63:D1; founder, 29-dic: «Cómo square»). Diseño: `docs/audit/2026-12-29-contacto-del-cliente/`
 * del workspace.
 *
 * Quien no tiene la casilla encuentra y liga al cliente, y ve su nombre, pero no su contacto. Se tapa en UN solo lugar, a la salida
 * (`ocultarContacto.middleware.ts`), por la forma de la respuesta: el código que manda un recibo o busca por teléfono necesita el dato
 * de verdad en la misma petición, así que no se tapa al leer de la base.
 *
 * 🔴 El dato oculto viaja como `null`, nunca como «•••• 4321» dentro de `phone`: las pantallas que editan al cliente la guardarían.
 * Que sí hay uno lo dice `contactoOculto`, al lado.
 */
export const PERMISO_VER_CONTACTO = 'customers:view-contact'

/**
 * Etapa A: apagado. Todos siguen viendo todo hasta que el panel, la caja y la terminal sepan qué hacer con un contacto oculto (etapa C).
 * Fuera de producción se prende con `CONTACTO_SE_PUEDE_OCULTAR=1`, para probar esas apps.
 */
export const contactoSePuedeOcultar = (): boolean => process.env.NODE_ENV !== 'production' && process.env.CONTACTO_SE_PUEDE_OCULTAR === '1'

export const NOMBRE_DE_QUIEN_NO_TIENE = 'Cliente'

export interface ContactoOculto {
  telefono: boolean
  correo: boolean
}

/** Debajo de estas llaves hay un cliente (o una lista de ellos). */
const LLAVES_CON_CLIENTE = new Set([
  'customer',
  'customers',
  'attributedCustomer',
  'referredByCustomer',
  'referredCustomers',
  'referredCustomer',
  'referrerCustomer',
  'primaryCustomer',
  'topSpenders',
])
/** Envolturas de una respuesta: si la raíz es un cliente, lo que hay dentro también. */
const ENVOLTURAS = new Set(['data', 'items', 'rows', 'results'])
/** Contacto de un cliente escrito suelto en otra cosa: la venta, el recibo, la liga, la reseña, el presupuesto. */
const SUELTAS: Record<string, keyof ContactoOculto> = {
  customerPhone: 'telefono',
  customerEmail: 'correo',
  recipientPhone: 'telefono',
  recipientEmail: 'correo',
  payerEmail: 'correo',
  verifiedPhone: 'telefono',
}
const DEL_CLIENTE: Record<string, keyof ContactoOculto> = { phone: 'telefono', email: 'correo' }
const NOMBRES_DEL_CLIENTE = new Set(['firstName', 'lastName', 'name', 'fullName', 'displayName'])
/** Más hondo que cualquier respuesta nuestra; corta un objeto que se apunte a sí mismo. */
const HONDO = 40

/** ¿El texto ENTERO es un teléfono o un correo? Hay ventas guardadas con el teléfono como nombre del cliente. */
export const esContacto = (texto: string): boolean =>
  /^\s*[^\s@]+@[^\s@]+\.[^\s@]+\s*$/.test(texto) || (/^[\d\s+().-]+$/.test(texto) && texto.replace(/\D/g, '').length >= 10)

const esObjeto = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null // Decimal y Date se quedan como están
}

/** Un correo o algo con al menos 7 dígitos, dentro de un texto. */
const CONTACTO_ADENTRO = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[^\s@"'<>(),;:]+|(?<![\w])[+(]?\d[\d\s().-]{5,}\d(?![\w])/g
/** Cambia cada correo o teléfono que venga dentro de un texto; una sola pasada. */
export const cambiarContactos = (texto: string, f: (contacto: string) => string): string => texto.replace(CONTACTO_ADENTRO, f)

/**
 * La bitácora de un cliente trae su contacto suelto, como `{ old, new }`, o a media frase («Teléfono: 55… → 33…», las notas de una ficha
 * que se juntó). Nadie edita la bitácora, así que ahí sí se puede tapar dentro del texto.
 */
function taparBitacora(v: unknown, bajoContacto: boolean, hondo = 0): unknown {
  if (typeof v === 'string') {
    if (bajoContacto) return v === '' ? v : null
    return cambiarContactos(v, t => (t.includes('@') || t.replace(/\D/g, '').length >= 10 ? '•••' : t))
  }
  if (hondo > HONDO || (!Array.isArray(v) && !esObjeto(v))) return v
  let copia: Record<string, unknown> | undefined
  for (const [k, x] of Object.entries(v)) {
    const tapado = taparBitacora(x, bajoContacto || k in DEL_CLIENTE, hondo + 1)
    if (tapado !== x) (copia ??= (Array.isArray(v) ? [...v] : { ...v }) as Record<string, unknown>)[k] = tapado
  }
  return copia ?? v
}

function recorrer(v: unknown, esCliente: boolean, hondo: number): unknown {
  if (hondo > HONDO) return v
  if (Array.isArray(v)) {
    let copia: unknown[] | undefined
    for (let i = 0; i < v.length; i++) {
      const x = recorrer(v[i], esCliente, hondo + 1)
      if (x !== v[i]) (copia ??= [...v])[i] = x
    }
    return copia ?? v
  }
  if (!esObjeto(v)) return v

  let copia: Record<string, unknown> | undefined
  const poner = (k: string, x: unknown) => ((copia ??= { ...v })[k] = x)
  const oculto: ContactoOculto = { telefono: false, correo: false }
  const deLaBitacoraDeUnCliente = v.entity === 'Customer'

  for (const k of Object.keys(v)) {
    const x = v[k]
    if (x === null || x === undefined) continue
    if (typeof x === 'string') {
      // Quien compró una tarjeta de regalo dejó uno u otro en el mismo campo.
      const cual =
        k === 'purchaserContact' ? (x.includes('@') ? 'correo' : 'telefono') : (SUELTAS[k] ?? (esCliente ? DEL_CLIENTE[k] : undefined))
      if (cual && x !== '') {
        poner(k, null)
        oculto[cual] = true
      } else if ((k === 'customerName' || (esCliente && NOMBRES_DEL_CLIENTE.has(k))) && esContacto(x)) {
        poner(k, NOMBRE_DE_QUIEN_NO_TIENE)
      }
      continue
    }
    if (typeof x !== 'object') continue
    const tapado =
      k === 'data' && deLaBitacoraDeUnCliente
        ? taparBitacora(x, false)
        : recorrer(x, LLAVES_CON_CLIENTE.has(k) || (esCliente && ENVOLTURAS.has(k)), hondo + 1)
    if (tapado !== x) poner(k, tapado)
  }
  if (oculto.telefono || oculto.correo) poner('contactoOculto', oculto)
  return copia ?? v
}

/**
 * La respuesta sin contacto de clientes. Si no había nada que tapar devuelve el MISMO cuerpo (así quien llama sabe que ni siquiera hace
 * falta preguntar por el permiso). `raizEsCliente`: la ruta devuelve clientes sin una llave que lo diga (`GET /customers`).
 */
export function taparContacto<T>(cuerpo: T, opciones: { raizEsCliente?: boolean } = {}): T {
  return recorrer(cuerpo, opciones.raizEsCliente === true, 0) as T
}
