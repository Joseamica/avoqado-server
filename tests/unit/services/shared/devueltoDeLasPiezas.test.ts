/** hz:28d26371:D3: lo que regresa por unas piezas de un producto que además pagó servicio en %. Puro. */
import { devueltoDeLasPiezas, parteDeUnidades } from '@/services/shared/parteDeUnidades'

const base = { cantidad: 1, desde: 0, piezas: 1, yaProductoCents: 0, yaServicioCents: 0 }

it('🔴 un platillo de $300 que pagó $30 de servicio ⇒ $300 + $30', () => {
  expect(devueltoDeLasPiezas({ ...base, cobradoCents: 30000, servicioCents: 3000 })).toEqual({ productoCents: 30000, servicioCents: 3000 })
})

it('🔴 en cualquier orden de piezas: cada devolución es la cuenta de la pantalla (producto + servicio) y al final no sobra ni falta un centavo', () => {
  for (const cobradoCents of [0, 1, 333, 999, 1000, 10001])
    for (const servicioCents of [0, 1, 33, 100, 1600, 20000])
      for (const partidas of [[1, 1, 1], [2, 1], [1, 2], [3]]) {
        let [desde, producto, servicio] = [0, 0, 0]
        for (const piezas of partidas) {
          const r = devueltoDeLasPiezas({
            cobradoCents,
            servicioCents,
            cantidad: 3,
            desde,
            piezas,
            yaProductoCents: producto,
            yaServicioCents: servicio,
          })
          expect(r.productoCents + r.servicioCents).toBe(parteDeUnidades(cobradoCents + servicioCents, 3, desde, piezas))
          expect(Math.min(r.productoCents, r.servicioCents)).toBeGreaterThanOrEqual(0)
          // Sin servicio, exactamente lo de siempre.
          if (servicioCents === 0) expect(r).toEqual({ productoCents: parteDeUnidades(cobradoCents, 3, desde, piezas), servicioCents: 0 })
          desde += piezas
          producto += r.productoCents
          servicio += r.servicioCents
        }
        expect([producto, servicio]).toEqual([cobradoCents, servicioCents])
      }
})

it('una pieza devuelta antes de este cambio (sin su servicio) o de más: las que quedan nunca pasan de lo que queda de cada parte', () => {
  // 2 piezas que cobraron $90 y pagaron $9; la primera regresó $50 «brutos» y nada de servicio.
  const segunda = { cobradoCents: 9000, servicioCents: 900, cantidad: 2, desde: 1, piezas: 1, yaProductoCents: 5000, yaServicioCents: 0 }
  expect(devueltoDeLasPiezas(segunda)).toEqual({ productoCents: 4000, servicioCents: 900 })
})
