import { maximoALaVez } from '@/services/dashboard/reservationAvailability.service'

const T0 = Date.UTC(2027, 0, 15, 9)
const hora = (minuto: number) => new Date(T0 + minuto * 60_000)
const ocupa = (desde: number, hasta: number, lugares = 1) => ({ desde: hora(desde), hasta: hora(hasta), lugares })

describe('maximoALaVez (hz:bea1acdf:D2)', () => {
  it('sin nada, cero', () => expect(maximoALaVez([])).toBe(0))

  it('una después de la otra ocupa un lugar: la que acaba a las 11:00 y la que empieza a las 11:00 no coinciden', () => {
    expect(maximoALaVez([ocupa(0, 60), ocupa(60, 120)])).toBe(1)
    expect(maximoALaVez([ocupa(60, 120), ocupa(0, 60)])).toBe(1)
    expect(maximoALaVez([ocupa(0, 61), ocupa(60, 120)])).toBe(2)
  })

  it('cuenta lugares, no filas', () => {
    expect(maximoALaVez([ocupa(0, 30, 3), ocupa(30, 60, 2), ocupa(45, 90, 2)])).toBe(4)
  })

  it('da lo mismo que contar minuto por minuto dentro del rato pedido', () => {
    let semilla = 20261228
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    for (let caso = 0; caso < 3000; caso++) {
      const desde = azar(60)
      const hasta = desde + 1 + azar(60)
      const todo = Array.from({ length: azar(9) }, () => {
        const inicio = azar(120)
        return { inicio, fin: inicio + 1 + azar(50), lugares: 1 + azar(4) }
      })
      let aMano = 0
      for (let minuto = desde; minuto < hasta; minuto++) {
        aMano = Math.max(
          aMano,
          todo.reduce((n, o) => (o.inicio <= minuto && o.fin > minuto ? n + o.lugares : n), 0),
        )
      }
      // Quien llama le pasa sólo lo que toca el rato, como la lista y las consultas del cupo.
      const loQueToca = todo.filter(o => o.inicio < hasta && o.fin > desde)
      expect([caso, maximoALaVez(loQueToca.map(o => ocupa(o.inicio, o.fin, o.lugares)))]).toEqual([caso, aMano])
    }
  })
})
