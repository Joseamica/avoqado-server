/**
 * hz:39c8d06e:D5 (founder, 11-dic: «B») — un FIJO de toda la cuenta (catálogo del motor y cupón fijo) rebaja también el combo, como el POS
 * y Square (visto): nace «con promociones» y sin base. Antes nacía «sin promociones» pero se topaba contra TODA la cuenta: guardaba más de
 * lo que repartía, la mesa cobraba lo que el reparto no explicaba y la factura con IVA mezclado no salía. Si ni cediendo los % le cabe
 * (se anuló lo que cubría), baja a lo que reparte y no vuelve a crecer, como el fijo de producto (D1/D6).
 */
import { descuentoDeCuentaPorRenglon } from '@/services/fiscal/descuentoPorRenglon'
import {
  aCentavos,
  importesDeLasFilas,
  leerReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  repartosDeLaOrden,
  type FilaParaReparto,
} from '@/services/shared/repartoDescuento'

const prod = (id: string, total: number) => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null as string | null,
  productId: `p${id}`,
  product: { categoryId: 'X' },
})
const parte = (id: string, total: number) => ({ ...prod(id, total), orderPromotionId: 'combo1' })

// MESERO · TPV SOLA → MESAS: dos platillos de $100 y un combo de $100 (dos partes de $50, una con IVA 16 % y otra con 0 %).
const A = prod('A', 100)
const B = prod('B', 100)
const K1 = parte('K1', 50)
const K2 = parte('K2', 50)
const renglones = [A, B, K1, K2]

const t = (m: number) => new Date(`2026-12-10T10:0${m}:00Z`)
const cincuenta: FilaParaReparto = {
  id: 'c50',
  type: 'PERCENTAGE',
  value: 50,
  amount: 100,
  appliedToItemIds: [],
  reparto: nuevoRepartoDeCuenta({ conPromociones: false }),
  createdAt: t(1),
}
/** Lo que escribe el motor (y el cupón) desde D5 para un fijo de toda la cuenta: con promociones y «guarda lo que le cabe». */
const marcado = () => nuevoRepartoDeCuenta({ conPromociones: true, guardaLoQueCabe: true })
/** El de antes (cuenta abierta al publicar): sin promociones y sin la marca. */
const deAntes = () => nuevoRepartoDeCuenta({ conPromociones: false })
const fijo = (amount: number, reparto = marcado()): FilaParaReparto => ({
  id: 'f170',
  type: 'FIXED_AMOUNT',
  value: 170,
  amount,
  appliedToItemIds: [],
  reparto,
  createdAt: t(2),
})
const ochenta: FilaParaReparto = {
  id: 'p80',
  type: 'PERCENTAGE',
  value: 80,
  amount: 80,
  appliedToItemIds: [],
  reparto: nuevoRepartoDirigido(80, { A: 100 }, { espejo: false, ambito: { productos: ['pA'], categorias: [] } }),
  createdAt: t(3),
}

const conMontos = (filas: FilaParaReparto[], montos: ReadonlyMap<string, number>) =>
  filas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))

/** Lo que la sincronización guarda y la factura lee. */
const guardado = (filas: FilaParaReparto[], rs = renglones) => {
  const { montosRederivados, descuento } = importesDeLasFilas(rs, filas)
  const finales = conMontos(filas, montosRederivados)
  const repartos = repartosDeLaOrden(rs, finales, { rederivadas: new Set(montosRederivados.keys()) })
  return { descuento, filas: finales.map(f => ({ ...f, reparto: repartos.get(f.id) ?? f.reparto })) }
}

const reparte = (reparto: unknown) => Object.values(leerReparto(reparto)?.renglones ?? {}).reduce((s, c) => s + c, 0)

const factura = (cabecera: number, filas: Array<{ amount: unknown; reparto?: unknown }>, rs = renglones) =>
  descuentoDeCuentaPorRenglon({
    cabeceraCents: aCentavos(cabecera),
    renglones: rs.map(x => ({
      llave: x.id,
      propioEnCabeceraCents: 0,
      vivo: { grupoIva: x.id === 'K2' ? '0' : '16', disponibleCents: aCentavos(x.total) },
    })),
    filas,
  })

const cobra = (g: { descuento: number }, total = 300) => Math.round((total - g.descuento) * 100) / 100
const importeDe = (g: { filas: FilaParaReparto[] }, id: string) => Number(g.filas.find(f => f.id === id)!.amount)
const todoCuadra = (g: { descuento: number; filas: FilaParaReparto[] }, rs = renglones) => {
  for (const f of g.filas) expect([f.id, reparte(f.reparto)]).toEqual([f.id, aCentavos(f.amount)])
  expect(factura(g.descuento, g.filas, rs).motivos).toEqual([])
}
const fijoA: FilaParaReparto = {
  id: 'fA',
  type: 'FIXED_AMOUNT',
  value: 100,
  amount: 100,
  appliedToItemIds: [],
  reparto: nuevoRepartoDirigido(100, { A: 100 }, { espejo: false, guardaLoQueCabe: true }),
  createdAt: t(1),
}

