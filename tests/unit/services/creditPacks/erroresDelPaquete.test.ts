/**
 * hz:433063d4:D18 (R15): un rechazo con variables las lleva también en `details` (el panel arma su texto con ellas), y el `n` de
 * PACK_OVER_LINE va como importe SIN «$» (el texto ya lo trae): dos decimales con separador de miles.
 */
import { errorDePaquete, pesosSinSigno } from '@/services/creditPacks/erroresDelPaquete'

describe('errorDePaquete', () => {
  it('PACK_OVER_LINE: el texto con el importe y las variables en details', () => {
    const e = errorDePaquete('PACK_OVER_LINE', { n: pesosSinSigno(100000) })
    expect(e).toMatchObject({
      statusCode: 400,
      code: 'PACK_OVER_LINE',
      message: 'A este paquete sólo le quedan $1,000.00 por devolver.',
      details: { n: '1,000.00' },
    })
  })

  it('un 409 con variables también las lleva en details', () => {
    expect(errorDePaquete('PACK_EXTERNAL_DUPLICATE', { quién: 'Ana', 'hh:mm': '10:05' })).toMatchObject({
      statusCode: 409,
      details: { quién: 'Ana', 'hh:mm': '10:05' },
    })
  })

  it('PACK_OTHER_PACK_SHORT: el texto exacto, 409, con lo más que sí se puede devolver; se lee bien también con 0', () => {
    expect(errorDePaquete('PACK_OTHER_PACK_SHORT', { n: pesosSinSigno(40000) })).toMatchObject({
      statusCode: 409,
      code: 'PACK_OTHER_PACK_SHORT',
      message:
        'Esta devolución le quitaría su dinero a otro paquete de este folio. Ahora puedes devolver hasta $400.00; para devolver más, retira antes el otro paquete.',
      details: { n: '400.00' },
    })
    expect(errorDePaquete('PACK_OTHER_PACK_SHORT', { n: pesosSinSigno(0) }).message).toBe(
      'Esta devolución le quitaría su dinero a otro paquete de este folio. Ahora puedes devolver hasta $0.00; para devolver más, retira antes el otro paquete.',
    )
  })

  it('PACK_RULE_BROKEN: el texto exacto, sin culpar a la terminal (el dinero pudo salir por fuera)', () => {
    expect(errorDePaquete('PACK_RULE_BROKEN')).toMatchObject({
      statusCode: 409,
      message: 'Ya salió dinero de este paquete: resuélvelo en el caso del folio.',
    })
  })

  it('sin variables, details queda vacío (como hasta hoy)', () => {
    const e = errorDePaquete('PACK_MONEY_RESERVED')
    expect(e.statusCode).toBe(400)
    expect(e.details).toBeUndefined()
  })
})

describe('pesosSinSigno', () => {
  it.each([
    [60000, '600.00'],
    [100000, '1,000.00'],
    [99999, '999.99'],
    [5, '0.05'],
    [123456789, '1,234,567.89'],
    [0, '0.00'],
  ])('%i centavos → %s', (centavos, texto) => expect(pesosSinSigno(centavos)).toBe(texto))
})
