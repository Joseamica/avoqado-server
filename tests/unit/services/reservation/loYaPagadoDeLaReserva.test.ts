/**
 * hz:fefa11b6:D20 0a — los lugares que ya pagó un crédito de paquete van en $0 y nunca se vuelven a cobrar.
 * Regla pura (los tramos) + la lectura del neto de créditos de la reserva.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import {
  creditosDeLaReserva,
  productIdsDeLaReserva,
  productosPagadosConPaquete,
  tramosPorCreditos,
} from '@/services/reservation/loYaPagadoDeLaReserva'

const ver = (t: ReturnType<typeof tramosPorCreditos>) => t.map(tramos => tramos.map(x => [x.quantity, x.pagado]))

describe('tramosPorCreditos', () => {
  it('sin créditos: un solo tramo con todos los lugares (la cuenta nace igual que antes)', () => {
    expect(ver(tramosPorCreditos(['yoga'], 3, new Map()))).toEqual([[[3, false]]])
  })

  it('1 lugar y 1 crédito: pagado', () => {
    expect(ver(tramosPorCreditos(['yoga'], 1, new Map([['yoga', 1]])))).toEqual([[[1, true]]])
  })

  it('3 lugares y 2 créditos: 2 pagados y 1 por cobrar', () => {
    expect(ver(tramosPorCreditos(['yoga'], 3, new Map([['yoga', 2]])))).toEqual([
      [
        [2, true],
        [1, false],
      ],
    ])
  })

  it('más créditos que lugares: sólo cubre los lugares', () => {
    expect(ver(tramosPorCreditos(['yoga'], 1, new Map([['yoga', 5]])))).toEqual([[[1, true]]])
  })

  it('cita de dos servicios con crédito sólo del primero: el segundo se cobra entero', () => {
    expect(ver(tramosPorCreditos(['yoga', 'masaje'], 1, new Map([['yoga', 1]])))).toEqual([[[1, true]], [[1, false]]])
  })

  it('el mismo producto dos veces con un solo crédito: lo paga una sola vez', () => {
    expect(ver(tramosPorCreditos(['yoga', 'yoga'], 1, new Map([['yoga', 1]])))).toEqual([[[1, true]], [[1, false]]])
  })

  // hz:cf6cbc51:D5: un saldo puede pagar varias clases. Su llave son todas, ordenadas y unidas con «|».
  it('un saldo compartido paga los dos servicios', () => {
    expect(ver(tramosPorCreditos(['A', 'B'], 1, new Map([['A|B', 2]])))).toEqual([[[1, true]], [[1, true]]])
  })

  it('reacomoda: {A,B} y {A} pagan A y B, no sólo A', () => {
    expect(
      ver(
        tramosPorCreditos(
          ['A', 'B'],
          1,
          new Map([
            ['A|B', 1],
            ['A', 1],
          ]),
        ),
      ),
    ).toEqual([[[1, true]], [[1, true]]])
  })

  it('de 1 a 2 personas: pagados los dos de la primera', () => {
    expect(ver(tramosPorCreditos(['A', 'B'], 2, new Map([['A|B', 2]])))).toEqual([
      [
        [1, true],
        [1, false],
      ],
      [
        [1, true],
        [1, false],
      ],
    ])
  })

  it('no alcanza: paga el primero de la cita', () => {
    expect(ver(tramosPorCreditos(['A', 'B'], 1, new Map([['A|B', 1]])))).toEqual([[[1, true]], [[1, false]]])
  })

  it('contra fuerza bruta: 2,000 casos con semilla fija', () => {
    let semilla = 20261222
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n // de 0 a n - 1
    const LLAVES = ['A', 'B', 'C', 'A|B', 'A|C', 'B|C', 'A|B|C']

    type Saldo = { cubre: string[]; cantidad: number }
    /** ¿Alcanza un crédito para cada hueco? Prueba TODAS las asignaciones. */
    const caben = (huecos: string[], saldos: Saldo[]): boolean =>
      huecos.length === 0 ||
      saldos.some(
        (saldo, i) =>
          saldo.cantidad > 0 &&
          saldo.cubre.includes(huecos[0]) &&
          caben(
            huecos.slice(1),
            saldos.map((x, j) => (j === i ? { ...x, cantidad: x.cantidad - 1 } : x)),
          ),
      )

    for (let caso = 0; caso < 2000; caso++) {
      const servicios = Array.from({ length: 1 + azar(3) }, () => 'ABC'[azar(3)])
      const lugares = 1 + azar(2)
      const creditos = new Map<string, number>()
      for (let n = azar(4); n > 0; n--) creditos.set(LLAVES[azar(LLAVES.length)], 1 + azar(2))

      // Los huecos (lugar, servicio) en orden: se queda con cada uno que todavía quepa junto con los ya aceptados.
      const saldos = [...creditos].map(([clave, cantidad]) => ({ cubre: clave.split('|'), cantidad }))
      const aceptados: string[] = []
      const pagados = servicios.map(() => 0)
      for (let lugar = 0; lugar < lugares; lugar++) {
        for (const [s, servicio] of servicios.entries()) {
          if (!caben([...aceptados, servicio], saldos)) continue
          aceptados.push(servicio)
          pagados[s]++
        }
      }
      const esperado = pagados.map(n =>
        [
          [n, true],
          [lugares - n, false],
        ].filter(([cuantos]) => cuantos !== 0),
      )
      const elCaso = { servicios, lugares, creditos: [...creditos] } // para que el fallo diga cuál fue
      expect({ ...elCaso, tramos: ver(tramosPorCreditos(servicios, lugares, creditos)) }).toEqual({ ...elCaso, tramos: esperado })
    }
  })
})

