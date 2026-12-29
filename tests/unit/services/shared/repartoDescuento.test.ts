/**
 * IVA por producto, B2 (spec planes 6-7 §4.1, D7, D8, H17; Codex r1 #1, #3): el reparto de los descuentos de una orden.
 * Puro: sin base ni reloj. Ningún renglón recibe más de lo que vale, aunque varias filas lo toquen.
 */
import { Prisma } from '@prisma/client'
import {
  type FilaParaReparto,
  type RenglonParaReparto,
  MOTIVO_SIN_REPARTO_IVA_MEZCLADO,
  aCentavos,
  aportacionCents,
  capacidadRestante,
  cuentaLlena,
  enAmbito,
  enSuAmbito,
  estaRegalado,
  ambitoDeLosRenglones,
  importesDeLasFilas,
  impuestoQueSeLlevan,
  leerReparto,
  mismoReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  recorteDeFila,
  reduccionDeImpuestoCobrado,
  regaladoPorRenglon,
  reduccionesQueNoVuelven,
  repartirConTopes,
  repartirSinConstancia,
  repartosDeLaOrden,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
} from '@/services/shared/repartoDescuento'

const r = (id: string, total: number, discountAmount = 0, orderPromotionId: string | null = null) => ({
  id,
  total,
  discountAmount,
  orderPromotionId,
})
/** Renglón con producto y categoría (el ámbito de un % dirigido, P1). */
const rp = (id: string, total: number, productId: string | null, categoryId: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null as string | null,
  productId,
  product: categoryId ? { categoryId } : null,
  ...extra,
})
const deCategoria = (amount: number, renglones: Record<string, number>) =>
  nuevoRepartoDirigido(amount, renglones, { espejo: false, ambito: { productos: [], categorias: ['c1'] } })
const t = (s: number) => new Date(Date.UTC(2026, 9, 1, 18, 0, s))
const fila = (id: string, amount: number, reparto: unknown, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'FIXED_AMOUNT',
  value: amount,
  amount,
  appliedToItemIds: [] as string[],
  reparto,
  createdAt: t(0),
  ...extra,
})
const renglonesDe = (m: Map<string, { renglones: Record<string, number> }>, id: string) => m.get(id)?.renglones

describe('aCentavos y aportacionCents', () => {
  it('pesos → centavos exactos, también desde Decimal; basura ⇒ 0', () => {
    expect(aCentavos(19.99)).toBe(1999)
    expect(aCentavos(new Prisma.Decimal('12.34'))).toBe(1234)
    expect(aCentavos('no-es-numero')).toBe(0)
    expect(aCentavos(Infinity)).toBe(0)
  })
  it('renglón bruto: total − su descuento · promoción: su total (neto) · cortesía: 0, nunca negativo', () => {
    expect(aportacionCents(r('a', 100, 30))).toBe(7000)
    expect(aportacionCents(r('p', 80, 20, 'op'))).toBe(8000)
    // 🔴 B3a r2 N1: la cortesía se resuelve ANTES que la promoción — una promoción regalada después con compItems aporta 0.
    expect(aportacionCents({ ...r('pc', 80, 80, 'op'), isCortesia: true })).toBe(0)
    expect(aportacionCents({ ...r('tc', 100, 100), isCortesia: true })).toBe(0)
    expect(aportacionCents(r('c', 50, 50))).toBe(0)
    expect(aportacionCents(r('m', 0, 45))).toBe(0)
  })
})

describe('repartirConTopes', () => {
  it('proporcional y, si un renglón se llena, lo que sobra va a los demás', () => {
    expect(
      repartirConTopes(1000, [
        { peso: 5000, tope: 5000 },
        { peso: 5000, tope: 200 },
      ]),
    ).toEqual([800, 200])
  })
  it('si no cabe, da lo que cabe — nunca más que el tope', () => {
    expect(
      repartirConTopes(1000, [
        { peso: 1, tope: 300 },
        { peso: 1, tope: 200 },
      ]),
    ).toEqual([300, 200])
  })
  it('peso 0 no recibe aunque tenga lugar', () => {
    expect(
      repartirConTopes(100, [
        { peso: 0, tope: 1000 },
        { peso: 1, tope: 50 },
      ]),
    ).toEqual([0, 50])
  })
  // Codex r1 P3: la precondición (centavos enteros) se valida; antes un monto con fracción se truncaba en silencio y un tope
  // con fracción reventaba con un RangeError de BigInt sin decir por qué.
  it('🔴 exige centavos enteros: un monto o un tope con fracción se rechaza con un error explícito, nunca se trunca', () => {
    expect(() => repartirConTopes(1000.5, [{ peso: 1, tope: 2000 }])).toThrow(/centavos enteros/)
    expect(() => repartirConTopes(100, [{ peso: 1, tope: 0.5 }])).toThrow(/centavos enteros/)
  })
})

describe('leerReparto — lo viejo, corrupto o incoherente es null (D8), nunca lanza', () => {
  const cuenta = { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, renglones: { a: 100 } }
  const dirigido = { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: true, renglones: { a: 100 } }
  it('lee CUENTA (con y sin base) y DIRIGIDO', () => {
    expect(leerReparto(cuenta)).toEqual(cuenta)
    expect(leerReparto({ ...cuenta, base: ['a'] })).toEqual({ ...cuenta, base: ['a'] })
    expect(leerReparto(dirigido)).toEqual(dirigido)
  })
  // Control de regresión: los 15 casos ya pasan con el cuerpo neutro (`leerReparto ⇒ null`); muerden si una guarda se afloja.
  it.each([
    ['nulo', null],
    ['arreglo', []],
    ['otra versión', { ...cuenta, v: 2 }],
    ['alcance inventado', { ...cuenta, alcance: 'TODO' }],
    ['CUENTA espejo', { ...cuenta, espejo: true }],
    ['CUENTA sin conPromociones', { ...cuenta, conPromociones: null }],
    ['DIRIGIDO con conPromociones', { ...dirigido, conPromociones: true }],
    ['DIRIGIDO con base', { ...dirigido, base: ['a'] }],
    ['base que no es lista de textos', { ...cuenta, base: [1] }],
    ['centavos negativos', { ...cuenta, renglones: { a: -1 } }],
    ['centavos con fracción', { ...cuenta, renglones: { a: 1.5 } }],
    ['CUENTA con ámbito', { ...cuenta, ambito: { productos: [], categorias: ['c1'] } }],
    ['ámbito mal formado', { ...dirigido, ambito: { productos: 'pa', categorias: [] } }],
    ['tope negativo', { ...cuenta, tope: -1 }],
    ['reduceImpuesto que no es booleano', { ...cuenta, reduceImpuesto: 'sí' }],
  ])('%s ⇒ null', (_caso, valor) => expect(leerReparto(valor)).toBeNull())
  it('conserva el ámbito de una DIRIGIDA y la marca de D16', () => {
    const conAmbito = { ...dirigido, espejo: false, ambito: { productos: ['pa'], categorias: [] } }
    expect(leerReparto(conAmbito)).toEqual(conAmbito)
    expect(leerReparto({ ...cuenta, reduceImpuesto: true })).toEqual({ ...cuenta, reduceImpuesto: true })
    expect(leerReparto({ ...cuenta, tope: 12 })).toEqual({ ...cuenta, tope: 12 })
  })
  it('mismoReparto ignora el orden de las llaves', () => {
    // Rúbrica R-1: dos objetos con DISTINTO orden de llaves (arriba y en `renglones`), no dos copias del mismo.
    const ab = { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, base: ['a', 'b'], renglones: { a: 1, b: 2 } }
    const ba = { renglones: { b: 2, a: 1 }, base: ['b', 'a'], espejo: false, conPromociones: true, alcance: 'CUENTA', v: 1 }
    expect(mismoReparto(ab as any, ba as any)).toBe(true)
    expect(mismoReparto(cuenta as any, null)).toBe(false)
  })
  it('mismoReparto distingue el tope, la marca de D16 y el ámbito (preflight R-7: B2b reescribe la marca por aquí)', () => {
    const dir = { ...dirigido, espejo: false, ambito: { productos: ['pa'], categorias: [] } }
    expect(mismoReparto(cuenta as any, { ...cuenta, tope: 12 } as any)).toBe(false)
    expect(mismoReparto(cuenta as any, { ...cuenta, reduceImpuesto: true } as any)).toBe(false)
    expect(mismoReparto(dir as any, { ...dir, ambito: { productos: ['pb'], categorias: [] } } as any)).toBe(false)
    expect(mismoReparto(dir as any, { ...dir, ambito: { productos: ['pa'], categorias: [] } } as any)).toBe(true)
  })
})

describe('el predicado del recálculo (la regla de HOY, con P1)', () => {
  const pct = (extra: Record<string, unknown> = {}) => fila('d1', 0, null, { type: 'PERCENTAGE', value: 10, ...extra })
  it('% con valor y sin appliedToItemIds se re-deriva; congelado si tiene appliedToItemIds, es fijo o vale 0', () => {
    expect(seRecalculaComoPorcentajeDeCuenta(pct())).toBe(true)
    expect(seRecalculaComoPorcentajeDeCuenta(pct({ appliedToItemIds: ['a'] }))).toBe(false)
    expect(seRecalculaComoPorcentajeDeCuenta(pct({ type: 'FIXED_AMOUNT' }))).toBe(false)
    expect(seRecalculaComoPorcentajeDeCuenta(pct({ value: 0 }))).toBe(false)
  })
  it('🔴 Codex r1 #3: un porcentaje chico válido (0.0049 %) se sigue re-derivando — se compara como número', () => {
    expect(seRecalculaComoPorcentajeDeCuenta(pct({ value: new Prisma.Decimal('0.0049') }))).toBe(true)
  })
  // Control de regresión: pasa con el cuerpo neutro (`false`); muerde si se quita la condición `alcance !== 'DIRIGIDO'`.
  it('🔴 P1: una fila DIRIGIDA (categoría, 2×1) ya no se re-deriva sobre toda la cuenta', () => {
    expect(seRecalculaComoPorcentajeDeCuenta(pct({ reparto: nuevoRepartoDirigido(5, { a: 5 }, { espejo: false }) }))).toBe(false)
  })
  it('P1 acotado (Codex r2 N1): una DIRIGIDA con ámbito se re-deriva dentro de él; sin ámbito (extras, 2×1) no', () => {
    expect(seRecalculaDentroDeSuAmbito(pct({ reparto: deCategoria(5, { a: 5 }) }))).toBe(true)
    expect(seRecalculaDentroDeSuAmbito(pct({ reparto: nuevoRepartoDirigido(5, { a: 5 }, { espejo: false }) }))).toBe(false)
    expect(seRecalculaDentroDeSuAmbito(pct({ reparto: deCategoria(5, { a: 5 }), appliedToItemIds: ['a'] }))).toBe(false)
    expect(seRecalculaDentroDeSuAmbito(pct({ reparto: deCategoria(5, { a: 5 }), type: 'FIXED_AMOUNT' }))).toBe(false)
  })
  it('enAmbito: con producto, sin promoción, y su producto o su categoría en la lista', () => {
    const ambito = { productos: ['pa'], categorias: ['c1'] }
    expect(enAmbito(rp('a', 10, 'pa', 'c9'), ambito)).toBe(true)
    expect(enAmbito(rp('b', 10, 'pb', 'c1'), ambito)).toBe(true)
    expect(enAmbito(rp('c', 10, 'pc', 'c9'), ambito)).toBe(false)
    expect(enAmbito(rp('x', 10, null, null), ambito)).toBe(false)
    expect(enAmbito(rp('p', 10, 'pa', 'c1', { orderPromotionId: 'op' }), ambito)).toBe(false)
  })
})

describe('importesDeLasFilas — la regla única de los recalculadores; P1 acotado al camino defectuoso (Codex r2 N1)', () => {
  const pct = (id: string, value: number, reparto: unknown, amount: number) => fila(id, amount, reparto, { type: 'PERCENTAGE', value })
  it('% de cuenta: sobre los renglones sin promoción, como hoy', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('p', 90, 'pp', 'c1', { orderPromotionId: 'op' })], [pct('d', 10, null, 9)])
    expect(res.montosRederivados.get('d')).toBe(10)
    expect(res.descuento).toBe(10)
  })
  it('control — venta sana: subir la cantidad del mismo artículo re-deriva igual que hoy ($10 → $20)', () => {
    const res = importesDeLasFilas([rp('a', 200, 'pa', 'c1')], [pct('cat', 10, deCategoria(10, { a: 10 }), 10)])
    expect(res.montosRederivados.get('cat')).toBe(20)
  })
  it('control — venta sana: otro artículo de la misma categoría entra al ámbito ($15, igual que hoy)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('a2', 50, 'pa2', 'c1')], [pct('cat', 10, deCategoria(10, { a: 10 }), 10)])
    expect(res.montosRederivados.get('cat')).toBe(15)
  })
  it('🔴 antes/después: un artículo de OTRA categoría ya no infla el % de categoría: $10 (hoy, % de toda la cuenta: $25)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 150, 'pb', 'c9')], [pct('cat', 10, deCategoria(10, { a: 10 }), 10)])
    expect(res.montosRederivados.get('cat')).toBe(10)
  })
  it('🔴 un «Otro importe» (sin producto) no entra al ámbito: $10 (hoy $15)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('x', 50, null, null)], [pct('cat', 10, deCategoria(10, { a: 10 }), 10)])
    expect(res.montosRederivados.get('cat')).toBe(10)
  })
  it('% de artículo: el ámbito es el producto', () => {
    const deArticulo = nuevoRepartoDirigido(10, { a: 10 }, { espejo: false, ambito: { productos: ['pa'], categorias: [] } })
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1'), rp('a2', 50, 'pa', 'c1'), rp('b', 100, 'pb', 'c1')],
      [pct('art', 10, deArticulo, 10)],
    )
    expect(res.montosRederivados.get('art')).toBe(15)
  })
  it('🔴 R6 antes/después: un 10 % de CUENTA con tope de $12 no lo pasa al crecer la cuenta ($12; hoy $20)', () => {
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c9')],
      [pct('cta', 10, nuevoRepartoDeCuenta({ conPromociones: false, tope: 12 }), 10)],
    )
    expect(res.montosRederivados.get('cta')).toBe(12)
  })
  it('control — R6, venta sana: bajo el tope el % de cuenta re-deriva igual que hoy ($11)', () => {
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1'), rp('b', 10, 'pb', 'c9')],
      [pct('cta', 10, nuevoRepartoDeCuenta({ conPromociones: false, tope: 12 }), 10)],
    )
    expect(res.montosRederivados.get('cta')).toBe(11)
  })
  it('un % de categoría con tope del catálogo ($12) no lo pasa al crecer su ámbito (hoy, % de la cuenta sin tope)', () => {
    const conTope = nuevoRepartoDirigido(10, { a: 10 }, { espejo: false, ambito: { productos: [], categorias: ['c1'] }, tope: 12 })
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('a2', 100, 'pa2', 'c1')], [pct('cat', 10, conTope, 10)])
    expect(res.montosRederivados.get('cat')).toBe(12)
  })
  it('🔴 antes/después: un 2×1 al 100 % (DIRIGIDA sin ámbito) se congela en $50; hoy se volvía 100 % de la cuenta ($150)', () => {
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')],
      [pct('bogo', 100, nuevoRepartoDirigido(50, { b: 50 }, { espejo: false }), 50)],
    )
    expect(res.montosRederivados.has('bogo')).toBe(false)
    expect(res.descuento).toBe(50)
  })
  // Control de regresión (Codex r1 P2, ruling del tope): un tope de 0 NO es «sin tope»; el recálculo ya lo respeta.
  it('control — un tope de 0 en el reparto topa el recálculo en $0', () => {
    const res = importesDeLasFilas(
      [rp('a', 150, 'pa', 'c1')],
      [pct('cta', 10, nuevoRepartoDeCuenta({ conPromociones: false, tope: 0 }), 0)],
    )
    expect(res.montosRederivados.get('cta')).toBe(0)
    expect(nuevoRepartoDeCuenta({ conPromociones: true, tope: 0 }).tope).toBe(0)
  })
  it('fijo, con appliedToItemIds o con valor 0: su importe de hoy', () => {
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1')],
      [fila('fijo', 7, null), { ...pct('esp', 10, null, 3), appliedToItemIds: ['a'] }, pct('cero', 0, null, 4)],
    )
    expect(res.montosRederivados.size).toBe(0)
    expect(res.descuento).toBe(14)
  })
})

