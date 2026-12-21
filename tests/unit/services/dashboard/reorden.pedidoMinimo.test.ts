/**
 * D46 (hz:77bc0e80:D46): el reorden automático no prepara la orden de un proveedor cuyo pedido queda bajo su «orden mínima», y lo
 * que el mínimo deja fuera no ocupa el tope del día. La cuenta es el total con IVA que la orden guarda. Con tope, un proveedor con
 * mínimo entra con su pedido COMPLETO o no entra (Codex r2).
 */
jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: {} }))

import { Decimal } from '@prisma/client/runtime/library'
import {
  getReorderSuggestions,
  proveedoresBajoElMinimo,
  renglonesQueCabenEnElTope,
  renglonesQueSePiden,
  seleccionDelReorden,
} from '../../../../src/services/dashboard/autoReorder.service'

type Renglon = Parameters<typeof proveedoresBajoElMinimo>[0][number]

/** Un renglón sugerido: `cantidad` × `precio` sin IVA, al proveedor `proveedor`, que pide `minimo` (null = no pide). */
const renglon = (id: string, proveedor: string, cantidad: number, precio: number, minimo: number | null = null) =>
  ({
    ivaCompra: 'IVA_16',
    rawMaterial: { id, unit: 'KILOGRAM' },
    suggestion: {
      urgency: 'HIGH',
      suggestedQuantity: cantidad,
      estimatedCost: cantidad * precio,
      recommendedSupplier: {
        id: proveedor,
        name: `Proveedor ${proveedor}`,
        effectivePrice: precio,
        unit: 'KILOGRAM',
        minimumOrder: minimo,
      },
    },
  }) as unknown as Renglon

describe('proveedoresBajoElMinimo', () => {
  it('🔴 un pedido de $116 con IVA a un proveedor que pide $500 queda corto, y dice cuánto falta', () => {
    const cortos = proveedoresBajoElMinimo([renglon('a', 'X', 10, 10, 500)])
    expect([...cortos.keys()]).toEqual(['X'])
    expect(cortos.get('X')).toEqual({ supplier: 'Proveedor X', minimumOrder: 500, orderTotal: 116, missing: 384 })
  })

  it('el mínimo se mide sobre el pedido COMPLETO del proveedor: dos insumos de $290 con IVA sí juntan $500', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 25, 10, 500), renglon('b', 'X', 25, 10, 500)]).size).toBe(0)
  })

  it('cuenta con IVA, como la compra manual: $431.04 + IVA = $500.01 alcanza; $431.03 + IVA = $499.99 no', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 431.04, 500)]).size).toBe(0)
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 431.03, 500)]).get('X')?.missing).toBe(0.01)
  })

  it('justo en el mínimo alcanza, y un proveedor sin mínimo (null o 0) nunca queda corto', () => {
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 100, 116)]).size).toBe(0)
    expect(proveedoresBajoElMinimo([renglon('a', 'X', 1, 1, null), renglon('b', 'Y', 1, 1, 0)]).size).toBe(0)
  })
})

