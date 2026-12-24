import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'

/**
 * Paquete en el folio (hz:433063d4:D18): los códigos, el HTTP y el texto EXACTOS de cada rechazo del paquete. `issue` = aviso de la
 * cotización (`QuoteIssue`, con su renglón), no un error HTTP. Los textos los lee la clienta o el negocio tal cual: no se parafrasean.
 * `{folio}`, `{quién}`, `{hh:mm}` y `{n}` se llenan con `vars` (el `$` de `${n}` es el signo de pesos y se queda).
 */
const TABLA = {
  PACK_NEEDS_SESSION: [400, 'Para comprar un paquete, entra a tu cuenta.'],
  PACK_NADIE_ONLY: [400, 'Esta tienda todavía no vende paquetes.'],
  PACK_PAY_AT_COUNTER: [400, 'Este pedido trae un paquete: se paga en la caja.'],
  PACK_NOT_FOR_LATER: [400, 'Un pedido con paquete no se guarda para después: pídelo ahora y paga en la caja.'],
  PACK_UNAVAILABLE: ['issue', 'Este paquete ya no está a la venta.'],
  PACK_DUPLICATE: ['issue', 'Este paquete ya está en tu carrito.'],
  PACK_CHANGED: [409, 'El paquete de tu pedido cambió. Revísalo antes de confirmar.'],
  PACK_LINE_LOCKED: [400, 'El paquete se cobra a su precio: no lleva descuento.'],
  PACK_MONEY_RESERVED: [
    400,
    'Lo del paquete se devuelve desde el panel, con «Devolver paquete». Si ya le devolviste el dinero, regístralo ahí con «Ya se devolvió por fuera».',
  ],
  PACK_NO_EXCHANGE: [400, 'El paquete no se cambia: devuélvelo con «Devolver paquete».'],
  PACK_IN_SALE_LOCKED: [400, 'Esta venta trae un paquete: su verificación no se edita.'],
  PACK_PAYMENT_LOCKED: [400, 'Este cobro es de un folio con paquete: no se reasigna.'],
  PACK_REFUND_WITHOUT_SALE: [400, 'Este negocio vende paquetes en la tienda: las devoluciones se hacen desde su venta.'],
  PACK_PURCHASE_IN_FOLIO: [400, 'Esta compra se pagó en el folio {folio}: devuélvela con «Devolver paquete».'],
  PACK_ALREADY_REFUNDED: [409, 'Este paquete ya se devolvió.'],
  PACK_CLASSES_CHANGED: [409, 'La clienta acaba de usar el paquete: revisa el importe.'],
  PACK_RULE_BROKEN: [409, 'Ya salió dinero de este paquete: resuélvelo en el caso del folio.'],
  PACK_OTHER_PACK_SHORT: [
    409,
    'Esta devolución le quitaría su dinero a otro paquete de este folio. Ahora puedes devolver hasta ${n}; para devolver más, retira antes el otro paquete.',
  ],
  PACK_CASE_CHANGED: [409, 'El faltante cambió: revisa los números.'],
  PACK_NEW_REFUND: [409, 'Mientras capturabas se registró otra devolución: revísala.'],
  PACK_EXTERNAL_DUPLICATE: [409, 'Esta devolución ya se registró · {quién} · {hh:mm}'],
  PACK_EXTERNAL_CARD_ONLY: [400, '«Ya se devolvió por fuera» es para cobros con tarjeta.'],
  PACK_CASE_IN_FOLIO: [409, 'Este caso se resuelve en el folio del negocio.'],
  PACK_NOT_PAID: [400, 'Este paquete todavía no se paga: si ya no lo quiere, quítalo del folio antes de cobrar.'],
  PACK_NO_TITULAR: [409, 'Este paquete no tiene clienta: agrega la clienta al folio y vuelve a intentar.'],
  PACK_OVER_LINE: [400, 'A este paquete sólo le quedan ${n} por devolver.'],
} as const satisfies Record<string, readonly [400 | 409 | 'issue', string]>

export type PackErrorCode = keyof typeof TABLA

/** El texto de la tabla con sus `{variables}` llenas (una sin valor se deja como está). */
export function textoDePaquete(code: PackErrorCode, vars?: Record<string, string | number>): string {
  return TABLA[code][1].replace(/\{([^}]+)\}/g, (marca, llave: string) => String(vars?.[llave] ?? marca))
}

/**
 * El rechazo con su código y su HTTP de la tabla. Un código `issue` (aviso de la cotización) sale como 400. R15: con `vars`, también
 * van en `details` (el panel arma su propio texto con ellas); sin `vars`, `details` queda vacío como siempre.
 */
export function errorDePaquete(code: PackErrorCode, vars?: Record<string, string | number>): AppError {
  const texto = textoDePaquete(code, vars)
  return TABLA[code][0] === 409 ? new ConflictError(texto, code, vars) : new BadRequestError(texto, code, vars)
}

const SIN_SIGNO = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
/** R15: el `n` de PACK_OVER_LINE y PACK_OTHER_PACK_SHORT, en pesos SIN «$» (el texto ya lo trae): `100000` → `'1,000.00'`. */
export const pesosSinSigno = (centavos: number): string => SIN_SIGNO.format(centavos / 100)