describe('R8 — el % ya no se calcula sobre lo regalado (founder, 2-oct)', () => {
  const pct = (id: string, value: number, reparto: unknown, amount: number) => fila(id, amount, reparto, { type: 'PERCENTAGE', value })
  const cortesia = (id: string, total: number, categoryId = 'c1') =>
    rp(id, total, `p-${id}`, categoryId, { discountAmount: total, isCortesia: true })
  it('estaRegalado: cortesía, o descuento propio que cubre todo; uno parcial no', () => {
    expect(estaRegalado(cortesia('c', 50))).toBe(true)
    expect(estaRegalado(rp('x', 50, 'px', 'c1', { discountAmount: 50 }))).toBe(true)
    expect(estaRegalado(rp('y', 50, 'py', 'c1', { discountAmount: 10 }))).toBe(false)
    expect(estaRegalado(rp('z', 0, null, null))).toBe(false)
  })
  it('🔴 antes/después: el % de cuenta no cuenta una cortesía de la terminal (10 % de $100 = $10; hoy $15)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), cortesia('c', 50)], [pct('cta', 10, null, 10)])
    expect(res.montosRederivados.get('cta')).toBe(10)
  })
  it('🔴 antes/después: tampoco el % de categoría ($10; hoy $15)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), cortesia('c', 50)], [pct('cat', 10, deCategoria(10, { a: 10 }), 10)])
    expect(res.montosRederivados.get('cat')).toBe(10)
  })
  it('🔴 hz:feb65e93:D1 antes/después: un artículo con descuento PARCIAL entra a la base con lo que le queda (10 % de $90 + $50 = $14; hoy $15)', () => {
    const res = importesDeLasFilas(
      [rp('a', 100, 'pa', 'c1', { discountAmount: 10 }), rp('b', 50, 'pb', 'c1')],
      [pct('cta', 10, nuevoRepartoDeCuenta({ conPromociones: false }), 15)],
    )
    expect(res.montosRederivados.get('cta')).toBe(14)
  })
  it('control — una fila de cuenta de ANTES (sin reparto) conserva su base: el descuento parcial no sale, $15', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1', { discountAmount: 10 }), rp('b', 50, 'pb', 'c1')], [pct('cta', 10, null, 15)])
    expect(res.montosRederivados.get('cta')).toBe(15)
  })
})

