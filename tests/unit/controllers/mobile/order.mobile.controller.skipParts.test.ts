/**
 * S5 (hz:ca384958:D3, «Usar sin …»): el controlador lee `stampRewardSkipParts`. Una forma mala nunca tumba la venta: llega al canje como
 * `'INVALIDA'` y el canje no aplica el premio (`STAMP_REWARD_SKIP_INVALID`).
 */
import { leerVentaDeMostrador, partesSinUsarDelCuerpo } from '@/controllers/mobile/order.mobile.controller'

const leer = (extra: Record<string, unknown>) =>
  leerVentaDeMostrador(
    { staffId: 'staff-1', items: [{ productId: 'cafe', quantity: 1 }], stampRewardId: 'rw-1', stampRewardAware: true, ...extra },
    { conPropinaDeOrden: true, venueId: 'v1', usuario: 'staff-1' },
  )

describe('S5 · stampRewardSkipParts en el cuerpo', () => {
  it('una forma mala de stampRewardSkipParts no tumba la venta y no aplica el premio', () => {
    for (const malo of [
      'p-cafe',
      {},
      [{}],
      [{ productId: '' }],
      [{ productId: '  ' }],
      [{ productId: 'p', categoryId: 'c' }],
      [{ productId: 7 }],
      [{ otra: 'x' }],
      [['p-cafe']],
      [null],
      [{ productId: 'a' }, { productId: 'b' }, { productId: 'c' }, { productId: 'd' }, { productId: 'e' }],
    ]) {
      const r = leer({ stampRewardSkipParts: malo })
      expect(r).not.toHaveProperty('error')
      expect((r as any).input.stampRewardSkipParts).toBe('INVALIDA')
    }
  })

  it('ausente, null o vacío no agrega el campo (la huella de un cuerpo viejo no cambia)', () => {
    for (const nada of [undefined, null, []]) {
      expect((leer({ stampRewardSkipParts: nada }) as any).input).not.toHaveProperty('stampRewardSkipParts')
    }
  })

  it('la forma buena llega normalizada (sólo la llave que vino)', () => {
    expect(partesSinUsarDelCuerpo([{ productId: 'p-cafe' }, { categoryId: 'c-cafes' }])).toEqual([
      { productId: 'p-cafe' },
      { categoryId: 'c-cafes' },
    ])
    expect((leer({ stampRewardSkipParts: [{ categoryId: 'c-cafes' }] }) as any).input.stampRewardSkipParts).toEqual([
      { categoryId: 'c-cafes' },
    ])
  })
})

describe('Codex r1 #2 · stampRewardExpectedDiscount en el cuerpo', () => {
  it('un importe negativo o no finito llega como null (ausente): el cobro con saldo de un combo lo rechaza con «un solo pago»', () => {
    for (const malo of [-1, -13500, Number.NaN, Number.POSITIVE_INFINITY, '13500']) {
      expect((leer({ stampRewardExpectedDiscount: malo }) as any).input.stampRewardExpectedDiscount).toBeNull()
    }
  })

  it('cero y positivos pasan tal cual', () => {
    for (const bueno of [0, 13500])
      expect((leer({ stampRewardExpectedDiscount: bueno }) as any).input.stampRewardExpectedDiscount).toBe(bueno)
  })
})

describe('Codex rumbo A código r1 #2 · stampRewardPaidOutside en el cuerpo', () => {
  it('sólo el `true` literal cuenta', () => {
    expect((leer({ stampRewardPaidOutside: true }) as any).input.stampRewardPaidOutside).toBe(true)
  })

  it('cualquier otra cosa llega ausente (la huella de un cuerpo viejo no cambia)', () => {
    for (const otro of [undefined, null, false, 'true', 1, {}, [true]]) {
      expect((leer({ stampRewardPaidOutside: otro }) as any).input).not.toHaveProperty('stampRewardPaidOutside')
    }
  })
})
