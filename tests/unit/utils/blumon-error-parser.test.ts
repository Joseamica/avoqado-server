import { getAllErrorMessages, parseBlumonError } from '@/utils/blumon-error-parser'

// Así llega un rechazo de Blumon: el objeto `error` completo, en texto (blumon-ecommerce.service, authorizePayment).
const rechazo = (code: unknown, description?: unknown) =>
  new Error(JSON.stringify({ httpStatusCode: 409, code, description, binInformation: { bin: '411111', bank: 'UN BANCO', brand: 'VISA' } }))

const TEXTOS = getAllErrorMessages()

describe('parseBlumonError: los códigos del banco (hz:77a30fe8:D6)', () => {
  it.each([
    ['51', undefined, 'INSUFFICIENT_FUNDS'],
    [51, undefined, 'INSUFFICIENT_FUNDS'],
    [' 51 ', undefined, 'INSUFFICIENT_FUNDS'],
    ['54', 'TARJETA EXPIRADA', 'EXPIRED_CARD'],
    ['33', 'TARJETA EXPIRADA', 'EXPIRED_CARD'],
    ['05', 'DECLINADA', 'CARD_DECLINED'],
    ['TX_020', 'TRANSACCIÓN CON COMERCIO INVALIDO', 'CARD_DECLINED'],
    ['ZZ', undefined, 'CARD_DECLINED'],
    ['ZZ', { raro: true }, 'CARD_DECLINED'],
    // En el catálogo de Blumon no son el CVV: «MODULO DE SEGURIDAD INCORRECTO» y «CLIENTE SIN NEG».
    ['82', 'MODULO DE SEGURIDAD INCORRECTO', 'CARD_DECLINED'],
    ['N7', 'CLIENTE SIN NEG', 'CARD_DECLINED'],
  ])('%s (%s) ⇒ %s', (code, description, esperado) => {
    expect(parseBlumonError(rechazo(code, description))).toBe(TEXTOS[esperado])
  })

  it.each([
    ['41', 'TARJETA REPORTADA'],
    ['41', 'TARJETA PERDIDA'],
    ['43', 'TARJETA ROBADA'],
    ['07', 'RETENER TARJETA, CONDICIÓN ESPECIAL'],
    ['59', 'SOSPECHA DE FRAUDE'],
    ['34', 'SOSPECHA DE FRAUDE'],
  ])('🔴 %s (%s): al cliente sólo se le dice que su banco la rechazó', (code, description) => {
    expect(parseBlumonError(rechazo(code, description))).toBe(TEXTOS.CARD_DECLINED)
  })

  it('un texto suelto también se entiende, y uno que no es del banco no culpa a la tarjeta', () => {
    expect(parseBlumonError(new Error('TARJETA EXPIRADA'))).toBe(TEXTOS.EXPIRED_CARD)
    expect(parseBlumonError(new Error('DECLINADA'))).toBe(TEXTOS.CARD_DECLINED)
    expect(parseBlumonError(new Error('Request failed with status code 400'))).toBe(TEXTOS.UNKNOWN_ERROR)
    expect(parseBlumonError(new Error('{"description":"ALGO"}'))).toBe(TEXTOS.UNKNOWN_ERROR)
  })

  it('regresión: lo que ya se traducía sigue igual', () => {
    expect(parseBlumonError(rechazo('TX_001', 'LA TRANSACCIÓN EXCEDE EL MONTO PERMITIDO'))).toBe(TEXTOS.TX_001)
    expect(parseBlumonError(rechazo('TX_003', 'LA TRANSACCIÓN EXCEDE EL MONTO MENSUAL PERMITIDO'))).toBe(TEXTOS.TX_003)
    expect(parseBlumonError(rechazo('OTRO', 'FONDOS INSUFICIENTES'))).toBe(TEXTOS.INSUFFICIENT_FUNDS)
    expect(parseBlumonError(new Error('LA TARJETA HA EXPIRADO'))).toBe(TEXTOS.EXPIRED_CARD)
  })
})
