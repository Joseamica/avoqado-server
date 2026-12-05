/**
 * La cuenta de una venta de mostrador cobrada con saldo nace con la llave de su cobro (Q58): `giftpay:` + la llave. Aparte para que
 * el guardia de D6 (`checkDescuentoDeCuenta`) encuentre la venta de un reintento sin cargar el servicio de órdenes.
 */
export function llaveDeLaCuentaConSaldo(idempotencyKey: string): string {
  return `giftpay:${idempotencyKey}`
}