describe('🔴 hz:39c8d06e:D5 «B» — un fijo de toda la cuenta rebaja también el combo y cuadra con su reparto', () => {
  it('50 % y luego $170 fijos ⇒ el fijo guarda $170 (también sobre el combo), el 50 % se queda, la mesa cobra $30 y la factura sale', () => {
    const g = guardado([cincuenta, fijo(170)])
    expect([importeDe(g, 'c50'), importeDe(g, 'f170')]).toEqual([100, 170])
    expect(cobra(g)).toBe(30)
    const r = leerReparto(g.filas.find(f => f.id === 'f170')!.reparto)!
    expect(r).toMatchObject({ alcance: 'CUENTA', conPromociones: true, guardaLoQueCabe: true })
    // Igual que Square (visto el 10-dic en el iPad del Alien): $85 al combo y $42.50 a cada platillo.
    expect([r.renglones.A, r.renglones.B, (r.renglones.K1 ?? 0) + (r.renglones.K2 ?? 0)]).toEqual([4250, 4250, 8500])
    todoCuadra(g)
  })

  it('la ficha: 50 % + $170 fijos + 80 % a A ⇒ cede el 80 % (a $70), el fijo conserva $170, la mesa en $0 y la factura sale (hoy no sale)', () => {
    const g = guardado([cincuenta, fijo(170), ochenta])
    expect([importeDe(g, 'p80'), importeDe(g, 'c50'), importeDe(g, 'f170')]).toEqual([70, 60, 170])
    expect(cobra(g)).toBe(0)
    todoCuadra(g)
  })

  it('anular el platillo que cubría: el fijo baja a lo que reparte (el combo, $100) y no vuelve a crecer al pedir otro', () => {
    const sinB = [A, K1, K2]
    const g = guardado([fijoA, fijo(170)], sinB)
    expect(importeDe(g, 'f170')).toBe(100)
    expect(cobra(g, 200)).toBe(0)
    todoCuadra(g, sinB)
    expect(Object.keys(leerReparto(g.filas.find(f => f.id === 'f170')!.reparto)!.renglones).sort()).toEqual(['K1', 'K2'])
    // Vuelve B en otra ronda: el fijo se queda en lo que guardó (como el fijo de producto, D1 «A», 8-dic).
    const conB = guardado([fijoA, fijo(100)])
    expect(importeDe(conB, 'f170')).toBe(100)
    todoCuadra(conB)
  })

  it('regresión: sin combo, un fijo de $170 que cabe se queda en $170', () => {
    const g = guardado([fijo(170)], [A, B])
    expect(importeDe(g, 'f170')).toBe(170)
    expect(cobra(g, 200)).toBe(30)
  })

  it('regresión: el fijo de ANTES (sin promociones, sin la marca) conserva su importe como cualquier fila de una cuenta abierta', () => {
    const { montosRederivados } = importesDeLasFilas(renglones, [cincuenta, fijo(170, deAntes())])
    expect(montosRederivados.has('f170')).toBe(false)
  })
})

describe('🔴 hz:39c8d06e:D5 — revisión independiente: el fijo de cuenta no se encoge para siempre', () => {
  it('H2 · SIN combo: 50 % + $90 fijos + 80 % a A ⇒ cede el 80 % (a $50) y el fijo conserva $90, igual que develop; al quitar el 80 % la mesa vuelve a $10', () => {
    const fijo90 = { ...fijo(90), value: 90 }
    const g = guardado([cincuenta, fijo90, ochenta], [A, B])
    expect([importeDe(g, 'p80'), importeDe(g, 'f170')]).toEqual([50, 90])
    expect(cobra(g, 200)).toBe(0)
    expect(cobra(guardado([cincuenta, fijo90], [A, B]), 200)).toBe(10)
  })

  it('H1 · con combo y otra ronda: agregar un % de producto no sube la cuenta y el fijo conserva su importe', () => {
    const P1 = prod('P1', 80)
    const P2 = prod('P2', 50)
    const P4 = prod('P4', 120)
    const conRonda = [P1, P2, P4, K1, K2]
    const f150 = { ...fijo(150), id: 'f150', value: 150, createdAt: t(1) }
    const c50 = { ...cincuenta, id: 'c50b', createdAt: t(2) }
    const cien: FilaParaReparto = {
      id: 'p100',
      type: 'PERCENTAGE',
      value: 100,
      amount: 130,
      appliedToItemIds: [],
      reparto: nuevoRepartoDirigido(130, { P1: 80, P2: 50 }, { espejo: false, ambito: { productos: ['pP1', 'pP2'], categorias: [] } }),
      createdAt: t(3),
    }
    const antes = guardado([f150, c50], conRonda)
    const despues = guardado([f150, c50, cien], conRonda)
    expect(cobra(despues, 350)).toBeLessThanOrEqual(cobra(antes, 350))
    expect(importeDe(despues, 'f150')).toBe(150)
    for (const f of despues.filas) expect([f.id, reparte(f.reparto)]).toEqual([f.id, aCentavos(f.amount)])
  })
})