describe('renglonesQueSePiden', () => {
  const sinTope = (renglones: Renglon[]) => renglonesQueSePiden(renglones, null, null)

  it('🔴 sin tope: lo del proveedor corto no se pide y se cuenta; lo de los demás sí', () => {
    const r = sinTope([renglon('a', 'X', 10, 10, 500), renglon('b', 'Y', 10, 10), renglon('c', 'X', 5, 10, 500)])
    expect(r).toEqual({ caben: ['b'], fuera: 0, bajoElMinimo: 2 })
  })

  it('sin mínimos se comporta como antes de D46, con y sin tope', () => {
    const todos = [renglon('a', 'X', 10, 10), renglon('b', 'Y', 10, 10)]
    expect(sinTope(todos)).toEqual({ caben: ['a', 'b'], fuera: 0, bajoElMinimo: 0 })
    // Tope $200 con IVA: caben $116 del primero; el segundo ($232 acumulado) queda fuera.
    expect(renglonesQueSePiden(todos, new Decimal(200), new Decimal(0))).toEqual({ caben: ['a'], fuera: 1, bajoElMinimo: 0 })
  })

  it('🔴 con tope, un proveedor con mínimo entra con su pedido COMPLETO en el turno de su insumo más urgente', () => {
    // Tope $1,000. X (mínimo $500): a + c = $696 con IVA, entra completo al llegar a `a`. Y: b = $580 ya no cabe; Z: d = $348 tampoco.
    const r = renglonesQueSePiden(
      [renglon('a', 'X', 30, 10, 500), renglon('b', 'Y', 50, 10), renglon('c', 'X', 30, 10, 500), renglon('d', 'Z', 30, 10)],
      new Decimal(1000),
      new Decimal(0),
    )
    expect(r).toEqual({ caben: ['a', 'c'], fuera: 2, bajoElMinimo: 0 })
  })

  it('🔴 el total que se compara con el mínimo es el mismo que gasta el tope, al centavo (Codex r2 #3)', () => {
    // Diez insumos de 1 × $10.0049: si las dos cuentas redondearan distinto, este tope exacto dejaría a alguno fuera o cabría de más.
    const diez = Array.from({ length: 10 }, (_, i) => renglon(`r${i}`, 'X', 1, 10.0049, 500))
    const total = proveedoresBajoElMinimo(diez).get('X')!.orderTotal
    expect(renglonesQueCabenEnElTope(diez, new Decimal(total), new Decimal(0)).fuera).toBe(0)
    expect(renglonesQueCabenEnElTope(diez, new Decimal(total).sub(0.01), new Decimal(0)).fuera).toBeGreaterThan(0)
  })

  it('🔴 el pedido completo de un proveedor con mínimo se mide contra el tope con cada renglón al centavo, como lo guarda la orden (D51)', () => {
    // Diez renglones de 1 × $10.0049: cada uno se guarda en $10.00, así que la orden sale en $100.00 + $16.00 de IVA = $116.00.
    // Sumar sin redondear cada renglón daría $116.06 y dejaría fuera un pedido que sí cabe en un tope de $116.
    const diez = Array.from({ length: 10 }, (_, i) => renglon(`r${i}`, 'X', 1, 10.0049, 100))
    expect(proveedoresBajoElMinimo(diez).size).toBe(0)
    expect(renglonesQueSePiden(diez, new Decimal(116), new Decimal(0))).toEqual({
      caben: diez.map(r => r.rawMaterial.id),
      fuera: 0,
      bajoElMinimo: 0,
    })
    expect(renglonesQueSePiden(diez, new Decimal(115.99), new Decimal(0))).toEqual({ caben: [], fuera: 10, bajoElMinimo: 0 })
  })

  it('cuenta lo ya gastado hoy y deja fuera del tope lo que no cabe, sin tocar a quien sí junta su mínimo', () => {
    // Ya gastado $500 de $1,200. X (mínimo $500) junta $580 con a y b; c = $348 de Y ya no cabe.
    const r = renglonesQueSePiden(
      [renglon('a', 'X', 25, 10, 500), renglon('b', 'X', 25, 10, 500), renglon('c', 'Y', 30, 10)],
      new Decimal(1200),
      new Decimal(500),
    )
    expect(r).toEqual({ caben: ['a', 'b'], fuera: 1, bajoElMinimo: 0 })
  })
})