describe('creditosDeLaReserva', () => {
  const mov = (type: 'REDEEM' | 'REFUND', quantity: number, productId = 'yoga') => ({ type, quantity, creditItemBalance: { productId } })

  it('neto por producto: REDEEM gasta, REFUND positivo regresa, REFUND 0 (marca) no cuenta', async () => {
    prismaMock.creditTransaction.findMany.mockResolvedValue([
      mov('REDEEM', -3),
      mov('REFUND', 1),
      mov('REFUND', 0),
      mov('REDEEM', -1, 'masaje'),
      mov('REFUND', 1, 'masaje'),
    ] as never)
    const r = await creditosDeLaReserva(prismaMock as never, { venueId: 'v', reservationId: 'r' })
    expect([...r.entries()]).toEqual([['yoga', 2]])
  })

  it('lee SÓLO los movimientos de la reserva y del negocio, con tope; nunca los saldos', async () => {
    prismaMock.creditTransaction.findMany.mockResolvedValue([] as never)
    await creditosDeLaReserva(prismaMock as never, { venueId: 'v', reservationId: 'r' })
    const args = prismaMock.creditTransaction.findMany.mock.calls[0][0] as any
    expect(args.where).toEqual({ venueId: 'v', reservationId: 'r', type: { in: ['REDEEM', 'REFUND'] } })
    expect(args.take).toBeGreaterThan(0)
    expect(JSON.stringify(args.select)).not.toMatch(/remainingQuantity|originalQuantity/)
  })

  it('neto por saldo compartido: el REFUND regresa a la misma llave', async () => {
    const compartido = { productId: 'B', alsoCovers: [{ productId: 'A' }] }
    prismaMock.creditTransaction.findMany.mockResolvedValue([
      { type: 'REDEEM', quantity: -1, creditItemBalance: compartido },
      { type: 'REDEEM', quantity: -1, creditItemBalance: compartido },
      { type: 'REFUND', quantity: 1, creditItemBalance: compartido },
    ] as never)
    const r = await creditosDeLaReserva(prismaMock as never, { venueId: 'v', reservationId: 'r' })
    expect([...r.entries()]).toEqual([['A|B', 1]])
  })
})

// Tarjeta de sellos, fase 3 (hz:ca384958:D4): la llegada sella sólo por los servicios que pagó un paquete.
describe('productIdsDeLaReserva', () => {
  it('la lista de varios servicios, el servicio suelto o nada', () => {
    expect(productIdsDeLaReserva({ productIds: ['A', 'B'], productId: 'C' })).toEqual(['A', 'B'])
    expect(productIdsDeLaReserva({ productIds: [], productId: 'C' })).toEqual(['C'])
    expect(productIdsDeLaReserva({ productIds: null, productId: 'C' })).toEqual(['C'])
    expect(productIdsDeLaReserva({ productIds: [], productId: null })).toEqual([])
  })
})

describe('productosPagadosConPaquete', () => {
  it('el crédito es de un servicio que ya no está en la reserva: ninguno', () => {
    expect(productosPagadosConPaquete(['B'], 1, new Map([['A', 1]]))).toEqual([])
  })

  it('2 lugares y 1 crédito: el servicio trae un tramo pagado', () => {
    expect(productosPagadosConPaquete(['A'], 2, new Map([['A', 1]]))).toEqual(['A'])
  })

  it('dos servicios y crédito sólo del segundo: sólo el segundo', () => {
    expect(productosPagadosConPaquete(['A', 'B'], 1, new Map([['B', 1]]))).toEqual(['B'])
  })

  it('sin créditos: ninguno', () => {
    expect(productosPagadosConPaquete(['A'], 1, new Map())).toEqual([])
  })
})
