/** hz:801a9cf9:D2: de qué cobro sale cada peso de una devolución por productos, y qué producto dice cada fila. */
import {
  cubrirRenglones,
  partesDeLaPeticion,
  piezasQueSirven,
  repartirDevolucion,
  repartirRenglones,
} from '@/services/shared/repartirDevolucion'

const cobro = (paymentId: string, ventaCents: number, propinaCents = 0) => ({ paymentId, ventaCents, propinaCents })
const renglon = (orderItemId: string, quantity: number, amountCents: number, serviceChargeCents?: number) => ({
  orderItemId,
  quantity,
  amountCents,
  amount: amountCents / 100,
  ...(serviceChargeCents ? { serviceChargeCents } : {}),
})

describe('repartirDevolucion', () => {
  it('🔴 $800 en $300 + $500: sale todo de los dos, primero del cobro abierto', () => {
    expect(repartirDevolucion(80000, false, [cobro('b', 50000), cobro('a', 30000)])).toEqual({
      parts: [
        { paymentId: 'b', saleCents: 50000, tipCents: 0 },
        { paymentId: 'a', saleCents: 30000, tipCents: 0 },
      ],
      faltanCents: 0,
    })
  })

  it('cabe en el cobro abierto: una sola parte, y no toca la propina del otro', () => {
    expect(repartirDevolucion(20000, true, [cobro('a', 30000, 3000), cobro('b', 50000, 5000)]).parts).toEqual([
      { paymentId: 'a', saleCents: 20000, tipCents: 3000 },
    ])
  })

  it('«Incluir propina»: la que queda en cada cobro tocado; sin ella, nada', () => {
    const cobros = [cobro('a', 30000, 3000), cobro('b', 50000, 0), cobro('c', 10000, 1000)]
    expect(repartirDevolucion(80000, true, cobros).parts.map(p => p.tipCents)).toEqual([3000, 0])
    expect(repartirDevolucion(80000, false, cobros).parts.map(p => p.tipCents)).toEqual([0, 0])
  })

  it('un cobro al que sólo le queda propina no aporta, ni siquiera el abierto', () => {
    expect(repartirDevolucion(50000, true, [cobro('a', 0, 3000), cobro('b', 50000)]).parts).toEqual([
      { paymentId: 'b', saleCents: 50000, tipCents: 0 },
    ])
  })

  it('no alcanza: dice cuánto falta', () => {
    expect(repartirDevolucion(80000, false, [cobro('a', 30000)]).faltanCents).toBe(50000)
    expect(repartirDevolucion(80000, false, [])).toEqual({ parts: [], faltanCents: 80000 })
  })
})

describe('repartirRenglones', () => {
  it('🔴 un producto en dos filas: la cantidad va UNA vez y los centavos suman lo suyo', () => {
    expect(repartirRenglones([renglon('x', 1, 80000)], [50000, 30000])).toEqual([[renglon('x', 1, 50000)], [renglon('x', 0, 30000)]])
  })

  it('su parte del servicio va al final y no se pierde al cruzar de fila', () => {
    expect(repartirRenglones([renglon('x', 2, 80000, 8000)], [85000, 3000])).toEqual([
      [renglon('x', 2, 80000, 5000)],
      [renglon('x', 0, 0, 3000)],
    ])
  })

  it('varios productos: el corte exacto entre dos no deja pedazos vacíos', () => {
    expect(repartirRenglones([renglon('x', 1, 50000), renglon('y', 3, 30000)], [50000, 30000])).toEqual([
      [renglon('x', 1, 50000)],
      [renglon('y', 3, 30000)],
    ])
  })

  it('una cortesía de $0 conserva su cantidad, en cualquier lugar de la lista', () => {
    const filas = repartirRenglones([renglon('c', 1, 0), renglon('x', 1, 80000), renglon('d', 2, 0)], [50000, 30000])
    expect(filas).toEqual([
      [renglon('c', 1, 0), renglon('x', 1, 50000)],
      [renglon('x', 0, 30000), renglon('d', 2, 0)],
    ])
  })

  it('al azar: cada fila suma lo suyo y cada renglón conserva cantidad, producto y servicio', () => {
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n
    for (let vuelta = 0; vuelta < 500; vuelta++) {
      const renglones = Array.from({ length: 1 + azar(5) }, (_, i) => renglon(`r${i}`, 1 + azar(4), azar(9000), azar(3) ? 0 : azar(900)))
      const total = renglones.reduce((s, r) => s + r.amountCents + (r.serviceChargeCents ?? 0), 0)
      if (total === 0) continue
      const corte = 1 + azar(total)
      const filas = corte === total ? [total] : [corte, total - corte]
      const partido = repartirRenglones(renglones, filas)
      partido.forEach((fila, i) => expect(fila.reduce((s, r) => s + r.amountCents + (r.serviceChargeCents ?? 0), 0)).toBe(filas[i]))
      for (const r of renglones) {
        const suyos = partido.flat().filter(x => x.orderItemId === r.orderItemId)
        expect(suyos.reduce((s, x) => s + x.quantity, 0)).toBe(r.quantity)
        expect(suyos.reduce((s, x) => s + x.amountCents, 0)).toBe(r.amountCents)
        expect(suyos.reduce((s, x) => s + (x.serviceChargeCents ?? 0), 0)).toBe(r.serviceChargeCents ?? 0)
      }
    }
  })

  it('si las filas no suman lo de los productos, no reparte', () => {
    expect(() => repartirRenglones([renglon('x', 1, 80000)], [50000])).toThrow('REFUND_SPLIT_MISMATCH')
  })
})

