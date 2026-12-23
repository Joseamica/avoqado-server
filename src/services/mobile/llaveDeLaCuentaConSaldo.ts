/**
 * La cuenta de una venta de mostrador cobrada con saldo nace con la llave de su cobro (Q58): `giftpay:` + la llave. Con ella el
 * escritor de la venta encuentra la de un reintento ANTES de juzgar nada (D6 · B).
 */
export function llaveDeLaCuentaConSaldo(idempotencyKey: string): string {
  return `giftpay:${idempotencyKey}`
}