describe('🔴 hz:feb65e93:D1 — un % de TODA la cuenta va sobre lo ya rebajado de cada producto (founder: D6 27-oct, 6-dic)', () => {
  const pct = (id: string, value: number, amount: number, s: number, reparto: unknown = nuevoRepartoDeCuenta({ conPromociones: false })) =>
    fila(id, amount, reparto, { type: 'PERCENTAGE', value, createdAt: t(s) })
  const pizza = rp('pz', 189, 'ppz', 'c1')
  const cafe = rp('cf', 30, 'pcf', 'c2')
  const ochentaDeLaPizza = (amount: number, s: number) =>
    pct(
      'art',
      80,
      amount,
      s,
      nuevoRepartoDirigido(amount, { pz: amount }, { espejo: false, ambito: { productos: ['ppz'], categorias: [] } }),
    )

  it('🔴 antes/después: pizza al 80 % y luego 50 % de la cuenta ⇒ −$33.90 y la cuenta cobra $33.90 (hoy −$67.80 y $0)', () => {
    const res = importesDeLasFilas([pizza, cafe], [ochentaDeLaPizza(151.2, 1), pct('cta', 50, 67.8, 2)])
    expect(res.montosRederivados.get('art')).toBe(151.2)
    expect(res.montosRederivados.get('cta')).toBe(33.9)
    expect(res.descuento).toBe(185.1)
  })
  it('🔴 en el otro orden (primero el 50 %, luego el 80 % de la pizza) da lo mismo: −$33.90 (hoy el 80 % se recortaba a $109.50)', () => {
    const res = importesDeLasFilas([pizza, cafe], [pct('cta', 50, 109.5, 1), ochentaDeLaPizza(109.5, 2)])
    expect(res.montosRederivados.get('art')).toBe(151.2)
    expect(res.montosRederivados.get('cta')).toBe(33.9)
    expect(res.descuento).toBe(185.1)
  })
  it('🔴 el reparto final cuadra: la pizza guarda $151.20 + su parte del 50 %, el café la suya, y nada queda sin lugar', () => {
    const filas = [ochentaDeLaPizza(151.2, 1), pct('cta', 50, 67.8, 2)]
    const res = importesDeLasFilas([pizza, cafe], filas)
    const m = repartosDeLaOrden(
      [pizza, cafe],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'art')).toEqual({ pz: 15120 })
    expect(renglonesDe(m, 'cta')).toEqual({ cf: 1500, pz: 1890 })
  })
  it('🔴 un 2×1 (dirigido fijo) también sale de la base: 10 % de $100 = $10 (hoy $15)', () => {
    const bogo = fila('bogo', 50, nuevoRepartoDirigido(50, { b: 50 }, { espejo: false }), {
      type: 'PERCENTAGE',
      value: 100,
      createdAt: t(1),
    })
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [bogo, pct('cta', 10, 15, 2)])
    expect(res.montosRederivados.get('cta')).toBe(10)
  })
  it('🔴 un fijo dirigido a un producto también: $30 menos a A ⇒ 10 % de $70 + $50 = $12 (hoy $15)', () => {
    const fijo = fila('fx', 30, nuevoRepartoDirigido(30, { a: 30 }, { espejo: false }), { createdAt: t(1) })
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [fijo, pct('cta', 10, 15, 2)])
    expect(res.montosRederivados.get('cta')).toBe(12)
  })
  it('control — un FIJO de cuenta no cambia la base del %: 10 % de $150 = $15', () => {
    const fijoDeCuenta = fila('fc', 20, nuevoRepartoDeCuenta({ conPromociones: false }), { createdAt: t(1) })
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [fijoDeCuenta, pct('cta', 10, 15, 2)])
    expect(res.montosRederivados.get('cta')).toBe(15)
    expect(res.descuento).toBe(35)
  })
  // Dirección del founder (9-dic, «lo que recomiendes»): los % de cuenta van EN CASCADA, como Square (visto en el iPad del Alien).
  it('🔴 cascada: 10 % y luego 20 % de la cuenta sobre $150 ⇒ $15 y $27 (el 20 % sobre los $135 que quedan), cobra $108 (antes $105)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [pct('c1', 10, 15, 1), pct('c2', 20, 30, 2)])
    expect([res.montosRederivados.get('c1'), res.montosRederivados.get('c2'), res.descuento]).toEqual([15, 27, 42])
  })
  it('🔴 cascada: en el otro orden (20 % y luego 10 %) cobra lo mismo, $108: $30 y $12', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [pct('c2', 20, 30, 1), pct('c1', 10, 15, 2)])
    expect([res.montosRederivados.get('c2'), res.montosRederivados.get('c1'), res.descuento]).toEqual([30, 12, 42])
  })
  it('🔴 cascada: 90 % y 50 % de la cuenta sobre $150 ⇒ $135 y $7.50, cobra $7.50 y nunca pasa del 100 %', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')], [pct('n', 90, 135, 1), pct('m', 50, 75, 2)])
    expect([res.montosRederivados.get('n'), res.montosRederivados.get('m'), res.descuento]).toEqual([135, 7.5, 142.5])
  })
  it('🔴 cascada: con 90 % + 50 %, agregar $10 fijos a un producto BAJA la cuenta ($7.50 → $7.00), nunca la sube', () => {
    const renglones = [rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')]
    const fijo = fila('fx', 10, nuevoRepartoDirigido(10, { a: 10 }, { espejo: false }), { createdAt: t(3) })
    const res = importesDeLasFilas(renglones, [pct('n', 90, 135, 1), pct('m', 50, 7.5, 2), fijo])
    expect([res.montosRederivados.get('n'), res.montosRederivados.get('m'), res.descuento]).toEqual([126, 7, 143])
  })
  it('🔴 cascada: el reparto de los dos % cuadra con su importe (cada uno coloca exactamente lo que guarda)', () => {
    const renglones = [rp('a', 100, 'pa', 'c1'), rp('b', 50, 'pb', 'c1')]
    const filas = [pct('c1', 10, 15, 1), pct('c2', 20, 30, 2)]
    const res = importesDeLasFilas(renglones, filas)
    const m = repartosDeLaOrden(
      renglones,
      filas.map(f => ({ ...f, amount: res.montosRederivados.get(f.id)! })),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(Object.values(renglonesDe(m, 'c1') ?? {}).reduce((x, c) => x + c, 0)).toBe(1500)
    expect(Object.values(renglonesDe(m, 'c2') ?? {}).reduce((x, c) => x + c, 0)).toBe(2700)
  })
  // hz:39c8d06e:D4: el premio de sellos en % se guarda FIJO en pesos, pero nació de un % de la cuenta: entra a la cascada como los demás.
  describe('🔴 D4 (hz:39c8d06e): el premio de sellos en % (fijo que nació de un %) entra a la cascada', () => {
    const premio = (amount: number, s: number, o: { marca?: boolean } = {}) =>
      fila('premio', amount, nuevoRepartoDeCuenta({ conPromociones: true, naceDePorcentaje: o.marca ?? true }), { createdAt: t(s) })
    const a100 = rp('a', 100, 'pa', 'c1')
    const combo = rp('k', 100, 'pk', 'c1', { orderPromotionId: 'op' })

    it('🔴 la ficha: $100, premio del 20 % y luego 50 % de la cuenta ⇒ $20 y $40, cobra $40 (antes $50 y cobraba $30)', () => {
      const res = importesDeLasFilas([a100], [premio(20, 1), pct('cta', 50, 50, 2)])
      expect([res.montosRederivados.get('cta'), res.descuento]).toEqual([40, 60])
      expect(res.montosRederivados.has('premio')).toBe(false) // el importe del premio no se re-deriva
    })
    it('en el otro orden (50 % y luego el premio: 20 % de los $50 que quedan) cobra lo mismo, $40, y el 50 % no se mueve', () => {
      const res = importesDeLasFilas([a100], [pct('cta', 50, 50, 1), premio(10, 2)])
      expect([res.montosRederivados.get('cta'), res.descuento]).toEqual([50, 60])
    })
    it('🔴 con un combo sólo cuenta la parte del premio que cayó fuera de él: $40 de premio ($20 y $20) y 50 % ⇒ $40, cobra $120 (antes $110)', () => {
      const res = importesDeLasFilas([a100, combo], [premio(40, 1), pct('cta', 50, 50, 2)])
      expect([res.montosRederivados.get('cta'), res.descuento]).toEqual([40, 80])
    })
    it('🔴 en medio de dos %: 10 %, premio y 50 % sobre $100 ⇒ $10, $18 y $36, cobra $36', () => {
      const res = importesDeLasFilas([a100], [pct('c1', 10, 10, 1), premio(18, 2), pct('c2', 50, 50, 3)])
      expect([res.montosRederivados.get('c1'), res.montosRederivados.get('c2'), res.descuento]).toEqual([10, 36, 64])
    })
    it('🔴 el reparto del % cuadra con su importe', () => {
      const filas = [premio(40, 1), pct('cta', 50, 50, 2)]
      const res = importesDeLasFilas([a100, combo], filas)
      const m = repartosDeLaOrden(
        [a100, combo],
        filas.map(f => ({ ...f, amount: res.montosRederivados.get(f.id) ?? f.amount })),
        { rederivadas: new Set(res.montosRederivados.keys()) },
      )
      expect(renglonesDe(m, 'cta')).toEqual({ a: 4000 })
      expect(renglonesDe(m, 'premio')).toEqual({ a: 2000, k: 2000 })
      expect(m.get('premio')?.naceDePorcentaje).toBe(true) // la marca sobrevive a cada re-reparto
    })
    it('control — sin la marca (premio en pesos, o uno canjeado antes de publicar) el 50 % sigue sobre toda la base: $50', () => {
      const res = importesDeLasFilas([a100], [premio(20, 1, { marca: false }), pct('cta', 50, 50, 2)])
      expect([res.montosRederivados.get('cta'), res.descuento]).toEqual([50, 70])
    })
    it('control — un % de cuenta de ANTES (sin la marca de D1) conserva su base aunque haya premio: $50', () => {
      const viejo = pct('cta', 50, 50, 2, { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, renglones: {} })
      expect(importesDeLasFilas([a100], [premio(20, 1), viejo]).montosRederivados.get('cta')).toBe(50)
    })
    it('leerReparto la conserva en una fila de CUENTA, la ignora (sin invalidar) en una DIRIGIDA o mal formada, y mismoReparto la distingue', () => {
      const conMarca = nuevoRepartoDeCuenta({ conPromociones: true, naceDePorcentaje: true })
      expect(leerReparto(JSON.parse(JSON.stringify(conMarca)))?.naceDePorcentaje).toBe(true)
      expect(mismoReparto(conMarca, nuevoRepartoDeCuenta({ conPromociones: true }))).toBe(false)
      const dirigida = leerReparto({ ...nuevoRepartoDirigido(10, { a: 10 }, { espejo: false }), naceDePorcentaje: true })
      expect(dirigida).not.toBeNull()
      expect(dirigida).not.toHaveProperty('naceDePorcentaje')
      const malFormada = leerReparto({ ...conMarca, naceDePorcentaje: 'si' })
      expect(malFormada).not.toBeNull()
      expect(malFormada).not.toHaveProperty('naceDePorcentaje')
    })
  })
  it('control — el tope del catálogo (R6) sigue mandando sobre la base nueva: 50 % con tope de $20 ⇒ $20', () => {
    const conTope = pct('cta', 50, 20, 2, nuevoRepartoDeCuenta({ conPromociones: false, tope: 20 }))
    const res = importesDeLasFilas([pizza, cafe], [ochentaDeLaPizza(151.2, 1), conTope])
    expect(res.montosRederivados.get('cta')).toBe(20)
  })

  // Codex r1 #1: una cuenta abierta al publicar trae filas de cuenta calculadas con la base de antes. Si el siguiente recálculo las
  // pasara a la base nueva, agregarle OTRO descuento subiría lo que debe ($50 → $60). La fila de antes conserva su base.
  const deAntes = { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, renglones: {} }
  const a = rp('a', 100, 'pa', 'c1')
  const b = rp('b', 100, 'pb', 'c1')
  const mitadDeA = (s: number) =>
    pct('art', 50, 50, s, nuevoRepartoDirigido(50, { a: 50 }, { espejo: false, ambito: { productos: ['pa'], categorias: [] } }))
  it('🔴 Codex r1 #1: la fila de cuenta de ANTES de publicar (sin la marca) conserva su base: 50 % de $200 = $100, la cuenta sigue en $50', () => {
    const res = importesDeLasFilas([a, b], [mitadDeA(1), pct('viejo', 50, 100, 2, deAntes)])
    expect(res.montosRederivados.get('viejo')).toBe(100)
    expect(res.descuento).toBe(150)
  })
  it('🔴 Codex r1 #1: y agregarle un 10 % nuevo la BAJA: el nuevo va en cascada sobre lo que queda ($5) y lo de antes no se mueve ⇒ debe $45, no $60', () => {
    const res = importesDeLasFilas([a, b], [mitadDeA(1), pct('viejo', 50, 100, 2, deAntes), pct('nuevo', 10, 15, 3)])
    expect(res.montosRederivados.get('viejo')).toBe(100)
    expect(res.montosRederivados.get('nuevo')).toBe(5)
    expect(res.descuento).toBe(155)
  })
  it('🔴 Codex r1 #2: dos 70 % de cuenta con un combo, en cascada ($70 + $21), y un 50 % al producto no sube lo que se debe', () => {
    const normal = rp('n', 100, 'pn', 'c1')
    const combo = rp('k', 100, 'pk', 'c1', { orderPromotionId: 'op' })
    const antes = importesDeLasFilas([normal, combo], [pct('s1', 70, 70, 1), pct('s2', 70, 70, 2)])
    expect([antes.montosRederivados.get('s1'), antes.montosRederivados.get('s2'), antes.descuento]).toEqual([70, 21, 91])
    const mitadDeN = pct(
      'art',
      50,
      50,
      3,
      nuevoRepartoDirigido(50, { n: 50 }, { espejo: false, ambito: { productos: ['pn'], categorias: [] } }),
    )
    const despues = importesDeLasFilas([normal, combo], [pct('s1', 70, 70, 1), pct('s2', 70, 30, 2), mitadDeN])
    expect([despues.montosRederivados.get('s1'), despues.montosRederivados.get('s2'), despues.descuento]).toEqual([35, 10.5, 95.5])
  })

  // Codex r2 #1 y #2: el tope de los % nuevos es lo que de verdad les cabe en SUS destinos al repartirse (el combo cuenta para un cupón
  // «con promociones»; la fila de antes ocupa su lugar), no una bolsa aparte que no ve ni lo uno ni lo otro.
  const colocado = (renglones: RenglonParaReparto[], filas: FilaParaReparto[], id: string) => {
    const res = importesDeLasFilas(renglones, filas)
    const m = repartosDeLaOrden(
      renglones,
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    return Object.values(renglonesDe(m, id) ?? {}).reduce((s, c) => s + c, 0)
  }
  it('🔴 Codex r2 #1: 90 % de cuenta + cupón 50 % con un combo: con la regla de la ronda (D5) el cupón va fuera del combo y, en cascada, guarda $5; una rebaja fija de $10 BAJA la cuenta, nunca la sube', () => {
    // Lo que el cupón guarda AL APLICARSE (sobre la cabecera, con el combo) lo corrige su escritor (hz:6d7988af:D2, PR del cupón en Mesas).
    const normal = rp('n', 100, 'pn', 'c1')
    const combo = rp('k', 100, 'pk', 'c1', { orderPromotionId: 'op' })
    const filas = [pct('s1', 90, 90, 1), pct('cupon', 50, 55, 2, nuevoRepartoDeCuenta({ conPromociones: true }))]
    const res = importesDeLasFilas([normal, combo], filas)
    expect([res.montosRederivados.get('s1'), res.montosRederivados.get('cupon'), res.descuento]).toEqual([90, 5, 95])
    expect(colocado([normal, combo], filas, 'cupon')).toBe(500) // y cuadra con su reparto
    const conFijo = importesDeLasFilas(
      [normal, combo],
      [...filas, fila('fx', 10, nuevoRepartoDeCuenta({ conPromociones: true }), { createdAt: t(3) })],
    )
    expect(conFijo.descuento).toBe(105)
  })
  it('🔴 Codex r2 #2: un 70 % de ANTES ocupa su lugar: el 20 % nuevo va en cascada sobre lo que queda ($6; con $15 al producto, $3) y el reparto cuadra con la cuenta', () => {
    const normal = rp('n', 100, 'pn', 'c1')
    const combo = rp('k', 100, 'pk', 'c1', { orderPromotionId: 'op' })
    const viejo = pct('viejo', 70, 70, 1, deAntes)
    const sinDirigido = importesDeLasFilas([normal, combo], [viejo, pct('nuevo', 20, 20, 2)])
    expect([sinDirigido.montosRederivados.get('nuevo'), sinDirigido.descuento]).toEqual([6, 76])
    const quinceDeN = fila('fx', 15, nuevoRepartoDirigido(15, { n: 15 }, { espejo: false }), { createdAt: t(3) })
    const filas = [viejo, pct('nuevo', 20, 20, 2), quinceDeN]
    const res = importesDeLasFilas([normal, combo], filas)
    expect([res.montosRederivados.get('viejo'), res.montosRederivados.get('nuevo'), res.descuento]).toEqual([70, 3, 88])
    expect(colocado([normal, combo], filas, 'nuevo')).toBe(300)
  })
  it('🔴 la marca viaja: la fila nueva nace marcada, el recálculo la conserva y a la de antes no se la pone', () => {
    expect(nuevoRepartoDeCuenta({ conPromociones: true }).sobreLoRebajado).toBe(true)
    expect(nuevoRepartoDeCuenta({ conPromociones: true, sobreLoRebajado: false }).sobreLoRebajado).toBeUndefined()
    expect(leerReparto(nuevoRepartoDeCuenta({ conPromociones: true }))?.sobreLoRebajado).toBe(true)
    expect(leerReparto(deAntes)?.sobreLoRebajado).toBeUndefined()
    expect(leerReparto({ ...deAntes, sobreLoRebajado: 'si' })).toBeNull()
    expect(mismoReparto(leerReparto(deAntes), leerReparto({ ...deAntes, sobreLoRebajado: true }))).toBe(false)
    const filas = [mitadDeA(1), pct('viejo', 50, 100, 2, deAntes), pct('nuevo', 10, 15, 3)]
    const m = repartosDeLaOrden([a, b], filas, { rederivadas: new Set(['art', 'viejo', 'nuevo']) })
    expect(m.get('viejo')?.sobreLoRebajado).toBeUndefined()
    expect(m.get('nuevo')?.sobreLoRebajado).toBe(true)
  })
})

describe('🔴 D1 (hz:6d7988af) — la base de un % tampoco cuenta la pieza que regaló un premio de sellos', () => {
  const pct = (id: string, value: number, amount: number, s: number, reparto: unknown = nuevoRepartoDeCuenta({ conPromociones: true })) =>
    fila(id, amount, reparto, { type: 'PERCENTAGE', value, createdAt: t(s) })
  const premio = (id: string, amount: number, renglon: string, s: number) =>
    fila(id, amount, nuevoRepartoDirigido(amount, { [renglon]: amount }, { espejo: false, regalo: true }), { createdAt: t(s) })
  const platillo = rp('a', 100, 'pa', 'c1')
  const otro = rp('b', 100, 'pb', 'c1')

  it('🔴 antes/después: platillo regalado $100 + otro $100 + 10 % de cuenta ⇒ $10 (hoy $20)', () => {
    const filas = [premio('premio', 100, 'a', 1), pct('cta', 10, 20, 2)]
    const res = importesDeLasFilas([platillo, otro], filas)
    expect(res.montosRederivados.get('cta')).toBe(10)
    expect(res.descuento).toBe(110)
  })
  it('🔴 el % dado ANTES del premio se recalcula a la baja: también $10', () => {
    const res = importesDeLasFilas([platillo, otro], [pct('cta', 10, 20, 1), premio('premio', 100, 'a', 2)])
    expect(res.montosRederivados.get('cta')).toBe(10)
    expect(res.descuento).toBe(110)
  })
  it('🔴 con un combo: el platillo regalado y el combo fuera ⇒ $0 (hoy $10 que no cabían en ningún renglón)', () => {
    const combo = { ...rp('k', 100, 'pk', 'c1'), orderPromotionId: 'promo-1' }
    const filas = [premio('premio', 100, 'a', 1), pct('cta', 10, 10, 2)]
    const res = importesDeLasFilas([platillo, combo], filas)
    expect(res.montosRederivados.get('cta')).toBe(0)
    const m = repartosDeLaOrden(
      [platillo, combo],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'premio')).toEqual({ a: 10000 })
    expect(renglonesDe(m, 'cta')).toEqual({})
  })
  it('🔴 dos piezas en un renglón y el premio regala una: sale UNA de la base ($200 + $100 ⇒ 10 % de $200 = $20; hoy $30)', () => {
    const dos = rp('a', 200, 'pa', 'c1', { quantity: 2 })
    const res = importesDeLasFilas([dos, otro], [premio('premio', 100, 'a', 1), pct('cta', 10, 30, 2)])
    expect(res.montosRederivados.get('cta')).toBe(20)
  })
  it('🔴 también el % de categoría (dentro de su ámbito): $10, hoy $20', () => {
    const cat = pct(
      'cat',
      10,
      20,
      2,
      nuevoRepartoDirigido(20, { a: 100, b: 100 }, { espejo: false, ambito: { productos: [], categorias: ['c1'] } }),
    )
    const res = importesDeLasFilas([platillo, otro], [premio('premio', 100, 'a', 1), cat])
    expect(res.montosRederivados.get('cat')).toBe(10)
  })
  it('Codex r1 #2: descuento propio parcial de $10 + premio por lo que queda ($90) ⇒ el renglón ya no cobra: sale entero, 10 % de $100 = $10', () => {
    const conPropio = rp('a', 100, 'pa', 'c1', { discountAmount: 10 })
    const res = importesDeLasFilas([conPropio, otro], [premio('premio', 90, 'a', 1), pct('cta', 10, 20, 2)])
    expect(res.montosRederivados.get('cta')).toBe(10)
  })
  it('🔴 hz:feb65e93:D1 antes/después: descuento propio de $10 + premio de $50 (el renglón todavía cobra $40): 10 % de $40 + $100 = $14 (hoy $15)', () => {
    const conPropio = rp('a', 100, 'pa', 'c1', { discountAmount: 10 })
    const res = importesDeLasFilas([conPropio, otro], [premio('premio', 50, 'a', 1), pct('cta', 10, 20, 2)])
    expect(res.montosRederivados.get('cta')).toBe(14)
  })
  it('lo que el reparto guardado dice de más que el renglón se topa a su total (base nunca negativa)', () => {
    const res = importesDeLasFilas([rp('a', 50, 'pa', 'c1'), otro], [premio('premio', 100, 'a', 1), pct('cta', 10, 15, 2)])
    expect(res.montosRederivados.get('cta')).toBe(10)
  })
  it('🔴 hz:feb65e93:D1 antes/después: una DIRIGIDA sin la marca (2×1 del catálogo) también sale de la base del % de cuenta: $10 (hoy $20, R10)', () => {
    const dosPorUno = fila('2x1', 100, nuevoRepartoDirigido(100, { a: 100 }, { espejo: false }), { discountId: 'd2x1', createdAt: t(1) })
    const res = importesDeLasFilas([platillo, otro], [dosPorUno, pct('cta', 10, 20, 2)])
    expect(res.montosRederivados.get('cta')).toBe(10)
  })
  it('control — sin premio, el 10 % de $200 sigue en $20', () => {
    expect(importesDeLasFilas([platillo, otro], [pct('cta', 10, 20, 1)]).montosRederivados.get('cta')).toBe(20)
  })

  it('la marca: nuevoRepartoDirigido la pone sólo si se pide; leerReparto la conserva; mismoReparto la distingue', () => {
    const marcado = nuevoRepartoDirigido(100, { a: 100 }, { espejo: false, regalo: true })
    const sinMarca = nuevoRepartoDirigido(100, { a: 100 }, { espejo: false })
    expect(marcado).toEqual({ ...sinMarca, regalo: true })
    expect(sinMarca).not.toHaveProperty('regalo')
    expect(leerReparto(marcado)).toEqual(marcado)
    expect(leerReparto({ ...marcado, regalo: 'sí' })).toBeNull()
    expect(mismoReparto(marcado, sinMarca)).toBe(false)
    expect(mismoReparto(marcado, { ...marcado })).toBe(true)
  })
  it('el reparto canónico y el recorte de B2c conservan la marca', () => {
    const filas = [premio('premio', 100, 'a', 1)]
    expect(repartosDeLaOrden([platillo, otro], filas).get('premio')).toMatchObject({ regalo: true })
    const dosDestinos = fila('p2', 100, { ...nuevoRepartoDirigido(100, { a: 50, b: 50 }, { espejo: false, regalo: true }) })
    const recorte = recorteDeFila(dosDestinos, [{ id: 'b', discountAmount: 0 }])
    expect(recorte.accion === 'RECORTAR' && recorte.reparto).toEqual(expect.objectContaining({ regalo: true, renglones: { a: 5000 } }))
  })
  it('🔴 Codex r2 #7 (dirección A): con la cuenta llena, un % de categoría cuyo único renglón que queda regaló el premio se recorta a $0 y NO se retira (vuelve al devolver el premio)', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    // Así lo deja la sincronización: todos sus destinos, en 0 el que no tuvo lugar (A, lleno por el premio).
    const repartoCat = { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { a: 0, b: 500 }, ambito }
    const cat = fila('cat', 5, repartoCat, { type: 'PERCENTAGE', value: 10, createdAt: t(2) })
    const vivos = [platillo, otro]
    const filas = [
      premio('premio', 100, 'a', 1),
      cat,
      fila('fijo', 95, nuevoRepartoDeCuenta({ conPromociones: true }), { createdAt: t(3) }),
    ]
    const contexto = { vivos, cuentaLlena: cuentaLlena(vivos, filas) }
    expect(contexto.cuentaLlena).toBe(true)
    // Sale B: sólo queda A, que el premio regala. El renglón sigue valiendo (el premio es una fila que se puede devolver, no una
    // cortesía del renglón): el % sobrevive en $0 y el recálculo lo vuelve a derivar si el premio regresa (decisión (ii) del founder).
    // En 7975fe310 se retiraba y al devolver el premio el % ya no volvía.
    expect(recorteDeFila(cat, [{ id: 'b', discountAmount: 0 }], contexto).accion).toBe('RECORTAR')
  })

  it('🔴 Codex r2 #1 (dirección A): el premio se sirve ANTES que un % de categoría más viejo que se re-deriva: toma su pieza entera y nada queda sin destino', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const cat = pct('cat', 10, 10, 1, nuevoRepartoDirigido(10, { a: 100, b: 100 }, { espejo: false, ambito }))
    const filas = [cat, premio('premio', 100, 'a', 2)]
    const res = importesDeLasFilas([platillo, otro], filas)
    expect(res.montosRederivados.get('cat')).toBe(10)
    const m = repartosDeLaOrden(
      [platillo, otro],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    // En 7975fe310 el % (más viejo) tomaba $5 del platillo primero y al premio le quedaban $95 de sus $100.
    expect(renglonesDe(m, 'premio')).toEqual({ a: 10000 })
    expect(renglonesDe(m, 'cat')).toEqual({ a: 0, b: 1000 })
  })

  it('🔴 Codex r2 #5 (dirección A): un fijo de catálogo de $10 dirigido al platillo + el premio por lo que queda ($90): el platillo sale ENTERO de la base del 10 %', () => {
    const fijo = fila('fijo', 10, nuevoRepartoDirigido(10, { a: 10 }, { espejo: false }), { discountId: 'cat-10', createdAt: t(1) })
    const filas = [fijo, premio('premio', 90, 'a', 2), pct('cta', 10, 20, 3)]
    const res = importesDeLasFilas([platillo, otro], filas)
    // En 7975fe310 sólo salían los $90 del premio: el 10 % contaba $10 del platillo ($11) y ese peso no cabía en ningún lado.
    expect(res.montosRederivados.get('cta')).toBe(10)
    const m = repartosDeLaOrden(
      [platillo, otro],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'premio')).toEqual({ a: 9000 })
    expect(renglonesDe(m, 'fijo')).toEqual({ a: 1000 })
    expect(Object.values(renglonesDe(m, 'cta') ?? {}).reduce((x, y) => x + y, 0)).toBe(1000)
  })

  it('🔴 Codex r3 #1: fijo $95 + 10 % de categoría + premio en dos cafés de $100 ⇒ el 10 % guarda los $5 que caben (no $10) y el reparto queda completo', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const cafes = rp('c', 200, 'pc', 'c1')
    const pan = rp('p', 100, 'pp', 'c2')
    const jugo = rp('j', 100, 'pj', 'c3')
    const fijo = fila('fijo', 95, nuevoRepartoDirigido(95, { c: 95 }, { espejo: false }), { discountId: 'cat-95', createdAt: t(1) })
    const cat = pct('cat', 10, 20, 2, nuevoRepartoDirigido(20, { c: 200 }, { espejo: false, ambito }))
    const filas = [fijo, cat, premio('premio', 100, 'c', 3)]
    const res = importesDeLasFilas([cafes, pan, jugo], filas)
    // En fd5294730 el 10 % re-derivaba $10 sobre los $100 que el premio deja, pero en los cafés sólo quedaban $5: la cuenta cobraba $195.
    expect(res.montosRederivados.get('cat')).toBe(5)
    expect(res.descuento).toBe(200)
    const m = repartosDeLaOrden(
      [cafes, pan, jugo],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'premio')).toEqual({ c: 10000 })
    expect(renglonesDe(m, 'fijo')).toEqual({ c: 9500 })
    expect(renglonesDe(m, 'cat')).toEqual({ c: 500 })
  })
  it('🔴 Codex r4 #3: el 10 % ANTES del fijo $95 y luego el premio ⇒ el fijo se queda sus $95 y el 10 % los $5 que caben (no $195)', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const cafes = rp('c', 200, 'pc', 'c1')
    const pan = rp('p', 100, 'pp', 'c2')
    const jugo = rp('j', 100, 'pj', 'c3')
    const cat = pct('cat', 10, 20, 1, nuevoRepartoDirigido(20, { c: 200 }, { espejo: false, ambito }))
    const fijo = fila('fijo', 95, nuevoRepartoDirigido(95, { c: 95 }, { espejo: false }), { discountId: 'cat-95', createdAt: t(2) })
    const filas = [cat, fijo, premio('premio', 100, 'c', 3)]
    const res = importesDeLasFilas([cafes, pan, jugo], filas)
    // En 6d78728df el 10 % (más viejo) se servía antes que el fijo y guardaba $10: al fijo le cabían $90 y la cuenta restaba sus $95.
    expect(res.montosRederivados.get('cat')).toBe(5)
    expect(res.descuento).toBe(200)
    const m = repartosDeLaOrden(
      [cafes, pan, jugo],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'premio')).toEqual({ c: 10000 })
    expect(renglonesDe(m, 'fijo')).toEqual({ c: 9500 })
    expect(renglonesDe(m, 'cat')).toEqual({ c: 500 })
  })
  it('control — sin premio, el orden de siempre: el 10 % y el fijo por fecha, sin tope', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const cafes = rp('c', 200, 'pc', 'c1')
    const cat = pct('cat', 10, 20, 1, nuevoRepartoDirigido(20, { c: 200 }, { espejo: false, ambito }))
    const fijo = fila('fijo', 95, nuevoRepartoDirigido(95, { c: 95 }, { espejo: false }), { discountId: 'cat-95', createdAt: t(2) })
    const res = importesDeLasFilas([cafes, rp('p', 100, 'pp', 'c2')], [cat, fijo])
    expect(res.montosRederivados.get('cat')).toBe(20)
    expect(res.descuento).toBe(115)
  })
  it('control — sin el fijo, el 10 % de categoría cabe entero: $10', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const cafes = rp('c', 200, 'pc', 'c1')
    const cat = pct('cat', 10, 20, 2, nuevoRepartoDirigido(20, { c: 200 }, { espejo: false, ambito }))
    expect(importesDeLasFilas([cafes, rp('p', 100, 'pp', 'c2')], [cat, premio('premio', 100, 'c', 3)]).montosRederivados.get('cat')).toBe(
      10,
    )
  })

  it('regaladoPorRenglon sin premio en la cuenta = sólo R8 (lo de siempre)', () => {
    const cortesia = rp('k', 50, 'pk', 'c1', { isCortesia: true })
    expect(regaladoPorRenglon([platillo, cortesia], [pct('cta', 10, 5, 1)])).toEqual(new Map([['k', 5000]]))
  })
})