/** El reparto como era hasta Codex r3 (cada turno vuelve a medir todo lo elegido): el patrón contra el que se compara la pasada única. */
function repartoTurnoPorTurno(candidatos: Renglon[], tope: number) {
  const proveedorDe = (s: Renglon) => s.suggestion.recommendedSupplier!.id
  const cortos = proveedoresBajoElMinimo(candidatos)
  const alcanzan = candidatos.filter(s => !cortos.has(proveedorDe(s)))
  let elegidos: Renglon[] = []
  const yaDecididos = new Set<string>()
  for (const s of alcanzan) {
    const completo = !!s.suggestion.recommendedSupplier!.minimumOrder
    if (completo && yaDecididos.has(proveedorDe(s))) continue
    yaDecididos.add(proveedorDe(s))
    const intento = [...elegidos, ...(completo ? alcanzan.filter(o => proveedorDe(o) === proveedorDe(s)) : [s])]
    if (renglonesQueCabenEnElTope(intento, new Decimal(tope), new Decimal(0)).fuera === 0) elegidos = intento
  }
  return { caben: elegidos.map(s => s.rawMaterial.id), fuera: alcanzan.length - elegidos.length }
}

describe('renglonesQueSePiden · tope y mínimo juntos (Codex r1 #1 y r2 #1, #2)', () => {
  const conTope = (renglones: Renglon[], tope: number) => renglonesQueSePiden(renglones, new Decimal(tope), new Decimal(0))

  it('🔴 quien ni con su pedido completo junta su mínimo sale ANTES de repartir el tope: no tumba a quien sí cabe completo', () => {
    // Tope $100. A $23.20 (pide $25) y C $81.20 (pide $90) nunca alcanzan; B junta $69.60 (pide $60) y cabe entero.
    const r = conTope(
      [renglon('a', 'A', 2, 10, 25), renglon('c', 'C', 7, 10, 90), renglon('b1', 'B', 1, 10, 60), renglon('b2', 'B', 5, 10, 60)],
      100,
    )
    expect(r).toEqual({ caben: ['b1', 'b2'], fuera: 0, bajoElMinimo: 2 })
  })

  it('🔴 un pedido con mínimo que no cabe COMPLETO en el tope no se parte: queda fuera por el tope y no le quita lugar a otro', () => {
    // Tope $100. X pide $100 y su pedido completo ($127.60) no cabe. Y ($69.60, pide $50) sí.
    const r = conTope(
      [renglon('x1', 'X', 6, 10, 100), renglon('y1', 'Y', 3, 10, 50), renglon('x2', 'X', 5, 10, 100), renglon('y2', 'Y', 3, 10, 50)],
      100,
    )
    expect(r).toEqual({ caben: ['y1', 'y2'], fuera: 2, bajoElMinimo: 0 })
  })

  it('si dos proveedores caben solos pero no juntos, entra el más urgente (el primero) y el otro espera a la siguiente corrida', () => {
    // Tope $100. P y Q piden $60 y cada uno junta $92.80: no caben los dos.
    const r = conTope(
      [renglon('p1', 'P', 4, 10, 60), renglon('q1', 'Q', 4, 10, 60), renglon('p2', 'P', 4, 10, 60), renglon('q2', 'Q', 4, 10, 60)],
      100,
    )
    expect(r).toEqual({ caben: ['p1', 'p2'], fuera: 2, bajoElMinimo: 0 })
  })

  it('🔴 Codex r2 #1: el pedido que no cabe completo no le quita lugar al que sí cabe', () => {
    // Tope $116. T (pide $81.20) junta $34.80: corto. A $46.40 entra. B (pide $92.80) junta $104.40: no cabe con A. C (pide $46.40)
    // junta $58: sí cabe con A ($104.40). Antes B ocupaba parte del tope, tumbaba a C y al final tampoco se pedía.
    const r = conTope(
      [
        renglon('t', 'T', 3, 10, 81.2),
        renglon('a', 'A', 4, 10, 11.6),
        renglon('b1', 'B', 3, 10, 92.8),
        renglon('c1', 'C', 1, 10, 46.4),
        renglon('b2', 'B', 6, 10, 92.8),
        renglon('c2', 'C', 4, 10, 46.4),
      ],
      116,
    )
    expect(r).toEqual({ caben: ['a', 'c1', 'c2'], fuera: 2, bajoElMinimo: 1 })
  })

  it('🔴 Codex r2 #2: un pedido completo bajo su mínimo se cuenta por el mínimo aunque tampoco quepa en el tope', () => {
    // Tope $100. X pide $150 y su único insumo suma $116: la vista previa dice «faltan $34» y la corrida cuenta lo mismo.
    expect(conTope([renglon('x', 'X', 10, 10, 150)], 100)).toEqual({ caben: [], fuera: 0, bajoElMinimo: 1 })
  })

  it('un proveedor SIN mínimo sigue entrando renglón por renglón, como antes de D46', () => {
    // Tope $150. S sin mínimo: s1 $116 entra, s2 $58 no cabe, s3 $23.20 sí.
    const r = conTope([renglon('s1', 'S', 10, 10), renglon('s2', 'S', 5, 10), renglon('s3', 'S', 2, 10)], 150)
    expect(r).toEqual({ caben: ['s1', 's3'], fuera: 1, bajoElMinimo: 0 })
  })

  it('nunca devuelve un pedido bajo su mínimo, arriba del tope ni partido si tiene mínimo, con cualquier mezcla', () => {
    for (let semilla = 1; semilla <= 300; semilla++) {
      let n = semilla
      const azar = (max: number) => ((n = (n * 1103515245 + 12345) % 2147483648), n % max)
      const minimos = [null, 30 + azar(80), 20 + azar(120)]
      const renglones = Array.from({ length: 3 + azar(6) }, (_, i) => {
        const p = azar(3)
        return renglon(`r${i}`, `P${p}`, 1 + azar(6), 5 + azar(15), minimos[p])
      })
      const tope = 60 + azar(200)
      const { caben, fuera } = conTope(renglones, tope)
      // Codex r3 #5: la pasada única elige lo mismo que el reparto anterior, que volvía a medir todo en cada turno.
      expect({ caben, fuera }).toEqual(repartoTurnoPorTurno(renglones, tope))
      const pedidos = renglones.filter(r => caben.includes(r.rawMaterial.id))
      expect(proveedoresBajoElMinimo(pedidos).size).toBe(0)
      expect(renglonesQueCabenEnElTope(pedidos, new Decimal(tope), new Decimal(0)).fuera).toBe(0)
      // Con mínimo: el pedido completo o nada.
      for (const r of renglones.filter(r => r.suggestion.recommendedSupplier!.minimumOrder)) {
        const suyos = renglones.filter(o => o.suggestion.recommendedSupplier!.id === r.suggestion.recommendedSupplier!.id)
        const dentro = suyos.filter(o => caben.includes(o.rawMaterial.id)).length
        expect([0, suyos.length]).toContain(dentro)
      }
    }
  })
})

