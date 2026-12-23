/**
 * Tarjeta de sellos, fase 1: la parte congelada del premio (`StampReward.parts`) y la pieza que se regala.
 * Módulo puro: sin base de datos, sin reloj.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

import {
  elegirPiezas,
  esCombo,
  leerPartes,
  leerPartesDeConfig,
  quitarPartes,
  textoDeFaltantes,
  type ParteDelPremio,
  type PiezaDelPremio,
  type RenglonParaPartes,
} from '../../../../src/services/wallet/partesDelPremio'

interface CasoDorado {
  nombre: string
  partes: ParteDelPremio[]
  renglones: RenglonParaPartes[]
  esperado: { faltantes: number[]; totalCents: number; piezas?: PiezaDelPremio[] }
}

/** Casos dorados del combo (hz:ca384958:D3): ANDROID copia este JSON tal cual. */
const { casos } = JSON.parse(readFileSync(join(__dirname, 'partesDelPremio.casos.json'), 'utf8')) as { casos: CasoDorado[] }

/** Los mismos renglones con los ids en orden inverso (el menor pasa a ser el mayor) y en el otro orden en el arreglo. */
const conIdsAlReves = (renglones: RenglonParaPartes[]): RenglonParaPartes[] => {
  const ids = renglones.map(r => r.id).sort()
  const nuevo = new Map(ids.map((id, i) => [id, ids[ids.length - 1 - i]]))
  return renglones.map(r => ({ ...r, id: nuevo.get(r.id)! })).reverse()
}

describe('elegirPiezas · casos dorados (los mismos en la caja de ANDROID)', () => {
  it('trae todos los casos del plan', () => {
    expect(casos.map(c => c.nombre)).toEqual(
      expect.arrayContaining([
        'una_parte_igual_que_hoy',
        'combo_completo',
        'combo_falta_una',
        'encimadas',
        'empate_de_ids',
        'empate_cambia_faltantes',
        'una_unidad_con_extras',
        'dos_de_la_misma_en_un_renglon',
        'dos_en_un_renglon_2x1',
        'dos_con_descuento_de_linea',
        'dos_con_descuento_de_linea_partes_invertidas',
        'parcial_cubre_mas_partes',
        'primera_unidad_en_cero_no_cuenta',
        'cortesia_y_peso_no_cuentan',
      ]),
    )
  })

  it.each(casos.map(c => [c.nombre, c] as const))('%s', (_nombre, caso) => {
    const r = elegirPiezas(caso.partes, caso.renglones)
    expect(r.faltantes).toEqual(caso.esperado.faltantes)
    expect(r.totalCents).toBe(caso.esperado.totalCents)
    if (caso.esperado.piezas) expect(r.piezas).toEqual(caso.esperado.piezas)
    // Las piezas y las faltantes se reparten las partes, y el total es la suma de las piezas.
    expect([...r.piezas.map(p => p.parte), ...r.faltantes].sort()).toEqual(caso.partes.map((_, i) => i))
    expect(r.piezas.reduce((s, p) => s + p.centavos, 0)).toBe(r.totalCents)

    // El desempate no depende de los ids: mismas faltantes y mismo total con los ids al revés.
    const alReves = elegirPiezas(caso.partes, conIdsAlReves(caso.renglones))
    expect(alReves.faltantes).toEqual(caso.esperado.faltantes)
    expect(alReves.totalCents).toBe(caso.esperado.totalCents)
  })
})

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