describe('🔴 W7 A1 — Σ de las filas nunca pasa de la cuenta: el % re-derivado se topa a lo que queda', () => {
  const pct = (id: string, value: number, amount: number, s: number) =>
    fila(id, amount, nuevoRepartoDeCuenta({ conPromociones: true }), { type: 'PERCENTAGE', value, createdAt: t(s) })
  const fijo = (id: string, amount: number, s: number) =>
    fila(id, amount, nuevoRepartoDeCuenta({ conPromociones: true }), { createdAt: t(s) })
  const premio = (id: string, amount: number, renglon: string, s: number) =>
    fila(id, amount, nuevoRepartoDirigido(amount, { [renglon]: amount }, { espejo: false }), { createdAt: t(s) })
  const hamburguesa = rp('h', 129, 'ph', 'c1')
  const cafe = rp('c', 30, 'pc', 'c1')
  const suma = (filas: Array<{ id: string; amount: number }>, m: Map<string, number>) =>
    filas.reduce((s, f) => s + aCentavos(m.get(f.id) ?? f.amount), 0)

  it('🔴 folio W2UJM: asignado $15 + cupón 10 % + premio $129 sobre $159 ⇒ Σ nunca pasa de la cuenta; desde hz:feb65e93:D1 el cupón va sobre el café que queda: $3 (W7 A1 lo dejaba en $15.00; antes $15.90, Σ $159.90)', () => {
    const filas = [fijo('asignado', 15, 1), pct('cupon', 10, 14.4, 2), premio('premio', 129, 'h', 3)]
    const res = importesDeLasFilas([hamburguesa, cafe], filas)
    expect(res.montosRederivados.get('cupon')).toBe(3)
    expect(res.descuento).toBe(147)
    expect(suma(filas, res.montosRederivados)).toBe(14700)
    // El reparto canónico coloca exactamente ese importe: la factura y la fila dicen lo mismo.
    const m = repartosDeLaOrden(
      [hamburguesa, cafe],
      filas.map(f => (res.montosRederivados.has(f.id) ? { ...f, amount: res.montosRederivados.get(f.id)! } : f)),
      { rederivadas: new Set(res.montosRederivados.keys()) },
    )
    expect(renglonesDe(m, 'premio')).toEqual({ h: 12900 })
    expect(renglonesDe(m, 'cupon')).toEqual({ c: 300 })
  })
  it('🔴 lo mismo con puntos en vez de premio: $15 + cupón + $129.60 de puntos ⇒ el cupón vuelve a $14.40 (hoy $15.90, Σ $160.50)', () => {
    const filas = [fijo('asignado', 15, 1), pct('cupon', 10, 14.4, 2), fijo('puntos', 129.6, 3)]
    const res = importesDeLasFilas([hamburguesa, cafe], filas)
    expect(res.montosRederivados.get('cupon')).toBe(14.4)
    expect(res.descuento).toBe(159)
  })
  it('con dos % re-derivados se topa primero el más reciente, y luego el anterior', () => {
    const renglones = [rp('a', 100, 'pa', 'c1')]
    const res = importesDeLasFilas(renglones, [pct('auto', 10, 10, 1), pct('cupon', 10, 9, 2), fijo('fijo', 85, 3)])
    expect(res.montosRederivados.get('cupon')).toBe(5)
    expect(res.montosRederivados.get('auto')).toBe(10)
    expect(res.descuento).toBe(100)
    const mas = importesDeLasFilas(renglones, [pct('auto', 10, 10, 1), pct('cupon', 10, 9, 2), fijo('fijo', 95, 3)])
    expect(mas.montosRederivados.get('cupon')).toBe(0)
    expect(mas.montosRederivados.get('auto')).toBe(5)
    expect(mas.descuento).toBe(100)
  })
  it('control — sin pasarse, el % re-deriva igual que hoy ($15 + $15.90 sobre $159)', () => {
    const res = importesDeLasFilas([hamburguesa, cafe], [fijo('asignado', 15, 1), pct('cupon', 10, 14.4, 2)])
    expect(res.montosRederivados.get('cupon')).toBe(15.9)
    expect(res.descuento).toBe(30.9)
  })
  it('control — justo en la cuenta no se toca nada (10 % = $10 + $90 fijo = $100)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1')], [pct('auto', 10, 10, 1), fijo('fijo', 90, 2)])
    expect(res.montosRederivados.get('auto')).toBe(10)
    expect(res.descuento).toBe(100)
  })
  it('control — lo fijo NO se toca aunque pase de la cuenta (lo topa el total al guardar, como hoy)', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1')], [fijo('fijo', 120, 1)])
    expect(res.montosRederivados.size).toBe(0)
    expect(res.descuento).toBe(120)
  })
})