// hz:78a44aa6:D3: la lista «Esto se re-ordenaría hoy» enseñaba como pedido lo que la corrida salta (ya pedido, urgencia menor a la
// elegida, tope del día). Panel, MCP y corrida usan UNA sola selección, y cada renglón que no se pide dice por qué.
describe('seleccionDelReorden (la corrida, el panel «Esto se re-ordenaría hoy» y el MCP)', () => {
  const SIN_AJUSTES = { dailyCapMxn: null, minUrgency: 'LOW' as const }
  const conUrgencia = (s: Renglon, urgency: string) => ({ ...s, suggestion: { ...s.suggestion, urgency } }) as Renglon
  const motivos = (r: ReturnType<typeof seleccionDelReorden>) => Object.fromEntries(r.motivos)

  it('🔴 lo que ya está en una orden abierta, o la rechazaron hace poco, no se pide y dice cuál de las dos', () => {
    const r = seleccionDelReorden(
      [renglon('a', 'X', 10, 10), renglon('b', 'X', 10, 10), renglon('c', 'X', 10, 10)],
      [
        { rawMaterialId: 'a', rejected: false, open: true },
        { rawMaterialId: 'b', rejected: true, open: false },
      ],
      SIN_AJUSTES,
      null,
    )
    expect(r.caben).toEqual(['c'])
    expect(motivos(r)).toEqual({ a: 'OPEN_ORDER', b: 'REJECTED_ORDER' })
    expect(r.rechazadas).toBe(1)
  })

  it('con una orden abierta Y otra rechazada manda la abierta («ya está pedido»), y la corrida sigue contando el rechazo', () => {
    const r = seleccionDelReorden([renglon('a', 'X', 10, 10)], [{ rawMaterialId: 'a', rejected: true, open: true }], SIN_AJUSTES, null)
    expect(motivos(r)).toEqual({ a: 'OPEN_ORDER' })
    expect(r.rechazadas).toBe(1)
  })

  it('los insumos se leen en un orden fijo: entre empates, la lista y la corrida escogen el mismo (Codex r1 #2)', async () => {
    const findMany = jest.fn().mockResolvedValue([])
    await getReorderSuggestions('v1', undefined, { rawMaterial: { findMany, fields: {} } } as any)
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { id: 'asc' } }))
  })

  it('🔴 lo menos urgente que la urgencia elegida no se pide', () => {
    const r = seleccionDelReorden(
      [conUrgencia(renglon('a', 'X', 10, 10), 'MEDIUM'), conUrgencia(renglon('b', 'X', 10, 10), 'CRITICAL')],
      [],
      { dailyCapMxn: null, minUrgency: 'HIGH' },
      null,
    )
    expect(r.caben).toEqual(['b'])
    expect(motivos(r)).toEqual({ a: 'LOW_URGENCY' })
  })

  it('🔴 lo que el tope del día deja fuera, contando lo ya gastado hoy, dice que es por el tope; entra lo más urgente', () => {
    // $116 con IVA cada uno; tope $250 con $116 ya gastados: sólo cabe uno, el más urgente aunque venga después.
    const r = seleccionDelReorden(
      [conUrgencia(renglon('a', 'X', 10, 10), 'MEDIUM'), conUrgencia(renglon('b', 'Y', 10, 10), 'CRITICAL')],
      [],
      { dailyCapMxn: 250, minUrgency: 'LOW' },
      new Decimal(116),
    )
    expect(r.caben).toEqual(['b'])
    expect(motivos(r)).toEqual({ a: 'DAILY_CAP' })
  })

  it('lo de un proveedor corto dice que es por su mínimo, y el mínimo se mide SÓLO con lo que sí se podría pedir', () => {
    // a ya está pedido: el pedido nuevo al proveedor X es sólo b ($116 de $200), aunque a + b sí juntaran.
    const r = seleccionDelReorden(
      [renglon('a', 'X', 10, 10, 200), renglon('b', 'X', 10, 10, 200)],
      [{ rawMaterialId: 'a', rejected: false, open: true }],
      SIN_AJUSTES,
      null,
    )
    expect(r.caben).toEqual([])
    expect(motivos(r)).toEqual({ a: 'OPEN_ORDER', b: 'BELOW_MINIMUM' })
    expect(r.cortos.get('X')).toEqual({ supplier: 'Proveedor X', minimumOrder: 200, orderTotal: 116, missing: 84 })
  })

  it('sin proveedor, sin cantidad o con la tarifa en otra unidad: cada uno con su razón', () => {
    const sinProveedor = renglon('a', 'X', 10, 10)
    sinProveedor.suggestion.recommendedSupplier = null
    const otraUnidad = renglon('c', 'X', 10, 10)
    otraUnidad.suggestion.recommendedSupplier!.unit = 'LITER' as any
    const r = seleccionDelReorden([sinProveedor, renglon('b', 'X', 0, 10), otraUnidad], [], SIN_AJUSTES, null)
    expect(r.caben).toEqual([])
    expect(motivos(r)).toEqual({ a: 'NO_SUPPLIER', b: 'NO_QUANTITY', c: 'UNUSABLE_PRICE' })
  })
})
