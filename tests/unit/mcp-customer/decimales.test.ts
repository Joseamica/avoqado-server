/**
 * hz:39ee10e9:D4. El asistente manda el resultado de sus cuentas: el ruido de coma flotante no se rechaza, y lo que de verdad trae más
 * decimales, sí. Barrido en vez de ejemplos: tres arreglos seguidos pasaron con su ejemplo y fallaron con otro (Codex r12, dirección y r13).
 */
import { hastaDecimales, sinRuido } from '@/mcp/decimales'

describe.each([0, 2, 3, 4, 6])('con %i decimales', n => {
  const unidad = 10 ** -n
  const exacto = (k: number) => Number((k * unidad).toFixed(n))
  const pasa = (v: number) => hastaDecimales(n)[0](v)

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

  it('lo que trae más decimales de verdad se queda igual y se rechaza, también casi cero', () => {
    for (const base of [0, 1, 12, 999, 123_456]) {
      for (const sobra of [0.5, 0.1, 0.25, 0.01]) {
        const v = base + sobra * unidad
        expect(sinRuido(n)(v)).toBe(v)
        expect(pasa(sinRuido(n)(v))).toBe(false)
      }
    }
    expect(pasa(sinRuido(n)(1e-10))).toBe(false)
    expect(sinRuido(n)(0)).toBe(0)
  })
})