describe('repartosDeLaOrden — el cálculo canónico', () => {
  it('🔴 Codex r1 #1: premio dirigido de $100 a A y cupón de $10 ⇒ A recibe $100 y el cupón cae entero en B', () => {
    const premio = fila('premio', 100, nuevoRepartoDirigido(100, { A: 100 }, { espejo: false }), { createdAt: t(2) })
    const cupon = fila('cupon', 10, nuevoRepartoDeCuenta({ conPromociones: true }), { createdAt: t(1) })
    const m = repartosDeLaOrden([r('A', 100), r('B', 100)], [cupon, premio])
    expect(renglonesDe(m, 'premio')).toEqual({ A: 10000 })
    expect(renglonesDe(m, 'cupon')).toEqual({ B: 1000 })
  })
  it('🔴 dirigido de $80 a A y cuenta de $100 ⇒ A nunca pasa de $100 (80 + 16.67)', () => {
    const m = repartosDeLaOrden(
      [r('A', 100), r('B', 100)],
      [
        fila('dir', 80, nuevoRepartoDirigido(80, { A: 80 }, { espejo: false })),
        fila('cta', 100, nuevoRepartoDeCuenta({ conPromociones: true })),
      ],
    )
    expect(renglonesDe(m, 'dir')).toEqual({ A: 8000 })
    expect(renglonesDe(m, 'cta')).toEqual({ A: 1667, B: 8333 })
  })
  it('🔴 promoción $100→$80 + cuenta de $10 (spec §11): exactamente $10, ninguna parte negativa', () => {
    const m = repartosDeLaOrden([r('n', 100), r('p', 80, 20, 'op')], [fila('cta', 10, nuevoRepartoDeCuenta({ conPromociones: true }))])
    expect(renglonesDe(m, 'cta')).toEqual({ n: 556, p: 444 })
  })
  it('una fila re-derivada por el recálculo toma su regla: sin la línea de promoción', () => {
    const m = repartosDeLaOrden([r('n', 100), r('p', 80, 20, 'op')], [fila('pct', 10, null, { type: 'PERCENTAGE', value: 10 })], {
      rederivadas: new Set(['pct']),
    })
    expect(m.get('pct')).toEqual({ v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: { n: 1000 } })
  })
  it('🔴 H17: 2 centavos entre 4 renglones iguales ⇒ suma 2, nadie negativo', () => {
    const m = repartosDeLaOrden(
      [r('a', 1), r('b', 1), r('c', 1), r('d', 1)],
      [fila('x', 0.02, nuevoRepartoDeCuenta({ conPromociones: true }))],
    )
    expect(Object.values(renglonesDe(m, 'x')!)).toEqual([1, 1])
  })
  it('la base guardada limita a quién le toca («Cobrar», motor con promociones)', () => {
    const m = repartosDeLaOrden(
      [r('a', 100), r('b', 100), r('z', 100)],
      [fila('x', 10, nuevoRepartoDeCuenta({ conPromociones: false, base: ['a', 'b'] }))],
    )
    expect(renglonesDe(m, 'x')).toEqual({ a: 500, b: 500 })
  })
  it('un dirigido que no cabe en un renglón se acomoda en sus otros renglones, nunca fuera de ellos', () => {
    const m = repartosDeLaOrden(
      [r('a', 100, 95), r('b', 100), r('z', 100)],
      [fila('cat', 20, nuevoRepartoDirigido(20, { a: 10, b: 10 }, { espejo: false }))],
    )
    expect(renglonesDe(m, 'cat')).toEqual({ a: 500, b: 1500 })
  })
  it('🔴 premio sobre una cortesía (capacidad 0): no se guarda un reparto imposible — su destino queda en 0 y la factura lo verá', () => {
    const m = repartosDeLaOrden(
      [r('cort', 0, 200), r('b', 100)],
      [fila('premio', 100, nuevoRepartoDirigido(100, { cort: 100 }, { espejo: false }))],
    )
    expect(renglonesDe(m, 'premio')).toEqual({ cort: 0 })
  })
  it('una DIRIGIDA recupera su destino en 0 cuando ese renglón vuelve a tener lugar (se quitó la cortesía)', () => {
    const premio = fila('premio', 100, nuevoRepartoDirigido(100, { cort: 100 }, { espejo: false }))
    const sinLugar = repartosDeLaOrden([r('cort', 200, 200), r('b', 100)], [premio])
    expect(renglonesDe(sinLugar, 'premio')).toEqual({ cort: 0 })
    const conLugar = repartosDeLaOrden([r('cort', 200, 0), r('b', 100)], [{ ...premio, reparto: sinLugar.get('premio') }])
    expect(renglonesDe(conLugar, 'premio')).toEqual({ cort: 10000 })
  })
  // Control de regresión: pasa con el cuerpo neutro (dos mapas vacíos); con el cálculo real afirma que la 2ª pasada no mueve centavos.
  it('idempotente: sincronizar lo ya sincronizado no cambia nada (dirigido topado + cuenta)', () => {
    const rs = [r('a', 100, 95), r('b', 100), r('c', 50)]
    const fs = [
      fila('cat', 20, nuevoRepartoDirigido(20, { a: 10, b: 10 }, { espejo: false }), { createdAt: t(1) }),
      fila('cta', 33.33, nuevoRepartoDeCuenta({ conPromociones: true }), { createdAt: t(2) }),
    ]
    const uno = repartosDeLaOrden(rs, fs)
    const dos = repartosDeLaOrden(
      rs,
      fs.map(f => ({ ...f, reparto: uno.get(f.id) ?? f.reparto })),
    )
    expect(dos).toEqual(uno)
  })
  it('🔴 B3a r2 N1: una promoción regalada después (isCortesia) no recibe nada del descuento de cuenta — $10 al café (antes $5.56/$4.44)', () => {
    const m = repartosDeLaOrden(
      [r('cafe', 100), { ...r('combo', 80, 80, 'op'), isCortesia: true }],
      [fila('cta', 10, nuevoRepartoDeCuenta({ conPromociones: true }))],
    )
    expect(renglonesDe(m, 'cta')).toEqual({ cafe: 1000 })
  })
  it('una fila de CUENTA re-derivada conserva su tope, su marca de D16 y la de hz:feb65e93:D1, con los destinos de la ronda (D5)', () => {
    const conTope = { ...nuevoRepartoDeCuenta({ conPromociones: true, tope: 12 }), reduceImpuesto: true }
    const m = repartosDeLaOrden([r('a', 100)], [fila('cta', 10, conTope, { type: 'PERCENTAGE', value: 10 })], {
      rederivadas: new Set(['cta']),
    })
    expect(m.get('cta')).toEqual({
      v: 1,
      alcance: 'CUENTA',
      conPromociones: false,
      espejo: false,
      tope: 12,
      reduceImpuesto: true,
      sobreLoRebajado: true,
      renglones: { a: 1000 },
    })
  })
  it('🔴 Codex r2 N6: un destino que el redondeo deja en 0 se conserva y recupera su parte cuando el otro pierde lugar', () => {
    const unCentavo = nuevoRepartoDirigido(0.01, { A: 1, B: 1 }, { espejo: false })
    expect(unCentavo.renglones).toEqual({ A: 1, B: 0 })
    const m = repartosDeLaOrden([r('A', 1, 1), r('B', 1)], [fila('x', 0.01, unCentavo)])
    expect(renglonesDe(m, 'x')).toEqual({ A: 0, B: 1 })
  })
  it('una DIRIGIDA re-derivada en su ámbito sigue DIRIGIDA, con los pesos de su ámbito (los de otra categoría no reciben)', () => {
    const conAmbito = deCategoria(10, { a: 10 })
    const m = repartosDeLaOrden(
      [rp('a', 100, 'pa', 'c1'), rp('a2', 50, 'pa2', 'c1'), rp('b', 100, 'pb', 'c9')],
      [fila('cat', 15, conAmbito, { type: 'PERCENTAGE', value: 10 })],
      { rederivadas: new Set(['cat']) },
    )
    expect(m.get('cat')).toEqual({ ...conAmbito, renglones: { a: 1000, a2: 500 }, ambitoPorRenglon: { a: true, a2: true, b: false } })
  })
  it('las espejo quedan intactas y no consumen capacidad (su importe ya salió de la aportación)', () => {
    const espejo = nuevoRepartoDirigido(20, { a: 20 }, { espejo: true })
    const m = repartosDeLaOrden(
      [r('a', 100, 20)],
      [fila('esp', 20, espejo), fila('cta', 80, nuevoRepartoDeCuenta({ conPromociones: true }))],
    )
    expect(m.get('esp')).toEqual(espejo)
    expect(renglonesDe(m, 'cta')).toEqual({ a: 8000 })
  })
  it('una fila vieja sin reparto no se inventa ni consume capacidad', () => {
    const m = repartosDeLaOrden([r('a', 100)], [fila('vieja', 5, null), fila('cta', 100, nuevoRepartoDeCuenta({ conPromociones: true }))])
    expect(m.has('vieja')).toBe(false)
    expect(renglonesDe(m, 'cta')).toEqual({ a: 10000 })
  })
  it('determinista: ni el orden de los renglones ni el de las filas cambia el resultado (empate de hora ⇒ por id)', () => {
    const filas = [
      fila('b', 0.01, nuevoRepartoDeCuenta({ conPromociones: true })),
      fila('a', 0.01, nuevoRepartoDeCuenta({ conPromociones: true })),
    ]
    const uno = repartosDeLaOrden([r('y', 10), r('x', 10)], filas)
    const dos = repartosDeLaOrden([r('x', 10), r('y', 10)], [...filas].reverse())
    expect([...uno.entries()].sort()).toEqual([...dos.entries()].sort())
    expect(renglonesDe(uno, 'a')).toEqual({ x: 1 })
    expect(renglonesDe(uno, 'b')).toEqual({ y: 1 })
  })
})

describe('capacidadRestante — lo que cada renglón todavía puede recibir (P11)', () => {
  it('descuenta su descuento propio y lo que ya le dieron las filas; una cortesía queda en 0', () => {
    const cap = capacidadRestante(
      [r('a', 100, 10), r('b', 50), r('c', 0, 80)],
      [fila('dir', 30, nuevoRepartoDirigido(30, { a: 30 }, { espejo: false }))],
    )
    expect(Object.fromEntries(cap)).toEqual({ a: 6000, b: 5000, c: 0 })
  })
})

describe('repartirSinConstancia — D8 (filas viejas, cabecera de delivery)', () => {
  it('un solo IVA ⇒ proporcional exacto', () => {
    expect(
      repartirSinConstancia(1000, [
        { id: 'a', importeCents: 10000, grupoIva: 'IVA_16' },
        { id: 'b', importeCents: 30000, grupoIva: 'IVA_16' },
      ]),
    ).toEqual({
      ok: true,
      porRenglon: { a: 250, b: 750 },
    })
  })
  it('IVA mezclado ⇒ motivo en lenguaje del dueño (sin «reparto guardado»)', () => {
    const res = repartirSinConstancia(1000, [
      { id: 'a', importeCents: 10000, grupoIva: 'IVA_16' },
      { id: 'b', importeCents: 10000, grupoIva: 'IVA_0' },
    ])
    expect(res).toEqual({ ok: false, motivo: MOTIVO_SIN_REPARTO_IVA_MEZCLADO })
    expect(MOTIVO_SIN_REPARTO_IVA_MEZCLADO).not.toMatch(/reparto/i)
  })
  it('más descuento que importe ⇒ motivo; sin descuento ⇒ nada', () => {
    expect(repartirSinConstancia(5000, [{ id: 'a', importeCents: 1000, grupoIva: 'IVA_16' }]).ok).toBe(false)
    expect(repartirSinConstancia(0, [{ id: 'a', importeCents: 1000, grupoIva: 'IVA_16' }])).toEqual({ ok: true, porRenglon: {} })
  })
  // Codex r1 P3: el camino de lectura (D8) nunca lanza ni trunca dinero: con fracción de centavo, resultado inválido.
  it('🔴 un monto o un importe con fracción de centavo ⇒ resultado inválido con motivo (ni lanza ni trunca)', () => {
    const montoConFraccion = () => repartirSinConstancia(50.5, [{ id: 'a', importeCents: 1000, grupoIva: 'IVA_16' }])
    expect(montoConFraccion).not.toThrow()
    expect(montoConFraccion()).toMatchObject({ ok: false })
    expect(repartirSinConstancia(50, [{ id: 'a', importeCents: 1000.5, grupoIva: 'IVA_16' }])).toMatchObject({ ok: false })
  })
})

describe('reduccionDeImpuestoCobrado — D16 (spec §4.8; Codex r1 #1, #2)', () => {
  const R = (id: string, total: unknown, taxAmount: unknown) => ({ id, total, taxAmount })
  it.each([['IVA_INCLUIDO'], ['DESCONOCIDO'], [null], [undefined]])('%s ⇒ 0 (control de regresión: el cuerpo neutro ya da 0)', contrato => {
    expect(reduccionDeImpuestoCobrado(contrato, { a: 1000 }, [R('a', 100, 16)])).toBe(0)
  })
  it('🔴 por renglón, con lo que de verdad le tocó: 2×1 de A ($10, IVA $1.60) y B (3 × $20, sin IVA), $10/$20 ⇒ $1.60', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { A: 1000, B: 2000 }, [R('A', 10, '1.6'), R('B', 60, 0)])).toBe(1.6)
  })
  it('🔴 Decimal y un solo redondeo: $0.08 sobre base $0.16 con IVA $0.03 ⇒ $0.02 (con Number salía $0.01)', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { x: 8 }, [R('x', '0.16', '0.03')])).toBe(0.02)
  })
  // Pasa con el cuerpo neutro (espera 0): control; cae con el sabotaje «redondear por renglón y luego escalar» ($0.01).
  it('control — sobre lo APLICADO: $0.02 de un renglón de $1 con IVA $0.16 ⇒ $0.00 (redondear y luego escalar daba $0.01)', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { x: 2 }, [R('x', 1, '0.16')])).toBe(0)
  })
  it('nunca más que el impuesto de los renglones que recibieron parte', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { x: 5000 }, [R('x', 10, '1.6')])).toBe(1.6)
  })
  it('nunca más que el impuesto disponible de la cabecera; negativo o cero ⇒ 0', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { a: 1000 }, [R('a', 100, 16)], 1)).toBe(1)
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { a: 1000 }, [R('a', 100, 16)], 0)).toBe(0)
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { a: 1000 }, [R('a', 100, 16)], '-5')).toBe(0)
  })
  // Preflight R-1: pasa con el cuerpo neutro; cae con el sabotaje «dividir sin mirar el total/impuesto».
  it('control — renglón de importe 0, sin impuesto, inexistente o con parte 0: no aporta (sin dividir entre cero)', () => {
    expect(reduccionDeImpuestoCobrado('IVA_APARTE', { z: 100, y: 100, w: 100, x: 0 }, [R('z', 0, 5), R('y', 10, 0), R('x', 10, 5)])).toBe(0)
  })
})

describe('impuestoQueSeLlevan — R9 (Codex r4 R4-1): los renglones que salen se llevan su IVA de la cabecera', () => {
  const sale = (taxAmount: unknown) => ({ taxAmount })
  it('🔴 caso 1: cabecera 24 (16 + 8) y sale el renglón de 16 ⇒ 16', () => {
    expect(Number(impuestoQueSeLlevan('IVA_APARTE', { taxAmount: 24, reduccionesQueVuelven: [] }, [sale(16)]))).toBe(16)
  })
  it('🔴 caso 2: D16 ya dejó la cabecera en 0 (una fila restó 16) y la base lo cuenta ⇒ 16', () => {
    expect(Number(impuestoQueSeLlevan('IVA_APARTE', { taxAmount: 0, reduccionesQueVuelven: [16] }, [sale(16)]))).toBe(16)
  })
  it('🔴 piso: nunca más que la base de la cabecera (12 ⇒ 12, no 16)', () => {
    expect(Number(impuestoQueSeLlevan('IVA_APARTE', { taxAmount: 12, reduccionesQueVuelven: [] }, [sale(16)]))).toBe(12)
  })
  it('🔴 DESCONOCIDO con IVA escrito (SoftRestaurant de antes del contrato): también se lleva el suyo (16 + 8 ⇒ 24)', () => {
    expect(Number(impuestoQueSeLlevan('DESCONOCIDO', { taxAmount: 24, reduccionesQueVuelven: [] }, [sale(16), sale(8)]))).toBe(24)
  })
  // Preflight R-1: pasa con el cuerpo neutro (0); cae con los sabotajes «sin la rama de IVA incluido» o «sin el piso de la base».
  it('control — IVA incluido ⇒ 0 aunque el renglón traiga IVA escrito; renglones sin IVA o negativos ⇒ 0; base negativa ⇒ 0', () => {
    expect(Number(impuestoQueSeLlevan('IVA_INCLUIDO', { taxAmount: 16, reduccionesQueVuelven: [] }, [sale(16)]))).toBe(0)
    expect(
      Number(impuestoQueSeLlevan('IVA_APARTE', { taxAmount: 24, reduccionesQueVuelven: [] }, [sale(0), sale('-5'), sale(undefined)])),
    ).toBe(0)
    expect(Number(impuestoQueSeLlevan('DESCONOCIDO', { taxAmount: '-1.6', reduccionesQueVuelven: [] }, [sale(16)]))).toBe(0)
  })
})

describe('reduccionesQueNoVuelven — Codex r5 #1: las reducciones cuya vuelta no está garantizada', () => {
  const marca = { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, reduceImpuesto: true, renglones: { a: 1000 } }
  const f = (id: string, taxReduction: unknown, reparto: unknown = null) => ({ id, taxReduction, reparto })
  it('🔴 la del motor de antes de D16 (sin reparto, o sin la marca) con reducción ≠ 0 es heredada; la marcada en IVA_APARTE no', () => {
    const filas = [f('vieja', '3.2'), f('sinMarca', 1, { ...marca, reduceImpuesto: undefined }), f('d16', '0.8', marca)]
    expect(reduccionesQueNoVuelven('IVA_APARTE', filas).map(x => x.id)).toEqual(['vieja', 'sinMarca'])
  })
  it('🔴 una marcada en una orden que ya no es IVA_APARTE (una fusión la dejó DESCONOCIDO) tampoco: la sincronización ya no la recalcula', () => {
    expect(reduccionesQueNoVuelven('DESCONOCIDO', [f('d16', '0.8', marca)]).map(x => x.id)).toEqual(['d16'])
  })
  // Preflight R-1: pasa con el cuerpo neutro ([]); cae con el sabotaje «sin mirar si la reducción es 0».
  it('control — reducción 0 (marcada o no) no estorba', () => {
    expect(reduccionesQueNoVuelven('IVA_APARTE', [f('cero', 0), f('ceroMarcada', '0', marca)])).toEqual([])
  })
})

