/**
 * hz:39ee10e9:D4. El asistente manda el resultado de sus cuentas. Si redondear casi no lo cambia, ése es el número que se enseña y se
 * guarda; si lo cambia, se rechaza. Barrido en vez de ejemplos: cuatro márgenes pasaron con su ejemplo y fallaron con otro (Codex r12 a r15).
 */
import { hastaDecimales, sinRuido } from '@/mcp/decimales'

it.each([
  ['5,000 paquetes de 2.4 kg, en gramos', 3, 11999999.999998912, 12000000],
  ['5,000 paquetes de 12.4 kg, en gramos', 3, 62000000.000005014, 62000000],
  ['100 registros de 10.1 kg menos 1,009.9 kg, en gramos', 3, 100.00000000161435, 100],
  ['24 envases de 2.4 kg, en mg', 6, 57599999.99999999, 57600000],
  ['10 - 9.9', 3, 10 - 9.9, 0.1],
  ['275 de 500, en %', 0, (275 / 500) * 100, 55],
  ['$99.99 × 3 menos 33.33 %', 2, 199.989999, 199.99],
  ['$999,999.99 × 3 menos 33.33 %', 2, 2000099.979999, 2000099.98],
  ['la mitad de $99.99, como la redondea la base', 2, 99.99 / 2, 50],
  ['la mitad de −$99.99', 2, -99.99 / 2, -50],
  ['un tercio de 100', 4, 100 / 3, 33.3333],
  ['0.005 puntos por peso sería el doble', 2, 0.005, null],
  ['media milésima', 3, 0.0005, null],
  ['0.0015 kg sería un tercio más', 3, 0.0015, null],
  ['54.6 % sin decimales', 0, 54.6, null],
  ['casi nada no se vuelve cero', 2, 1e-10, null],
])('%s', (_, n, cuenta, queda) => {
  expect(sinRuido(n)(cuenta)).toBe(queda ?? cuenta)
  expect(hastaDecimales(n)[0](sinRuido(n)(cuenta))).toBe(queda !== null)
})

describe.each([0, 2, 3, 4, 6])('con %i decimales', n => {
  const unidad = 10 ** -n
  const exacto = (k: number) => Number((k * unidad).toFixed(n))

  it('las restas, sumas largas y porcentajes quedan en el número que son', () => {
    let semilla = 7
    const azar = (tope: number) => (semilla = (semilla * 48271) % 2147483647) % tope
    for (let i = 0; i < 20_000; i++) {
      const [a, b] = [azar(50_000_000), azar(50_000_000)]
      expect(sinRuido(n)(exacto(a) - exacto(b))).toBe(exacto(a - b))
    }
    for (let i = 0; i < 200; i++) {
      const renglon = azar(100_000_000)
      let suma = 0
      for (let r = 0; r < 100; r++) suma += exacto(renglon)
      expect(sinRuido(n)(suma)).toBe(exacto(renglon * 100))
    }
    for (let k = 1; k <= 100; k++) expect(sinRuido(n)((k / 100) * 100)).toBe(k)
  })

  it('lo que acepta cabe en la columna, cambió menos de 1 en 1,000 y ya no se mueve; lo demás se queda igual', () => {
    for (const base of [0, 1, 12, 999, 123_456]) {
      for (const sobra of [0, 0.5, 0.1, 0.25, 0.01, 0.99]) {
        const v = base + sobra * unidad
        const queda = sinRuido(n)(v)
        if (hastaDecimales(n)[0](queda)) {
          expect(Math.abs(queda - v)).toBeLessThanOrEqual(v / 1000)
          expect(sinRuido(n)(queda)).toBe(queda)
        } else expect(queda).toBe(v)
      }
    }
  })
})
