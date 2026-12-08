/**
 * Tarjeta de sellos, fase 1: la parte congelada del premio (`StampReward.parts`) y la pieza que se regala.
 * Módulo puro: sin base de datos, sin reloj.
 */
import {
  elegirPiezas,
  esCombo,
  leerPartes,
  leerPartesDeConfig,
  textoDeFaltantes,
  type ParteDelPremio,
  type RenglonParaPartes,
} from '../../../../src/services/wallet/partesDelPremio'

const renglon = (o: Partial<RenglonParaPartes> & { id: string }): RenglonParaPartes => ({
  productId: null,
  categoryIdActual: null,
  unitPriceCents: 0,
  cantidad: 1,
  capacidadCents: o.unitPriceCents ?? 0,
  porPeso: false,
  ...o,
})

const cafe: ParteDelPremio = { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }
const cafes: ParteDelPremio = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-latte-viejo'] }

describe('elegirPiezas', () => {
  it('regala el producto exacto aunque haya algo más caro', () => {
    const r = elegirPiezas(
      [cafe],
      [
        renglon({ id: 'r1', productId: 'p-chilaquiles', unitPriceCents: 16500 }),
        renglon({ id: 'r2', productId: 'p-cafe', unitPriceCents: 4500 }),
      ],
    )
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r2', centavos: 4500 }])
    expect(r.faltantes).toEqual([])
    expect(r.totalCents).toBe(4500)
  })

  it('🔴 D1 · Codex r2 #3 (dirección A): entre las que califican gana la pieza que de verdad BAJA la cuenta (el latte ya va cubierto por un 100 % de artículo)', () => {
    const r = elegirPiezas(
      [cafes],
      [
        // El 100 % del latte se re-deriva: no resta capacidad (el premio va antes), pero hoy el latte no cobra nada.
        renglon({ id: 'r1', productId: 'p-latte', categoryIdActual: 'c-cafes', unitPriceCents: 6000, capacidadCents: 6000, cobraCents: 0 }),
        renglon({
          id: 'r2',
          productId: 'p-americano',
          categoryIdActual: 'c-cafes',
          unitPriceCents: 4500,
          capacidadCents: 4500,
          cobraCents: 4500,
        }),
      ],
    )
    // En 7975fe310 regalaba el latte y la simulación rechazaba el premio (la cuenta no bajaba); develop regalaba el americano.
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r2', centavos: 4500 }])
  })

  it('control — sin `cobraCents` (la caja) el orden es el de siempre: la pieza más cara', () => {
    const r = elegirPiezas(
      [cafes],
      [
        renglon({ id: 'r1', productId: 'p-latte', categoryIdActual: 'c-cafes', unitPriceCents: 6000 }),
        renglon({ id: 'r2', productId: 'p-americano', categoryIdActual: 'c-cafes', unitPriceCents: 4500 }),
      ],
    )
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r1', centavos: 6000 }])
  })

  it('una categoría regala la pieza más cara de esa categoría', () => {
    const r = elegirPiezas(
      [cafes],
      [
        renglon({ id: 'r1', productId: 'p-latte', categoryIdActual: 'c-cafes', unitPriceCents: 6000 }),
        renglon({ id: 'r2', productId: 'p-americano', categoryIdActual: 'c-cafes', unitPriceCents: 4500 }),
        renglon({ id: 'r3', productId: 'p-pan', categoryIdActual: 'c-panes', unitPriceCents: 9000 }),
      ],
    )
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r1', centavos: 6000 }])
    expect(r.totalCents).toBe(6000)
  })

  it('en un 2x1 cubre sólo lo que aún cobra', () => {
    // Dos cafés de $50 en un 2x1: el renglón sólo cobra $50 en total, así que el premio cubre $50, no $100 ni $50 de más.
    const r = elegirPiezas([cafe], [renglon({ id: 'r1', productId: 'p-cafe', unitPriceCents: 5000, cantidad: 2, capacidadCents: 5000 })])
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r1', centavos: 5000 }])
    expect(r.totalCents).toBe(5000)
  })

  it('una cortesía o una línea por peso no cuentan', () => {
    const cortesia = elegirPiezas([cafe], [renglon({ id: 'r1', productId: 'p-cafe', unitPriceCents: 4500, capacidadCents: 0 })])
    expect(cortesia.piezas).toEqual([])
    expect(cortesia.faltantes).toEqual([0])
    expect(cortesia.totalCents).toBe(0)

    const porPeso = elegirPiezas([cafe], [renglon({ id: 'r1', productId: 'p-cafe', unitPriceCents: 4500, porPeso: true })])
    expect(porPeso.piezas).toEqual([])
    expect(porPeso.faltantes).toEqual([0])
  })

  it('la foto de la categoría cuenta aunque el producto se haya movido', () => {
    // El producto ya no está en la categoría (categoryIdActual distinta), pero estaba al nacer el premio.
    const r = elegirPiezas([cafes], [renglon({ id: 'r1', productId: 'p-latte-viejo', categoryIdActual: 'c-otra', unitPriceCents: 5500 })])
    expect(r.piezas).toEqual([{ parte: 0, renglonId: 'r1', centavos: 5500 }])
  })

  it('sin pieza dice qué agregar', () => {
    const r = elegirPiezas([cafes], [renglon({ id: 'r1', productId: 'p-pan', categoryIdActual: 'c-panes', unitPriceCents: 9000 })])
    expect(r.piezas).toEqual([])
    expect(r.faltantes).toEqual([0])
    expect(textoDeFaltantes([cafes], r.faltantes)).toBe('Agrega Cafés para usar el premio')
  })

  it('empate: gana el precio unitario mayor y luego el id menor', () => {
    // r1 cubre sólo 3000 de 6000 (capacidad); r2 cubre 3000 de 3000. Mismos centavos: gana el de mayor precio unitario.
    const porPrecio = elegirPiezas(
      [cafe],
      [
        renglon({ id: 'r2', productId: 'p-cafe', unitPriceCents: 3000 }),
        renglon({ id: 'r1', productId: 'p-cafe', unitPriceCents: 6000, capacidadCents: 3000 }),
      ],
    )
    expect(porPrecio.piezas[0].renglonId).toBe('r1')

    const porId = elegirPiezas(
      [cafe],
      [renglon({ id: 'rb', productId: 'p-cafe', unitPriceCents: 4000 }), renglon({ id: 'ra', productId: 'p-cafe', unitPriceCents: 4000 })],
    )
    expect(porId.piezas[0].renglonId).toBe('ra')
  })

  it('un renglón con la categoría null no coincide con una categoría y no truena sin productId', () => {
    const r = elegirPiezas([cafes], [renglon({ id: 'r1', productId: null, categoryIdActual: null, unitPriceCents: 4000 })])
    expect(r.piezas).toEqual([])
    expect(r.faltantes).toEqual([0])
  })

  it('no consume más unidades de las que tiene el renglón', () => {
    const r = elegirPiezas([cafe, cafe], [renglon({ id: 'r1', productId: 'p-cafe', unitPriceCents: 4000, cantidad: 1 })])
    expect(r.piezas).toHaveLength(1)
    expect(r.faltantes).toEqual([1])
  })
})