describe('recorteDeFila — B2c (P4, P5): qué pasa con una fila cuando salen renglones', () => {
  const sale = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    appliedDiscountId: null,
    isCortesia: false,
    discountAmount: 0,
    ...extra,
  })
  const dirigido = (renglones: Record<string, number>, espejo = false) => ({
    v: 1,
    alcance: 'DIRIGIDO',
    conPromociones: null,
    espejo,
    renglones,
  })

  it('🔴 DIRIGIDA con todos sus destinos fuera ⇒ se retira entera, aunque su parte guardada sea 0 (premio sobre una cortesía)', () => {
    expect(recorteDeFila(fila('premio', 100, dirigido({ cort: 0 })), [sale('cort')])).toEqual({ accion: 'RETIRAR', quitaCents: 10000 })
  })
  it('🔴 DIRIGIDA con uno de dos destinos fuera ⇒ se recorta por la parte GUARDADA de ese destino', () => {
    expect(recorteDeFila(fila('cat', 20, dirigido({ a: 500, b: 1500 })), [sale('a')])).toEqual({
      accion: 'RECORTAR',
      quitaCents: 500,
      amountCents: 1500,
      appliedToItemIds: [],
      reparto: dirigido({ b: 1500 }),
    })
  })
  it('espejo del artículo que sale ⇒ se retira', () => {
    expect(recorteDeFila(fila('esp', 10, dirigido({ a: 1000 }, true), { appliedToItemIds: ['a'] }), [sale('a')])).toEqual({
      accion: 'RETIRAR',
      quitaCents: 1000,
    })
  })
  it('cortesía espejo con dos renglones, sale uno ⇒ se recorta y deja el otro', () => {
    const comp = fila('comp', 80, dirigido({ x: 5000, y: 3000 }, true), { type: 'COMP', isComp: true, appliedToItemIds: ['x', 'y'] })
    expect(recorteDeFila(comp, [sale('x', { isCortesia: true, discountAmount: 50 })])).toEqual({
      accion: 'RECORTAR',
      quitaCents: 5000,
      amountCents: 3000,
      appliedToItemIds: ['y'],
      reparto: dirigido({ y: 3000 }, true),
    })
  })
  it('control — DIRIGIDA sin destinos que salgan, y fila de CUENTA ⇒ nada (la de cuenta la re-reparte la sincronización)', () => {
    expect(recorteDeFila(fila('cat', 20, dirigido({ b: 2000 })), [sale('a')])).toEqual({ accion: 'NADA' })
    expect(recorteDeFila(fila('cta', 10, nuevoRepartoDeCuenta({ conPromociones: true })), [sale('a')])).toEqual({ accion: 'NADA' })
  })
  it('vieja sin reparto con forma de espejo de artículo ⇒ se retira; vieja de cuenta ⇒ nada (D8)', () => {
    const espejoViejo = fila('ev', 10, null, { type: 'PERCENTAGE', discountId: 'cat-10', appliedToItemIds: ['a'] })
    expect(recorteDeFila(espejoViejo, [sale('a', { appliedDiscountId: 'cat-10' })])).toEqual({ accion: 'RETIRAR', quitaCents: 1000 })
    const cobrarViejo = fila('cv', 20, null, { discountId: 'orden-20', appliedToItemIds: ['a', 'b'] })
    expect(recorteDeFila(cobrarViejo, [sale('a')])).toEqual({ accion: 'NADA' })
  })
  it('cortesía vieja de «Cobrar» sin reparto, sale uno de sus dos renglones ⇒ se recorta por el descuento de ese renglón', () => {
    const compViejo = fila('cv', 80, null, { type: 'COMP', isComp: true, appliedToItemIds: ['x', 'y'] })
    expect(recorteDeFila(compViejo, [sale('x', { isCortesia: true, discountAmount: 50 })])).toEqual({
      accion: 'RECORTAR',
      quitaCents: 5000,
      amountCents: 3000,
      appliedToItemIds: ['y'],
      reparto: null,
    })
  })
  // Preflight T-1 (Codex r1 P2 de B2): una COMP del catálogo (de cuenta) lleva `discountId`; la cortesía independiente de su
  // renglón no la vuelve espejo — las mismas dos formas que reconoce `revertirDescuentoDelRenglon`.
  it('control — COMP del catálogo (con discountId) sobre una cortesía que sale ⇒ NADA', () => {
    const compDelCatalogo = fila('cuenta', 20, null, { type: 'COMP', isComp: true, discountId: 'cat-comp', appliedToItemIds: ['cafe'] })
    expect(recorteDeFila(compDelCatalogo, [sale('cafe', { isCortesia: true, discountAmount: 100 })])).toEqual({ accion: 'NADA' })
  })
  // Preflight T-4 (nota B2 T1): el recorte deja la DIRIGIDA con sus destinos vivos; si un destino ya no está entre los renglones,
  // el reparto canónico tampoco lo conserva (B2c depende de ello).
  it('control — destino DIRIGIDO cuyo renglón ya no está en la orden desaparece de las llaves del reparto', () => {
    const m = repartosDeLaOrden([r('b', 100)], [fila('cat', 20, nuevoRepartoDirigido(20, { a: 5, b: 15 }, { espejo: false }))])
    expect(Object.keys(renglonesDe(m, 'cat')!)).toEqual(['b'])
  })

  // W7 A1, rediseño B, decisión (ii) del founder (12-nov): el tope de la cuenta puede dejar un % de ámbito abajo de lo suyo (hasta $0);
  // `quita ≥ monto` lo borraba aunque le quedara un renglón con valor y ya no volvía (Codex r4 #1). Regla: en una cuenta LLENA (Σ filas
  // ≥ Σ renglones, medido ANTES del recorte), un % de ámbito topado (su importe sin tope > el guardado) sobrevive mientras le quede un
  // renglón con valor. Fuera de una cuenta llena, el recorte es exactamente el de develop (Codex r5 #2, r7 #1).
  describe('🔴 W7 A1 (decisión (ii)): en una cuenta LLENA, un % de ámbito topado no se retira mientras le quede un renglón con valor', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    const pctDeAmbito = (amount: number, renglones: Record<string, number>, extra: Record<string, unknown> = {}) =>
      fila('cat', amount, { ...dirigido(renglones), ambito, ...extra }, { type: 'PERCENTAGE', value: 10 })
    const vivos = [rp('a', 45, 'pa', 'c1'), rp('b', 45, 'pb', 'c1')]
    const llena = { vivos, cuentaLlena: true }

    it('cuentaLlena: Σ filas ≥ Σ total de los renglones (la cortesía de la terminal cuenta su total y su espejo; el servicio no entra)', () => {
      expect(cuentaLlena(vivos, [fila('f', 90, null)])).toBe(true)
      expect(cuentaLlena(vivos, [fila('f', 89.99, null)])).toBe(false)
      expect(cuentaLlena(vivos, [fila('f', 91, null)])).toBe(true)
      const cortesiaTpv = rp('c', 10, 'pc', 'c2', { isCortesia: true, discountAmount: 10 })
      expect(cuentaLlena([...vivos, cortesiaTpv], [fila('f', 90, null), fila('esp', 10, dirigido({ c: 1000 }, true))])).toBe(true)
      expect(cuentaLlena([...vivos, cortesiaTpv], [fila('f', 90, null)])).toBe(false)
    })
    it('🔴 Codex r4 #1 (estado 1, topado por el recálculo): llena, en $0, sale A y queda B con $45 ⇒ se RECORTA a $0 y el recálculo lo re-deriva', () => {
      expect(recorteDeFila(pctDeAmbito(0, { a: 0, b: 0 }), [sale('a')], llena)).toEqual({
        accion: 'RECORTAR',
        quitaCents: 0,
        amountCents: 0,
        appliedToItemIds: [],
        reparto: { ...dirigido({ b: 0 }), ambito },
      })
    })
    it('llena, topado a $3 con la parte de A en $3, sale A y queda B ⇒ RECORTA a $0, no se retira', () => {
      expect(recorteDeFila(pctDeAmbito(3, { a: 300, b: 0 }), [sale('a')], llena)).toMatchObject({
        accion: 'RECORTAR',
        quitaCents: 300,
        amountCents: 0,
        reparto: { ...dirigido({ b: 0 }), ambito },
      })
    })
    it('🔴 Codex r6 #1 (estado 2, topado al crearlo, aceptado): fijos de $45 a B y $44.99 a A, 10 % nace en $0.01; llena ⇒ sobrevive', () => {
      expect(recorteDeFila(pctDeAmbito(0.01, { a: 1, b: 0 }), [sale('a')], llena)).toMatchObject({
        accion: 'RECORTAR',
        quitaCents: 1,
        amountCents: 0,
      })
    })
    it('🔴 Codex r7 #1: A $15, B $0.50 y C $0.99 regalada; el 1 % guardado en $0.15 (el recálculo daría $0.16) y la cuenta NO llena ⇒ se retira, como develop', () => {
      const vivosR7 = [
        rp('a', 15, 'pa', 'c1'),
        rp('b', 0.5, 'pb', 'c1'),
        rp('c', 0.99, 'pc', 'c1', { isCortesia: true, discountAmount: 0.99 }),
      ]
      const uno = fila('cat', 0.15, { ...dirigido({ a: 15, b: 0 }), ambito }, { type: 'PERCENTAGE', value: 1 })
      const filasR7 = [fila('esp', 0.99, dirigido({ c: 99 }, true)), uno]
      expect(cuentaLlena(vivosR7, filasR7)).toBe(false)
      expect(recorteDeFila(uno, [sale('a')], { vivos: vivosR7, cuentaLlena: cuentaLlena(vivosR7, filasR7) })).toEqual({
        accion: 'RETIRAR',
        quitaCents: 15,
      })
    })
    it('🔴 Codex r5 #2: 10 % con tope del catálogo de $1, A $1,000 y B $1; la cuenta NO llena ⇒ se retira como develop (B cuesta $1)', () => {
      const conTope = fila('cat', 1, { ...dirigido({ a: 100, b: 0 }), ambito, tope: 1 }, { type: 'PERCENTAGE', value: 10 })
      const vivosR5 = [rp('a', 1000, 'pa', 'c1'), rp('b', 1, 'pb', 'c1')]
      expect(recorteDeFila(conTope, [sale('a')], { vivos: vivosR5, cuentaLlena: cuentaLlena(vivosR5, [conTope]) })).toEqual({
        accion: 'RETIRAR',
        quitaCents: 100,
      })
    })
    it('llena pero sin tope (importe sin tope = guardado) ⇒ se retira como hoy', () => {
      expect(recorteDeFila(pctDeAmbito(9, { a: 900, b: 0 }), [sale('a')], llena)).toEqual({ accion: 'RETIRAR', quitaCents: 900 })
    })
    it('llena, pero lo que queda ya no vale nada (regalado o en $0): su importe sin tope sería 0 ⇒ se retira, como hoy', () => {
      const regalado = rp('b', 45, 'pb', 'c1', { isCortesia: true, discountAmount: 45 })
      expect(recorteDeFila(pctDeAmbito(0, { a: 0, b: 0 }), [sale('a')], { vivos: [vivos[0], regalado], cuentaLlena: true })).toEqual({
        accion: 'RETIRAR',
        quitaCents: 0,
      })
      expect(
        recorteDeFila(pctDeAmbito(0, { a: 0, b: 0 }), [sale('a')], { vivos: [vivos[0], rp('b', 0, 'pb', 'c1')], cuentaLlena: true }),
      ).toEqual({
        accion: 'RETIRAR',
        quitaCents: 0,
      })
    })
    it('salen todos sus renglones ⇒ se retira, como hoy', () => {
      expect(recorteDeFila(pctDeAmbito(0, { a: 0, b: 0 }), [sale('a'), sale('b')], llena)).toEqual({ accion: 'RETIRAR', quitaCents: 0 })
    })
    it('control — sin tope (quita < monto) recorta igual que hoy', () => {
      expect(recorteDeFila(pctDeAmbito(9, { a: 450, b: 450 }), [sale('a')], llena)).toEqual({
        accion: 'RECORTAR',
        quitaCents: 450,
        amountCents: 450,
        appliedToItemIds: [],
        reparto: { ...dirigido({ b: 450 }), ambito },
      })
    })
    it('control — una DIRIGIDA que no se re-deriva (premio, 2×1) con quita ≥ monto se retira como hoy, llena o no', () => {
      expect(recorteDeFila(fila('premio', 1, dirigido({ a: 100, b: 0 })), [sale('a')], llena)).toEqual({
        accion: 'RETIRAR',
        quitaCents: 100,
      })
    })
    it('control — sin contexto (otro llamador) el recorte es el de develop', () => {
      expect(recorteDeFila(pctDeAmbito(0, { a: 0, b: 0 }), [sale('a')])).toEqual({ accion: 'RETIRAR', quitaCents: 0 })
    })

    // D5 (hz:518a5782): desde D1 (6-dic) un % de ámbito también se topa contra SU ámbito, no sólo contra la cuenta. La decisión (ii) dice
    // «topado» sin pedir que toda la cuenta esté llena: basta con que no le quepa más en sus renglones (todos sin lugar).
    describe('🔴 D5: con su ÁMBITO lleno (todos sus renglones sin lugar) aunque la cuenta no lo esté, también sobrevive', () => {
      const cienA = { productos: ['pa'], categorias: [] }
      // Lo que `recortarDescuentosDeRenglones` le pasa: la cuenta NO llena, y el lugar y lo regalado de cada renglón antes del cambio.
      const conAmbito = (vivos: ReturnType<typeof rp>[], filas: ReturnType<typeof fila>[]) => ({
        vivos,
        cuentaLlena: false,
        ambito: { capacidad: capacidadRestante(vivos, filas), fuera: regaladoPorRenglon(vivos, filas) },
      })
      const d5 = () => {
        const vivosD5 = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c1'), rp('c', 100, 'pc', 'c9')]
        const cien = fila('cien', 100, { ...dirigido({ a: 10000 }), ambito: cienA }, { type: 'PERCENTAGE', value: 100 })
        // El 80 % de A y B ($160) guardó lo que le cupo: nada en A (el 100 % la llenó) y $100 en B.
        const ochenta = fila('cat', 100, { ...dirigido({ a: 0, b: 10000 }), ambito }, { type: 'PERCENTAGE', value: 80, createdAt: t(1) })
        return { vivosD5, filasD5: [cien, ochenta], ochenta }
      }

      it('anular B (Codex r2 #1 de D4): el 80 % se recorta a $0 y no se retira; el recálculo lo vuelve a derivar sobre A', () => {
        const { vivosD5, filasD5, ochenta } = d5()
        expect(cuentaLlena(vivosD5, filasD5)).toBe(false)
        expect(recorteDeFila(ochenta, [sale('b')], conAmbito(vivosD5, filasD5))).toEqual({
          accion: 'RECORTAR',
          quitaCents: 10000,
          amountCents: 0,
          appliedToItemIds: [],
          reparto: { ...dirigido({ a: 0 }), ambito },
        })
      })
      // Codex r1 #1 y r2 #1 de D5: con sólo el ámbito lleno, «topado» se mide con la regla del recálculo (la pieza de un premio fuera).
      // Un % que entró completo se retira como en develop; con la cuenta llena sigue lo de D1 (vuelve al devolver el premio).
      it('premio en A, 100 % de A y B entró completo ($100 en B); sale B ⇒ se retira, como develop', () => {
        const vivosP = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c1'), rp('c', 100, 'pc', 'c9')]
        const premioA = fila('premio', 100, nuevoRepartoDirigido(100, { a: 100 }, { espejo: false, regalo: true }))
        const cien = fila('cat', 100, { ...dirigido({ a: 0, b: 10000 }), ambito }, { type: 'PERCENTAGE', value: 100, createdAt: t(1) })
        expect(recorteDeFila(cien, [sale('b')], conAmbito(vivosP, [premioA, cien]))).toEqual({ accion: 'RETIRAR', quitaCents: 10000 })
      })
      it('Codex r2 #1: A $50 con 100 %, dos B de $50 con una premiada, 50 % de A y B ($50 en B); sale B ⇒ se retira, como develop', () => {
        const vivosP = [rp('a', 50, 'pa', 'c1'), rp('b', 100, 'pb', 'c1', { quantity: 2 }), rp('c', 100, 'pc', 'c9')]
        const cienA2 = fila('cienA', 50, { ...dirigido({ a: 5000 }), ambito: cienA }, { type: 'PERCENTAGE', value: 100 })
        const premioB = fila('premio', 50, nuevoRepartoDirigido(50, { b: 50 }, { espejo: false, regalo: true }), { createdAt: t(1) })
        const cincuenta = fila('cat', 50, { ...dirigido({ a: 0, b: 5000 }), ambito }, { type: 'PERCENTAGE', value: 50, createdAt: t(2) })
        const contexto = conAmbito(vivosP, [cienA2, premioB, cincuenta])
        expect(recorteDeFila(cincuenta, [sale('b')], contexto)).toEqual({ accion: 'RETIRAR', quitaCents: 5000 })
      })
      it('control — Codex r7 #1 con la capacidad: A aún tiene lugar ($14.85), así que no está topado ⇒ se retira como develop', () => {
        const vivosR7 = [
          rp('a', 15, 'pa', 'c1'),
          rp('b', 0.5, 'pb', 'c1'),
          rp('c', 0.99, 'pc', 'c1', { isCortesia: true, discountAmount: 0.99 }),
        ]
        const uno = fila('cat', 0.15, { ...dirigido({ a: 15, b: 0 }), ambito }, { type: 'PERCENTAGE', value: 1 })
        const filasR7 = [fila('esp', 0.99, dirigido({ c: 99 }, true)), uno]
        const contexto = conAmbito(vivosR7, filasR7)
        expect(recorteDeFila(uno, [sale('a')], contexto)).toEqual({ accion: 'RETIRAR', quitaCents: 15 })
      })
      it('control — Codex r5 #2 con la capacidad: tope del catálogo $1 sobre A $1,000 (con lugar) ⇒ se retira como develop', () => {
        const conTope = fila('cat', 1, { ...dirigido({ a: 100, b: 0 }), ambito, tope: 1 }, { type: 'PERCENTAGE', value: 10 })
        const vivosR5 = [rp('a', 1000, 'pa', 'c1'), rp('b', 1, 'pb', 'c1')]
        const contexto = conAmbito(vivosR5, [conTope])
        expect(recorteDeFila(conTope, [sale('a')], contexto)).toEqual({ accion: 'RETIRAR', quitaCents: 100 })
      })
      it('control — con la capacidad pero sin topar (su importe sin tope = el guardado) ⇒ el recorte de siempre', () => {
        const vivosX = [rp('a', 45, 'pa', 'c1'), rp('b', 45, 'pb', 'c1')]
        const pct = pctDeAmbito(9, { a: 450, b: 450 })
        expect(recorteDeFila(pct, [sale('a')], conAmbito(vivosX, [pct]))).toEqual({
          accion: 'RECORTAR',
          quitaCents: 450,
          amountCents: 450,
          appliedToItemIds: [],
          reparto: { ...dirigido({ b: 450 }), ambito },
        })
      })
    })
  })
})