describe('elegirPiezas · combo con `cobraCents` (sólo el SERVIDOR; la caja no lo tiene)', () => {
  const cafesC: ParteDelPremio = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-latte', 'p-americano'] }
  const especiales: ParteDelPremio = {
    tipo: 'CATEGORIA',
    categoryId: 'c-especiales',
    nombre: 'Especiales',
    productIds: ['p-latte', 'p-mocha'],
  }

  it('entre dos repartos completos gana el que más BAJA la cuenta, no el de mayor total', () => {
    // El latte ya va cubierto por un 100 % de artículo (no baja nada). Americano + latte suma 10000 pero baja 4000;
    // americano + mocha suma 7000 y baja 7000: gana éste.
    const r = elegirPiezas(
      [cafesC, especiales],
      [
        renglon({ id: 'r1', productId: 'p-latte', categoryIdActual: 'c-cafes', unitPriceCents: 6000, cobraCents: 0 }),
        renglon({ id: 'r2', productId: 'p-americano', categoryIdActual: 'c-cafes', unitPriceCents: 4000 }),
        renglon({ id: 'r3', productId: 'p-mocha', categoryIdActual: 'c-especiales', unitPriceCents: 3000 }),
      ],
    )
    expect(r.faltantes).toEqual([])
    expect(r.piezas).toEqual([
      { parte: 0, renglonId: 'r2', centavos: 4000 },
      { parte: 1, renglonId: 'r3', centavos: 3000 },
    ])
    expect(r.totalCents).toBe(7000)
  })

  it('lo que baja una 2.ª unidad nunca cuenta negativo', () => {
    // r1: 2 lattes de $45 que hoy sólo cobran $20. La 2.ª unidad baja min(4500, 2000 − 4500) → 0, no −2500: con el negativo, latte +
    // americano (baja 2000, total 5500) le ganaría a latte + latte (baja 2000, total 9000).
    const r = elegirPiezas(
      [cafesC, cafesC],
      [
        renglon({
          id: 'r1',
          productId: 'p-latte',
          categoryIdActual: 'c-cafes',
          unitPriceCents: 4500,
          cantidad: 2,
          capacidadCents: 9000,
          cobraCents: 2000,
        }),
        renglon({ id: 'r2', productId: 'p-americano', categoryIdActual: 'c-cafes', unitPriceCents: 1000, cobraCents: 0 }),
      ],
    )
    expect(r.piezas).toEqual([
      { parte: 0, renglonId: 'r1', centavos: 4500 },
      { parte: 1, renglonId: 'r1', centavos: 4500 },
    ])
    expect(r.totalCents).toBe(9000)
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

/** S5 (hz:ca384958:D3, «Usar sin …»): las partes que quedan cuando la clienta deja unas. */
describe('S5 · quitarPartes', () => {
  const gel: ParteDelPremio = { tipo: 'PRODUCTO', productId: 'p-gel', nombre: 'Gel' }
  const limonada: ParteDelPremio = { tipo: 'PRODUCTO', productId: 'p-limonada', nombre: 'Limonada' }
  const cafes: ParteDelPremio = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-latte'] }

  it('quitarPartes quita por identidad', () => {
    expect(quitarPartes([gel, limonada], [{ productId: 'p-limonada' }])).toEqual({ restantes: [0] })
    expect(quitarPartes([gel, cafes], [{ categoryId: 'c-cafes' }])).toEqual({ restantes: [0] })
    // Un productId no quita una parte de categoría aunque el producto esté en su foto.
    expect(quitarPartes([gel, cafes], [{ productId: 'p-latte' }])).toEqual({ cambio: true })
    expect(quitarPartes([gel, limonada], [])).toEqual({ restantes: [0, 1] })
  })

  it('con dos partes iguales quita una por entrada', () => {
    expect(quitarPartes([cafes, gel, cafes], [{ categoryId: 'c-cafes' }])).toEqual({ restantes: [1, 2] })
    expect(quitarPartes([cafes, gel, cafes], [{ categoryId: 'c-cafes' }, { categoryId: 'c-cafes' }])).toEqual({ restantes: [1] })
  })

  it('una entrada que sobra o una parte que ya no está da cambio', () => {
    expect(quitarPartes([gel, limonada], [{ productId: 'p-limonada' }, { productId: 'p-limonada' }])).toEqual({ cambio: true })
    expect(quitarPartes([gel, limonada], [{ productId: 'p-pan' }])).toEqual({ cambio: true })
    expect(quitarPartes([gel, limonada], [{ categoryId: 'p-gel' }])).toEqual({ cambio: true })
  })
})