describe('leerPartes', () => {
  it('lee un producto y una categoría bien formados', () => {
    expect(leerPartes([cafe])).toEqual([cafe])
    expect(leerPartes([cafes])).toEqual([cafes])
  })

  it('descarta basura sin lanzar', () => {
    for (const basura of [
      null,
      undefined,
      'texto',
      42,
      {},
      [],
      [null],
      [{}],
      [{ tipo: 'PRODUCTO', productId: '', nombre: 'Café' }],
      [{ tipo: 'PRODUCTO', productId: 'p1' }],
      [{ tipo: 'CATEGORIA', categoryId: 'c1', nombre: 'Cafés' }],
      [{ tipo: 'CATEGORIA', categoryId: 'c1', nombre: 'Cafés', productIds: 'p1' }],
      [{ tipo: 'COMBO', productId: 'p1', nombre: 'Café' }],
      [cafe, { tipo: 'PRODUCTO' }],
    ]) {
      expect(() => leerPartes(basura)).not.toThrow()
      expect(leerPartes(basura)).toBeNull()
    }
  })

  it('no arrastra campos de más', () => {
    expect(leerPartes([{ ...cafe, extra: 'x' }])).toEqual([cafe])
  })
})

describe('textoDeFaltantes', () => {
  it('une varios nombres y se calla si no falta nada', () => {
    const partes: ParteDelPremio[] = [cafe, cafes]
    expect(textoDeFaltantes(partes, [0, 1])).toBe('Agrega Café y Cafés para usar el premio')
    expect(textoDeFaltantes(partes, [])).toBe('')
  })
})

describe('combo (hz:ca384958:D3): partes de configuración', () => {
  const prod = { tipo: 'PRODUCTO', productId: 'p1' }
  const cat = { tipo: 'CATEGORIA', categoryId: 'c1' }

  it('leerPartesDeConfig acepta 2 a 5 partes y rechaza 1, 6, un tipo desconocido o un id vacío', () => {
    expect(leerPartesDeConfig([prod, cat])).toEqual([prod, cat])
    expect(leerPartesDeConfig([prod, prod, prod, prod, prod])).toHaveLength(5)
    expect(leerPartesDeConfig([prod])).toBeNull()
    expect(leerPartesDeConfig([prod, prod, prod, prod, prod, prod])).toBeNull()
    expect(leerPartesDeConfig([prod, { tipo: 'OTRO', productId: 'p2' }])).toBeNull()
    expect(leerPartesDeConfig([prod, { tipo: 'PRODUCTO', productId: '' }])).toBeNull()
    expect(leerPartesDeConfig([prod, { tipo: 'CATEGORIA' }])).toBeNull()
    expect(leerPartesDeConfig(null)).toBeNull()
    expect(leerPartesDeConfig('x')).toBeNull()
  })

  it('leerPartesDeConfig copia sólo los campos conocidos', () => {
    expect(
      leerPartesDeConfig([
        { ...prod, extra: 1 },
        { ...cat, nombre: 'x' },
      ]),
    ).toEqual([prod, cat])
  })

  it('leerPartes rechaza un premio de 6 partes', () => {
    const parte = { tipo: 'PRODUCTO', productId: 'p', nombre: 'N' }
    expect(leerPartes([parte, parte, parte, parte, parte])).toHaveLength(5)
    expect(leerPartes([parte, parte, parte, parte, parte, parte])).toBeNull()
  })

  it('esCombo: una parte no; dos sí', () => {
    expect(esCombo(null)).toBe(false)
    expect(esCombo([cafe])).toBe(false)
    expect(esCombo([cafe, cafes])).toBe(true)
  })
})