/**
 * D4 (hz:518a5782): un % dirigido ya aplicado conserva qué renglones abarcaba al aplicarlo, como Square (visto: la cuenta abierta
 * conserva el descuento como estaba) y Stripe (lo aplicado es inmutable). Cambiar la categoría de un producto en el panel ya no
 * mueve lo aplicado; un renglón NUEVO (una ronda) entra con la categoría de hoy, como siempre.
 */
describe('🔴 D4 (hz:518a5782) — el ámbito de un % dirigido se congela por renglón la primera vez que la fila lo ve', () => {
  const pct = (id: string, value: number, reparto: unknown, amount: number, s = 0) =>
    fila(id, amount, reparto, { type: 'PERCENTAGE', value, createdAt: t(s) })
  const fijo = fila('fijo', 10, nuevoRepartoDeCuenta({ conPromociones: false }), { createdAt: t(1) })
  // La cuenta de la ficha: dos productos de $100, uno en la categoría del 80 % (c1) y otro fuera (c9); total $200 − $80 − $10 = $110.
  const antes = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c9')]
  /** El 80 % como lo deja `applyDiscountToOrder`: escrito por el motor y sincronizado en la misma transacción (sin re-derivar). */
  const aplicado = () => {
    const cat = pct('cat', 80, deCategoria(80, { a: 100 }), 80)
    return { ...cat, reparto: repartosDeLaOrden(antes, [cat, fijo]).get('cat') }
  }
  /** El DUEÑO mueve el producto `pb` a la categoría del 80 % en el panel. */
  const movido = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c1')]

  it('🔴 hz:2eb4740a:D6 — «todos los productos»: lo que se agrega después también entra; un importe suelto y un combo, no', () => {
    const ambito = { productos: [], categorias: [], todos: true as const }
    const alAplicar = [rp('a', 100, 'pa', 'c1')]
    const escrita = nuevoRepartoDirigido(
      10,
      { a: 100 },
      { espejo: false, ambito, ambitoPorRenglon: ambitoDeLosRenglones(alAplicar, ambito) },
    )
    expect(leerReparto(JSON.parse(JSON.stringify(escrita)))).toMatchObject({ ambito, ambitoPorRenglon: { a: true } })
    const ronda = [
      ...alAplicar,
      rp('b', 50, 'pb', 'c9'),
      rp('x', 20, null, null),
      { ...rp('k', 80, 'pk', 'c1'), orderPromotionId: 'combo' },
    ]
    const guardada = leerReparto(escrita)!
    expect(ronda.filter(r => enSuAmbito(r, guardada)).map(r => r.id)).toEqual(['a', 'b'])
    // Un reparto sin la marca (el que arma la factura, `REPARTO_FISCAL`, o una categoría vacía) no abarca nada.
    const sinMarca = leerReparto({ ...escrita, ambito: { productos: [], categorias: [] }, ambitoPorRenglon: undefined })!
    expect(ronda.filter(r => enSuAmbito(r, sinMarca))).toEqual([])
    expect(mismoReparto(guardada, { ...guardada, ambito: { productos: [], categorias: [] } })).toBe(false)
  })

  it('la sincronización al aplicarlo guarda qué renglón entraba y cuál no (sin producto no se anota)', () => {
    const cat = pct('cat', 80, deCategoria(80, { a: 100 }), 80)
    const final = repartosDeLaOrden([...antes, rp('x', 20, null, null)], [cat, fijo]).get('cat')
    expect(final).toMatchObject({ renglones: { a: 8000 }, ambitoPorRenglon: { a: true, b: false } })
    expect(final!.ambitoPorRenglon).not.toHaveProperty('x')
  })

  it('🔴 antes/después (la ficha): el GERENTE quita el fijo de $10 tras el cambio de categoría ⇒ el 80 % sigue en $80 (hoy $160 y la cuenta bajaba a $40)', () => {
    const res = importesDeLasFilas(movido, [aplicado()])
    expect(res.montosRederivados.get('cat')).toBe(80)
    expect(res.descuento).toBe(80)
  })

  it('🔴 antes/después: una ronda (o el reenvío del carrito) tras el cambio tampoco lo infla: $80 (hoy $160)', () => {
    const res = importesDeLasFilas([...movido, rp('c', 50, 'pc', 'c9')], [aplicado(), fijo])
    expect(res.montosRederivados.get('cat')).toBe(80)
  })

  it('el re-reparto conserva la decisión: tras recalcular con el producto movido, el siguiente recálculo sigue en $80', () => {
    const cat = aplicado()
    const res = importesDeLasFilas(movido, [cat])
    const reparto = repartosDeLaOrden(movido, [{ ...cat, amount: 80 }], { rederivadas: new Set(res.montosRederivados.keys()) }).get('cat')
    expect(reparto).toMatchObject({ renglones: { a: 8000 }, ambitoPorRenglon: { a: true, b: false } })
    expect(importesDeLasFilas(movido, [{ ...cat, amount: 80, reparto }]).montosRederivados.get('cat')).toBe(80)
  })

  it('control — venta sana: un renglón NUEVO de la categoría (una ronda) entra con la categoría de hoy: 80 % de $150 = $120, igual que hoy', () => {
    const res = importesDeLasFilas([...antes, rp('n', 50, 'pn', 'c1')], [aplicado(), fijo])
    expect(res.montosRederivados.get('cat')).toBe(120)
  })

  it('🔴 al revés: el producto que SALE de la categoría en el panel conserva su parte (el cliente no paga de más): $160 (hoy $80)', () => {
    const cat = pct('cat', 80, deCategoria(160, { a: 100, b: 100 }), 160)
    const ambos = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c1')]
    const sincronizada = { ...cat, reparto: repartosDeLaOrden(ambos, [cat]).get('cat') }
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c9')], [sincronizada])
    expect(res.montosRederivados.get('cat')).toBe(160)
  })

  it('una fila de antes de D4 (cuenta abierta al publicar) cobra como hoy hasta su siguiente pasada, que anota la categoría de ese momento', () => {
    const vieja = pct('cat', 80, deCategoria(80, { a: 100 }), 80)
    expect(importesDeLasFilas(movido, [vieja]).montosRederivados.get('cat')).toBe(160) // como hoy: aún no tiene nada anotado
    const anotada = { ...vieja, reparto: repartosDeLaOrden(antes, [vieja]).get('cat') } // p. ej. otro descuento o una ronda
    expect(importesDeLasFilas(movido, [anotada]).montosRederivados.get('cat')).toBe(80)
  })

  it('lo que no es categoría sigue vivo: un renglón que entró y hoy es línea de promoción sale de la base, como hoy', () => {
    const res = importesDeLasFilas([rp('a', 100, 'pa', 'c1', { orderPromotionId: 'op' }), rp('b', 100, 'pb', 'c1')], [aplicado()])
    expect(res.montosRederivados.get('cat')).toBe(0)
  })

  it('la cortesía de un renglón (recorte de B2c) no borra su decisión: al devolverla vuelve con su ámbito de entonces', () => {
    const cat = aplicado()
    const recorte = recorteDeFila(cat, [{ id: 'a', discountAmount: 100, isCortesia: true }])
    expect(recorte).toMatchObject({ accion: 'RETIRAR' })
    const conDos = pct('cat', 80, deCategoria(160, { a: 100, b: 100 }), 160)
    const ambos = [rp('a', 100, 'pa', 'c1'), rp('b', 100, 'pb', 'c1')]
    const sincronizada = { ...conDos, reparto: repartosDeLaOrden(ambos, [conDos]).get('cat') }
    const recortada = recorteDeFila(sincronizada, [{ id: 'a', discountAmount: 100, isCortesia: true }])
    expect(recortada).toMatchObject({ accion: 'RECORTAR', reparto: { renglones: { b: 8000 }, ambitoPorRenglon: { a: true, b: true } } })
  })

  it('🔴 Codex r1 #1: el mapa lo escribe quien aplica, con SU lectura; la sincronización no lo pisa aunque la categoría cambie entre las dos', () => {
    const ambito = { productos: [], categorias: ['c1'] }
    expect(
      ambitoDeLosRenglones(
        [{ id: 'a', productId: 'pa', categoryId: 'c1' }, { id: 'b', productId: 'pb', categoryId: 'c9' }, { id: 'x' }],
        ambito,
      ),
    ).toEqual({
      a: true,
      b: false,
    })
    const escrita = nuevoRepartoDirigido(80, { a: 100 }, { espejo: false, ambito, ambitoPorRenglon: { a: true, b: false } })
    expect(escrita.ambitoPorRenglon).toEqual({ a: true, b: false })
    // El DUEÑO guardó el cambio de B entre la lectura del motor y la de la sincronización: B ya está en c1 para ésta.
    const cat = pct('cat', 80, escrita, 80)
    expect(repartosDeLaOrden(movido, [cat, fijo]).get('cat')!.ambitoPorRenglon).toEqual({ a: true, b: false })
    // Y sin ámbito no se guarda mapa.
    expect(nuevoRepartoDirigido(10, { a: 10 }, { espejo: false, ambitoPorRenglon: { a: true } })).not.toHaveProperty('ambitoPorRenglon')
  })

  it('leerReparto la conserva; una mal formada o sin ámbito se ignora sin invalidar el reparto (la factura lee sin ella); mismoReparto la distingue', () => {
    const base = deCategoria(80, { a: 100 })
    const con = { ...base, ambitoPorRenglon: { a: true, b: false } }
    expect(leerReparto(con)).toEqual(con)
    expect(leerReparto({ ...con, ambitoPorRenglon: { a: 'sí' } })).toEqual(base)
    expect(leerReparto({ ...con, ambitoPorRenglon: ['a'] })).toEqual(base)
    expect(leerReparto({ ...con, ambitoPorRenglon: null })).toEqual(base)
    const sinAmbito = nuevoRepartoDirigido(10, { a: 10 }, { espejo: false })
    expect(leerReparto({ ...sinAmbito, ambitoPorRenglon: { a: true } })).toEqual(sinAmbito)
    expect(mismoReparto(leerReparto(con), leerReparto({ ...con, ambitoPorRenglon: { b: false, a: true } }))).toBe(true)
    expect(mismoReparto(leerReparto(con), leerReparto({ ...con, ambitoPorRenglon: { a: true, b: true } }))).toBe(false)
    expect(mismoReparto(leerReparto(con), leerReparto(base))).toBe(false)
  })
})

// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
describe('🔴 T-S Task 2 — reduccionPorRenglon: los centavos de IVA que cada producto ya restó', () => {
  const dirigido = (renglones: Record<string, number>, extra: Record<string, unknown> = {}) => ({
    v: 1,
    alcance: 'DIRIGIDO',
    conPromociones: null,
    espejo: false,
    renglones,
    guardaLoQueCabe: true,
    ...extra,
  })
  const sale = (id: string) => ({ id, appliedDiscountId: null, isCortesia: false, discountAmount: 0 })

  it('leerReparto conserva reduccionPorRenglon y mismoReparto lo compara', () => {
    const con = dirigido({ a: 500, b: 500 }, { reduccionPorRenglon: { a: 97, b: 96 } })
    expect(leerReparto(con)).toEqual(con)
    expect(leerReparto(con)?.reduccionPorRenglon).toEqual({ a: 97, b: 96 })
    // Mismo contenido en otro orden de llaves: igual; otro centavo: distinto; con y sin mapa: distinto; mapa vacío ≠ sin mapa.
    expect(mismoReparto(leerReparto(con), leerReparto(dirigido({ b: 500, a: 500 }, { reduccionPorRenglon: { b: 96, a: 97 } })))).toBe(true)
    expect(mismoReparto(leerReparto(con), leerReparto(dirigido({ a: 500, b: 500 }, { reduccionPorRenglon: { a: 96, b: 97 } })))).toBe(false)
    expect(mismoReparto(leerReparto(con), leerReparto(dirigido({ a: 500, b: 500 })))).toBe(false)
    expect(mismoReparto(leerReparto(dirigido({ a: 500 })), leerReparto(dirigido({ a: 500 }, { reduccionPorRenglon: {} })))).toBe(false)
    expect(mismoReparto(leerReparto(con), leerReparto(con))).toBe(true)
  })

  it('leerReparto sólo toma enteros ≥ 0 de renglones del propio reparto; lo demás se ignora sin invalidar el reparto', () => {
    const lee = (mapa: unknown) => leerReparto(dirigido({ a: 500, b: 500 }, { reduccionPorRenglon: mapa }))
    expect(lee({ a: 97, fuera: 5 })?.reduccionPorRenglon).toEqual({ a: 97 }) // «fuera» no es renglón del reparto
    expect(lee({ a: 97, b: -1 })?.reduccionPorRenglon).toEqual({ a: 97 })
    expect(lee({ a: 97, b: 0.5 })?.reduccionPorRenglon).toEqual({ a: 97 })
    expect(lee({ a: 97, b: '96' })?.reduccionPorRenglon).toEqual({ a: 97 })
    expect(lee({ constructor: 1, a: 3 })?.reduccionPorRenglon).toEqual({ a: 3 }) // ni los nombres del prototipo cuentan como renglón
    expect(lee({ a: 0 })?.reduccionPorRenglon).toEqual({ a: 0 })
    for (const basura of [null, 'x', 5, ['a'], undefined]) {
      expect(lee(basura)).toEqual(dirigido({ a: 500, b: 500 })) // sin mapa, y el reparto sigue valiendo
      expect(lee(basura)).not.toHaveProperty('reduccionPorRenglon')
    }
  })

  it('el recorte quita los renglones que se van: la fila que queda conserva sólo los centavos de IVA de los que siguen', () => {
    const f = fila('cta', 10, dirigido({ a: 500, b: 500 }, { reduccionPorRenglon: { a: 97, b: 96 } }))
    expect(recorteDeFila(f, [sale('a')])).toEqual({
      accion: 'RECORTAR',
      quitaCents: 500,
      amountCents: 500,
      appliedToItemIds: [],
      reparto: dirigido({ b: 500 }, { reduccionPorRenglon: { b: 96 } }),
    })
    // Sin mapa, el recorte no lo inventa.
    const sinMapa = recorteDeFila(fila('cta', 10, dirigido({ a: 500, b: 500 })), [sale('a')])
    expect(sinMapa).toMatchObject({ accion: 'RECORTAR' })
    expect((sinMapa as { reparto: object }).reparto).not.toHaveProperty('reduccionPorRenglon')
    // Si salen todos los destinos, la fila se retira entera como siempre.
    expect(recorteDeFila(f, [sale('a'), sale('b')])).toEqual({ accion: 'RETIRAR', quitaCents: 1000 })
  })

  it('el reparto canónico de la orden no pierde el mapa de una fila dirigida', () => {
    const f = fila('cta', 10, dirigido({ a: 500, b: 500 }, { reduccionPorRenglon: { a: 97, b: 96 } }))
    const finales = repartosDeLaOrden([r('a', 10), r('b', 10)], [f])
    expect(finales.get('cta')?.reduccionPorRenglon).toEqual({ a: 97, b: 96 })
    expect(mismoReparto(leerReparto(f.reparto), finales.get('cta') ?? null)).toBe(true)
  })
})

// hz:a9657299:D2 (founder, 22-dic: «A»): el tope de cada extra. En centavos: `costo` lo cobrado, `parte` lo que la fila le rebaja.
describe('una fila a extras', () => {
  const extrasDe = (costos: Record<string, Record<string, number>>) =>
    Object.fromEntries(
      Object.entries(costos).map(([id, suyos]) => [id, Object.fromEntries(Object.entries(suyos).map(([m, costo]) => [m, { costo }]))]),
    )
  /** La fila como nace en el motor: sin partes. */
  const enExtras = (id: string, amount: number, costos: Record<string, Record<string, number>>, mas: Record<string, unknown> = {}) =>
    fila(
      id,
      amount,
      nuevoRepartoDirigido(amount, Object.fromEntries(Object.keys(costos).map(k => [k, 1])), {
        espejo: false,
        guardaLoQueCabe: true,
        extras: extrasDe(costos),
      }),
      mas,
    )
  const FIJO = { type: 'FIXED_AMOUNT' }
  const MITAD = { type: 'PERCENTAGE', value: 50 }
  /** `renglón|extra` → lo que rebaja. */
  const partes = (reparto: unknown) =>
    Object.fromEntries(
      Object.entries(leerReparto(reparto)!.extras!).flatMap(([id, suyos]) =>
        Object.entries(suyos).map(([m, x]) => [`${id}|${m}`, x.parte] as const),
      ),
    )

  it('un % no llena a otro extra con lo que a uno no le cabe; un fijo sí', () => {
    const cuenta = [r('a', 60), r('b', 60)]
    const costos = { a: { avena: 3000 }, b: { avena: 3000 } }
    const alCafe = fila('0', 50, nuevoRepartoDirigido(50, { a: 50 }, { espejo: false }), FIJO)
    const mitad = repartosDeLaOrden(cuenta, [alCafe, enExtras('1', 30, costos, MITAD)]).get('1')
    expect(partes(mitad)).toEqual({ 'a|avena': 1000, 'b|avena': 1500 })
    const fijo = repartosDeLaOrden(cuenta, [alCafe, enExtras('1', 35, costos, FIJO)]).get('1')
    expect(partes(fijo)).toEqual({ 'a|avena': 1000, 'b|avena': 2500 })
  })

  it('dos filas al mismo extra nunca pasan de lo que costó; otro extra del mismo renglón sigue con lo suyo', () => {
    const cuenta = [r('a', 60)]
    const primera = enExtras('1', 25, { a: { avena: 3000 } }, FIJO)
    const segunda = enExtras('2', 40, { a: { avena: 3000, coco: 1000 } }, FIJO)
    const finales = repartosDeLaOrden(cuenta, [primera, segunda])
    expect(partes(finales.get('1'))).toEqual({ 'a|avena': 2500 })
    expect(partes(finales.get('2'))).toEqual({ 'a|avena': 500, 'a|coco': 1000 })
    expect(finales.get('2')!.renglones).toEqual({ a: 1500 })
  })

  it('ya nacida, cada extra conserva su parte o baja: ni sube al haber lugar ni la recibe otro', () => {
    const costos = { a: { avena: 3000 }, b: { avena: 3000 } }
    const nacida = repartosDeLaOrden([r('a', 60), r('b', 60)], [enExtras('1', 30, costos, MITAD)]).get('1')!
    expect(partes(nacida)).toEqual({ 'a|avena': 1500, 'b|avena': 1500 })
    const guardada = { ...enExtras('1', 30, costos, MITAD), reparto: nacida }
    const alCafe = fila('0', 55, nuevoRepartoDirigido(55, { a: 55 }, { espejo: false }), FIJO)
    const { montosRederivados } = importesDeLasFilas([r('a', 60), r('b', 60)], [alCafe, guardada])
    expect(montosRederivados.get('1')).toBe(20)
    const bajada = repartosDeLaOrden([r('a', 60), r('b', 60)], [alCafe, { ...guardada, amount: 20 }]).get('1')!
    expect(partes(bajada)).toEqual({ 'a|avena': 500, 'b|avena': 1500 })
    // Se quita el otro descuento: hay lugar otra vez, y no crece.
    const sola = [{ ...guardada, amount: 20, reparto: bajada }]
    expect(mismoReparto(repartosDeLaOrden([r('a', 60), r('b', 60)], sola).get('1')!, bajada)).toBe(true)
  })

  it('un renglón que sale se lleva sus extras', () => {
    const costos = { a: { avena: 3000 }, b: { avena: 3000 } }
    const f = enExtras('1', 30, costos, MITAD)
    const reparto = repartosDeLaOrden([r('a', 60), r('b', 60)], [f]).get('1')!
    const recorte = recorteDeFila({ ...f, reparto }, [{ id: 'a', discountAmount: 0 }])
    expect(recorte).toMatchObject({ accion: 'RECORTAR', amountCents: 1500 })
    expect((recorte as { reparto: unknown }).reparto).toMatchObject({
      renglones: { b: 1500 },
      extras: { b: { avena: { costo: 3000, parte: 1500 } } },
    })
    expect(partes((recorte as { reparto: unknown }).reparto)).toEqual({ 'b|avena': 1500 })
  })

  it.each([
    ['texto', 'x'],
    ['lista', []],
    ['renglón que no es objeto', { a: 1 }],
    ['sin costo', { a: { avena: { parte: 1 } } }],
    ['con fracción de centavo', { a: { avena: { costo: 1.5 } } }],
    ['parte negativa', { a: { avena: { costo: 10, parte: -1 } } }],
  ])('un mapa de extras mal formado (%s) se ignora: la cuenta se lee y la fila sigue topada a su producto', (_caso, extras) => {
    const base = nuevoRepartoDirigido(5, { a: 5 }, { espejo: false, guardaLoQueCabe: true })
    expect(leerReparto({ ...base, extras })).toEqual(base)
    expect(repartosDeLaOrden([r('a', 60)], [fila('1', 5, { ...base, extras }, FIJO)]).get('1')).toEqual(base)
  })

  it('mismoReparto compara los extras, sin importar el orden de sus llaves', () => {
    const con = (extras: unknown) => leerReparto({ ...nuevoRepartoDirigido(5, { a: 5 }, { espejo: false }), extras })
    const uno = { a: { avena: { costo: 3000, parte: 500 }, coco: { costo: 1000, parte: 0 } } }
    expect(mismoReparto(con(uno), con({ a: { coco: { parte: 0, costo: 1000 }, avena: { parte: 500, costo: 3000 } } }))).toBe(true)
    expect(mismoReparto(con(uno), con({ a: { ...uno.a, coco: { costo: 1000, parte: 1 } } }))).toBe(false)
    expect(mismoReparto(con(uno), con(undefined))).toBe(false)
  })
})

// hz:14c40593:D4: en una cuenta separada, su parte de un descuento en PESOS es un importe de ESA cuenta, no centavos atados a un producto.
describe('la parte fija de una cuenta separada se queda completa en su cuenta', () => {
  const reparto = (guardadoPorRenglon: Record<string, number>, mas: Record<string, unknown> = {}) => ({
    v: 1,
    alcance: 'DIRIGIDO',
    conPromociones: null,
    espejo: false,
    renglones: guardadoPorRenglon,
    guardaLoQueCabe: true,
    guardadoPorRenglon,
    ...mas,
  })
  const parte = (guardado: Record<string, number>, mas: Record<string, unknown> = {}) =>
    fila('f', Object.values(guardado).reduce((s, c) => s + c, 0) / 100, reparto(guardado, mas), { aplicacionId: 'apl' })
  const deHoy = (renglones: RenglonParaReparto[], f: FilaParaReparto) => repartosDeLaOrden(renglones, [f]).get('f')!.renglones
  const deLaMesa = parte({ refresco: 800, pozole: 1800 })

  it('lo del que se fue, se regaló o ya no tiene lugar pasa a los demás según su lugar; si todo cabe, cada quien lo suyo', () => {
    expect(deHoy([r('refresco', 40), r('pozole', 90)], deLaMesa)).toEqual({ refresco: 800, pozole: 1800 })
    expect(deHoy([r('refresco', 40), r('pozole', 90), r('cerveza', 100)], deLaMesa)).toEqual({ refresco: 800, pozole: 1800 })
    expect(deHoy([r('pozole', 90)], deLaMesa)).toEqual({ pozole: 2600 })
    expect(deHoy([r('refresco', 0), r('pozole', 90)], deLaMesa)).toEqual({ refresco: 0, pozole: 2600 })
    expect(deHoy([r('refresco', 5), r('pozole', 90)], deLaMesa)).toEqual({ refresco: 500, pozole: 2100 })
    // $8 libres entre los $72 que le quedan al Pozole y los $28 de la Cerveza que llegó después.
    expect(deHoy([r('pozole', 90), r('cerveza', 28)], deLaMesa)).toEqual({ pozole: 2376, cerveza: 224 })
    // No cabe en nadie: la cuenta queda en $0 y lo guardado sigue ahí para lo que llegue.
    expect(importesDeLasFilas([r('pozole', 20)], [deLaMesa])).toMatchObject({ descuento: 20 })
    expect(importesDeLasFilas([r('pozole', 20), r('cerveza', 100)], [{ ...deLaMesa, amount: 20 }])).toMatchObject({ descuento: 26 })
  })

  it('un combo lo recibe sólo si el descuento ya los incluía; un paquete de clases, nunca', () => {
    const cuenta = [r('agua', 10), r('combo', 100, 0, 'promo'), { ...r('clases', 500), creditPackId: 'paquete' }]
    expect(deHoy(cuenta, parte({ refresco: 2600 }))).toEqual({ agua: 1000 })
    expect(deHoy(cuenta, parte({ refresco: 2600 }, { conCombos: true }))).toEqual({ agua: 236, combo: 2364 })
  })

  it('el recorte no la retira ni olvida lo del que sale, aunque salgan todos: queda en $0, como la de un %', () => {
    const sale = (id: string, seQueda = false) => ({ id, discountAmount: 0, seQueda })
    const queda = (amountCents: number, renglones: Record<string, number>) => ({
      accion: 'RECORTAR',
      quitaCents: 2600 - amountCents,
      amountCents,
      appliedToItemIds: [],
      reparto: { ...reparto({ refresco: 800, pozole: 1800 }), renglones },
    })
    expect(recorteDeFila(deLaMesa, [sale('tacos')])).toEqual({ accion: 'NADA' })
    expect(recorteDeFila(deLaMesa, [sale('refresco')])).toEqual(queda(1800, { pozole: 1800 }))
    expect(recorteDeFila(deLaMesa, [sale('refresco', true)])).toEqual(queda(1800, { refresco: 0, pozole: 1800 }))
    expect(recorteDeFila(deLaMesa, [sale('refresco'), sale('pozole')])).toEqual(queda(0, {}))
  })

  it('leerReparto conserva si incluía combos (uno mal formado se ignora) y mismoReparto lo distingue', () => {
    const con = reparto({ a: 5 }, { conCombos: true })
    expect(leerReparto(con)).toEqual(con)
    expect(leerReparto({ ...con, conCombos: 'sí' })).toEqual(reparto({ a: 5 }))
    expect(mismoReparto(leerReparto(con), leerReparto(reparto({ a: 5 })))).toBe(false)
  })
})
