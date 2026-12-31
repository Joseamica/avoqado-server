/**
 * Turns a concrete request URL into a stable entry-point label.
 *
 * Two reasons this matters, and neither is cosmetic:
 *
 * 1. GROUPING. `/api/v1/orders/cmr123` and `/api/v1/orders/cmr456` are the same endpoint.
 *    Left raw, every order id becomes its own entry point and nothing groups — you can
 *    never ask "how often does this endpoint fail".
 * 2. PRIVACY. Query strings carry emails, RFCs and tokens. They must never reach a log
 *    field, let alone a third-party console.
 */

/** A cuid: 'c' followed by 24 base-36 chars. Prisma's `@default(cuid())` across this schema. */
const CUID = /^c[a-z0-9]{20,30}$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC_ID = /^\d+$/

const looksLikeId = (segment: string): boolean => CUID.test(segment) || UUID.test(segment) || NUMERIC_ID.test(segment)

/**
 * 🔴 Rutas cuyo SEGMENTO es un secreto (no un id): el proveedor no firma y la URL misma autentica. Cada entrada es el
 * prefijo de segmentos (`*` = cualquiera) y el segmento que le sigue es el secreto. Hoy:
 * `/webhooks/aggregators/:provider/:token/:kind` (conector de pases: 32 bytes base64url por conexión) y
 * `/venues/:slug/ordering/orders/:trackingToken[/cancel]` (pedidos en línea: el token lee y cancela ESE pedido) y
 * `/public/gift-cards/:pageToken` (página del regalo, 1b S6: el token enseña el código y cobra con el saldo) y
 * `/public/work-orders/:workOrderToken[/approve]` (encargos: la llave de la liga lee la cotización y la aprueba) y
 * `/venues/:slug/ordering/salida/:codigo` (shake al salir, hz:a5bfc2b4:D1: el código de la reserva; sin taparlo, una etiqueta por reserva).
 */
const SECRET_SEGMENT_AFTER: ReadonlyArray<ReadonlyArray<string>> = [
  ['webhooks', 'aggregators', '*'],
  ['venues', '*', 'ordering', 'orders'],
  ['venues', '*', 'ordering', 'salida'],
  ['public', 'gift-cards'],
  ['public', 'work-orders'],
]

/**
 * Reemplaza por `placeholder` cada segmento-secreto de una RUTA (sin query string). Sin distinguir mayúsculas: Express tampoco.
 * 🔴 Se busca dos veces: con los segmentos tal cual (un vacío cuenta: `aggregators//<token>` ya se tapaba así) y saltando los
 * vacíos, porque el montaje de Express se come la barra de más y SÍ sirve `/public//gift-cards/<token>` (1b S6 m1). No se
 * colapsan las barras: la ruta sale igual y sólo cambia el secreto (una ruta sin secreto no cambia de forma).
 */
export function redactPathSecrets(path: string, placeholder: string): string {
  const segments = path.split('/')
  const todos = segments.map((_, i) => i)
  const sinVacios = todos.filter(i => segments[i] !== '')
  for (const vista of [todos, sinVacios]) {
    for (const prefix of SECRET_SEGMENT_AFTER) {
      for (let k = 0; k + prefix.length < vista.length; k++) {
        const matches = prefix.every((p, j) => p === '*' || segments[vista[k + j]].toLowerCase() === p)
        const secreto = vista[k + prefix.length]
        if (matches && segments[secreto] !== '') segments[secreto] = placeholder
      }
    }
  }
  return segments.join('/')
}

/**
 * `POST /api/v1/orders/cmr123?expand=items` becomes `POST /api/v1/orders/:id`.
 *
 * Deliberately conservative: only segments that are unmistakably identifiers are replaced.
 * A slug like `mindform-hidrogeno` stays, because a venue slug is a small, stable set and
 * seeing it in the entry point is useful, not noisy.
 */
export function normalizeEntrypoint(method: string, url: string): string {
  const path = redactPathSecrets(url.split('?')[0], ':token')

  const normalized = path
    .split('/')
    .map(segment => (segment !== ':token' && looksLikeId(segment) ? ':id' : segment))
    .join('/')

  return `${method.toUpperCase()} ${normalized}`
}
