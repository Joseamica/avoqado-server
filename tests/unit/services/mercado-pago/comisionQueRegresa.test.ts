import { comisionQueRegresaCents } from '@/services/mercado-pago/comisionQueRegresa'

/** Lo que contestó Mercado Pago de verdad (ambiente de prueba, 30-dic-2026): cargo, total y [devuelto, lo que regresó] en centavos. */
describe('comisionQueRegresaCents: la misma cuenta que Mercado Pago', () => {
  it.each([
    [
      'tercios',
      4717,
      105000,
      [
        [35000, 1572],
        [35000, 1572],
        [35000, 1573],
      ],
    ],
    [
      'partes distintas',
      4717,
      105000,
      [
        [40000, 1797],
        [25000, 1123],
        [40000, 1797],
      ],
    ],
    [
      'un cobro chico',
      1813,
      33300,
      [
        [10000, 544],
        [5000, 272],
        [18300, 997],
      ],
    ],
    ['todo de una vez', 1218, 105000, [[105000, 1218]]],
  ])('%s', (_caso, comisionCents, cobradoCents, partes) => {
    let devueltoAntesCents = 0
    let regresadoAntesCents = 0
    for (const [devueltoCents, esperado] of partes) {
      const regresa = comisionQueRegresaCents({ comisionCents, cobradoCents, devueltoCents, devueltoAntesCents, regresadoAntesCents })
      expect(regresa).toBe(esperado)
      devueltoAntesCents += devueltoCents
      regresadoAntesCents += regresa
    }
    expect(regresadoAntesCents).toBe(comisionCents)
  })

  it('la última siempre completa la comisión, aunque sea de un centavo (Codex r1 #2)', () => {
    let devueltoAntesCents = 0
    let regresadoAntesCents = 0
    for (const devueltoCents of [24000, 24000, 24000, 24000, 8999, 1]) {
      regresadoAntesCents += comisionQueRegresaCents({
        comisionCents: 1218,
        cobradoCents: 105000,
        devueltoCents,
        devueltoAntesCents,
        regresadoAntesCents,
      })
      devueltoAntesCents += devueltoCents
    }
    expect([devueltoAntesCents, regresadoAntesCents]).toEqual([105000, 1218])
  })

  it('sin comisión no regresa nada', () => {
    expect(
      comisionQueRegresaCents({ comisionCents: 0, cobradoCents: 1000, devueltoCents: 1000, devueltoAntesCents: 0, regresadoAntesCents: 0 }),
    ).toBe(0)
  })

  it('nunca regresa más de lo que queda (muchas partes que redondean hacia arriba)', () => {
    // 1 centavo de comisión en 2 partes iguales: 0.5 → 1; la segunda ya no tiene qué regresar.
    const base = { comisionCents: 1, cobradoCents: 200, devueltoCents: 100 }
    expect(comisionQueRegresaCents({ ...base, devueltoAntesCents: 0, regresadoAntesCents: 0 })).toBe(1)
    expect(comisionQueRegresaCents({ ...base, devueltoAntesCents: 100, regresadoAntesCents: 1 })).toBe(0)
  })
})