describe('piezasQueSirven: las tarjetas de la terminal que caben con lo elegido', () => {
  const pieza = (id: string, cents: number, porAbrir = true) => ({ id, cents, porAbrir })
  const ids = (p: Parameters<typeof piezasQueSirven<ReturnType<typeof pieza>>>[0]) => [...piezasQueSirven(p)].map(x => x.id)

  it('la tarjeta más lo que dan los otros cobros completa lo elegido', () => {
    expect(ids({ faltaCents: 80000, otrosCents: 70000, quedaCents: 120000, piezas: [pieza('a', 50000)] })).toEqual(['a'])
  })

  it('🔴 no ofrece la que dejaría dinero fuera sin salida', () => {
    const piezas = [pieza('a', 40000), pieza('b', 60000)]
    expect(ids({ faltaCents: 70000, otrosCents: 10000, quedaCents: 110000, piezas })).toEqual(['b'])
  })

  it('cubrir exacto sólo sirve si con eso se devolvió toda la venta', () => {
    const piezas = [pieza('a', 50000, false), pieza('b', 30000)]
    expect(ids({ faltaCents: 80000, otrosCents: 0, quedaCents: 30000, piezas })).toEqual(['a', 'b'])
    expect(ids({ faltaCents: 80000, otrosCents: 40000, quedaCents: 70000, piezas })).toEqual(['a'])
  })

  it('la que pasa de lo elegido no sirve, y sin piezas no hay nada', () => {
    expect(ids({ faltaCents: 50000, otrosCents: 50000, quedaCents: 50000, piezas: [pieza('a', 70000, false)] })).toEqual([])
    expect(ids({ faltaCents: 50000, otrosCents: 50000, quedaCents: 50000, piezas: [] })).toEqual([])
  })
})

describe('cubrirRenglones: lo que ya regresó la terminal se anota en la fila que se escribe', () => {
  it('🔴 un producto: la cantidad y lo cubierto van en la primera fila donde aparece, y cada fila sigue sumando su venta', () => {
    expect(cubrirRenglones([renglon('x', 1, 80000, 8000)], [30000, 10000], 48000)).toEqual([
      [{ ...renglon('x', 1, 30000), coveredCents: 40000, coveredServiceCents: 8000 }],
      [renglon('x', 0, 10000)],
    ])
  })

  it('dos productos: el que la terminal cubrió entero va en la última fila con $0 suyos', () => {
    expect(cubrirRenglones([renglon('x', 1, 30000), renglon('y', 2, 50000)], [30000], 50000)).toEqual([
      [renglon('x', 1, 30000), { ...renglon('y', 2, 0), coveredCents: 50000 }],
    ])
  })

  it('sin nada cubierto, es el reparto de siempre', () => {
    const r = [renglon('x', 1, 80000)]
    expect(cubrirRenglones(r, [50000, 30000], 0)).toEqual(repartirRenglones(r, [50000, 30000]))
  })
})

describe('las partes que manda la app al confirmar', () => {
  const buena = { paymentId: 'p1', saleCents: 30000, tipCents: 0 }

  it('ausentes, es la devolución de siempre; buenas, pasan sin nada de más', () => {
    expect(partesDeLaPeticion(undefined)).toBeUndefined()
    expect(partesDeLaPeticion(null)).toBeUndefined()
    expect(partesDeLaPeticion([{ ...buena, method: 'CASH' }])).toEqual([buena])
  })

  it.each([
    ['vacías', []],
    ['no son lista', { ...buena }],
    ['un cobro dos veces', [buena, buena]],
    ['venta en 0', [{ ...buena, saleCents: 0 }]],
    ['venta negativa', [{ ...buena, saleCents: -1 }]],
    ['centavos partidos', [{ ...buena, saleCents: 1.5 }]],
    ['propina negativa', [{ ...buena, tipCents: -1 }]],
    ['importe en texto', [{ ...buena, saleCents: '30000' }]],
    ['sin cobro', [{ saleCents: 1, tipCents: 0 }]],
    ['un hueco', [null]],
    ['demasiadas', Array.from({ length: 51 }, (_, i) => ({ ...buena, paymentId: `p${i}` }))],
  ])('%s: 400', (_caso, parts) => {
    expect(() => partesDeLaPeticion(parts)).toThrow(expect.objectContaining({ statusCode: 400 }))
  })
})
