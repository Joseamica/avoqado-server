/**
 * hz:433063d4:D18 — regla (1) del paquete en el folio: ningún descuento de cuenta toca el renglón del paquete (`OrderItem` con
 * `creditPackId`). El % va sobre «lo que no es paquete» antes de repartir, el reparto nunca le da parte y un fijo que no cabe en lo
 * que no es paquete baja a lo que reparte. Una cuenta sin paquete reparte exactamente como hoy.
 */
import { baseSinPaqueteCents, esRenglonDePaquete } from '@/services/shared/baseSinPaquete'
import {
  capacidadRestante,
  cuentaLlena,
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  renglonParaLaBase,
  repartosDeLaOrden,
  type FilaParaReparto,
  type RenglonParaReparto,
} from '@/services/shared/repartoDescuento'

const t = (s: number) => new Date(Date.UTC(2026, 11, 14, 18, 0, s))
const rp = (id: string, total: number, productId: string | null, extra: Partial<RenglonParaReparto> = {}): RenglonParaReparto => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null,
  productId,
  product: productId ? { categoryId: 'c1' } : null,
  creditPackId: null,
  ...extra,
})
const fila = (id: string, amount: number, reparto: unknown, extra: Partial<FilaParaReparto> = {}): FilaParaReparto => ({
  id,
  type: 'FIXED_AMOUNT',
  value: amount,
  amount,
  appliedToItemIds: [],
  reparto,
  createdAt: t(0),
  ...extra,
})
const pct = (id: string, value: number, amount: number, s = 1) =>
  fila(id, amount, nuevoRepartoDeCuenta({ conPromociones: false }), { type: 'PERCENTAGE', value, createdAt: t(s) })
const conMontos = (filas: FilaParaReparto[], montos: ReadonlyMap<string, number>) =>
  filas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))
/** Lo que guarda la sincronización tras el recálculo: importes re-derivados y su reparto. */
const recalcular = (renglones: RenglonParaReparto[], filas: FilaParaReparto[]) => {
  const res = importesDeLasFilas(renglones, filas)
  const m = repartosDeLaOrden(renglones, conMontos(filas, res.montosRederivados), { rederivadas: new Set(res.montosRederivados.keys()) })
  return { ...res, renglonesDe: (id: string) => m.get(id)?.renglones }
}

// CLIENTA pide en la tienda un shake de $100 y su paquete de $1,000 en el mismo folio.
const shake = rp('shake', 100, 'p-shake')
const paquete = rp('paquete', 1000, null, { creditPackId: 'pack-10' })

describe('baseSinPaquete — la base única «lo que no es paquete»', () => {
  it('esRenglonDePaquete: sólo un renglón con creditPackId', () => {
    expect(esRenglonDePaquete({ creditPackId: 'pack-10' })).toBe(true)
    expect(esRenglonDePaquete({ creditPackId: null })).toBe(false)
    expect(esRenglonDePaquete({})).toBe(false)
  })
  it('Σ (total − descuento) de lo que no es paquete, menos lo de cuenta sin repartir; nunca < 0', () => {
    const renglones = [
      { creditPackId: null, totalCents: 10000, discountCents: 2000 },
      { creditPackId: 'pack-10', totalCents: 100000, discountCents: 0 },
      { totalCents: 5000, discountCents: 0 },
    ]
    expect(baseSinPaqueteCents(renglones)).toBe(13000)
    expect(baseSinPaqueteCents(renglones, 6000)).toBe(7000)
    expect(baseSinPaqueteCents(renglones, 20000)).toBe(0)
    // Un renglón con más descuento que total no le quita lugar a los demás.
    expect(
      baseSinPaqueteCents([
        { totalCents: 0, discountCents: 4500 },
        { totalCents: 1000, discountCents: 0 },
      ]),
    ).toBe(1000)
  })
})

describe('baseSinPaquete por renglonParaLaBase = el lugar que el reparto les da a los renglones', () => {
  // Folio con shake $100, un combo (renglón de promoción: total $80 YA neto, discountAmount $20), una cortesía de la terminal
  // (total bruto $50, su espejo la cubre) y el paquete de $1,000.
  const combo = rp('combo', 80, null, { orderPromotionId: 'op', discountAmount: 20 })
  const cortesia = rp('cort', 50, 'p-cort', { isCortesia: true, discountAmount: 50 })
  const renglones = [shake, combo, cortesia, paquete]
  const lugarSinPaquete = (filas: FilaParaReparto[]) => {
    const lugar = capacidadRestante(renglones, filas)
    return renglones.filter(x => !esRenglonDePaquete(x)).reduce((s, x) => s + (lugar.get(x.id) ?? 0), 0)
  }
  it('sin filas: $180 los dos (el combo no resta dos veces su promoción y la cortesía no cuenta)', () => {
    expect(baseSinPaqueteCents(renglones.map(renglonParaLaBase))).toBe(18000)
    expect(baseSinPaqueteCents(renglones.map(renglonParaLaBase))).toBe(lugarSinPaquete([]))
  })
  it('con un cupón de cuenta y un % de categoría ya aplicados: la base menos sus importes = el lugar que les queda', () => {
    const cupon = fila('cupon', 30, nuevoRepartoDeCuenta({ conPromociones: true }))
    const deCategoria = fila(
      'cat',
      10,
      nuevoRepartoDirigido(10, { shake: 10 }, { espejo: false, ambito: { productos: [], categorias: ['c1'] } }),
      { type: 'PERCENTAGE', value: 10 },
    )
    const filas = [cupon, deCategoria]
    expect(baseSinPaqueteCents(renglones.map(renglonParaLaBase), 3000 + 1000)).toBe(14000)
    expect(baseSinPaqueteCents(renglones.map(renglonParaLaBase), 3000 + 1000)).toBe(lugarSinPaquete(filas))
  })
})

describe('el descuento de cuenta no toca el renglón del paquete', () => {
  it('fijo de $200 en shake $100 + paquete $1,000: el shake recibe $100 y el paquete $0', () => {
    const filas = [fila('fijo', 200, nuevoRepartoDeCuenta({ conPromociones: false }))]
    expect(repartosDeLaOrden([shake, paquete], filas).get('fijo')?.renglones).toEqual({ shake: 10000 })
    const r = recalcular([shake, paquete], filas)
    // Topado en lo que no es paquete: la cabecera no le quita nada al paquete.
    expect(r.montosRederivados.get('fijo')).toBe(100)
    expect(r.descuento).toBe(100)
    expect(r.renglonesDe('fijo')).toEqual({ shake: 10000 })
  })
  it('10 % de la cuenta: el shake recibe $10 y el paquete $0', () => {
    // El escritor ya guardó $10; el reparto lo pone entero en el shake.
    expect(repartosDeLaOrden([shake, paquete], [pct('cta', 10, 10)]).get('cta')?.renglones).toEqual({ shake: 1000 })
    // Y el recálculo calcula el % sobre lo que no es paquete ANTES de repartir: $10, no $110.
    const r = recalcular([shake, paquete], [pct('cta', 10, 110)])
    expect(r.montosRederivados.get('cta')).toBe(10)
    expect(r.descuento).toBe(10)
    expect(r.renglonesDe('cta')).toEqual({ shake: 1000 })
  })
  it('el recálculo tras quitar un renglón deja al paquete en $0', () => {
    // CAJERA puso $120 fijos con shake $100 + pan $50 + paquete; luego quita el pan.
    const pan = rp('pan', 50, 'p-pan')
    const filas = [fila('fijo', 120, nuevoRepartoDeCuenta({ conPromociones: false })), pct('cta', 10, 15, 2)]
    const antes = recalcular([shake, pan, paquete], filas)
    expect(antes.montosRederivados.get('cta')).toBe(15)
    expect(antes.renglonesDe('fijo')).toEqual({ pan: 4000, shake: 8000 })
    const r = recalcular([shake, paquete], filas)
    expect(r.montosRederivados.get('fijo')).toBe(100)
    expect(r.montosRederivados.get('cta')).toBe(0)
    expect(r.descuento).toBe(100)
    expect(r.renglonesDe('fijo')).toEqual({ shake: 10000 })
    expect(r.renglonesDe('cta')).toEqual({})
  })
  it('un fijo de cuenta que baja conserva sus destinos (también con combos dentro)', () => {
    const combo = rp('combo', 80, null, { orderPromotionId: 'op' })
    const filas = [fila('fijo', 300, nuevoRepartoDeCuenta({ conPromociones: true }))]
    const r = recalcular([shake, combo, paquete], filas)
    expect(r.montosRederivados.get('fijo')).toBe(180)
    expect(r.renglonesDe('fijo')).toEqual({ combo: 8000, shake: 10000 })
  })
  it('la cuenta está llena cuando lo de cuenta cubre lo que no es paquete', () => {
    expect(cuentaLlena([shake, paquete], [{ amount: 100 }])).toBe(true)
    expect(cuentaLlena([shake, paquete], [{ amount: 99 }])).toBe(false)
  })
  it('una cuenta sin paquete reparte exactamente como hoy (el caso de la pizza al 80 % y el 50 % de la cuenta)', () => {
    // Mismo caso que «el reparto final cuadra» de repartoDescuento.test.ts, con creditPackId: null explícito.
    const pizza = rp('pz', 189, 'ppz')
    const cafe = rp('cf', 30, 'pcf', { product: { categoryId: 'c2' } })
    const ochenta = fila(
      'art',
      151.2,
      nuevoRepartoDirigido(151.2, { pz: 151.2 }, { espejo: false, ambito: { productos: ['ppz'], categorias: [] } }),
      { type: 'PERCENTAGE', value: 80, createdAt: t(1) },
    )
    const r = recalcular([pizza, cafe], [ochenta, pct('cta', 50, 67.8, 2)])
    expect(r.montosRederivados.get('art')).toBe(151.2)
    expect(r.montosRederivados.get('cta')).toBe(33.9)
    expect(r.descuento).toBe(185.1)
    expect(r.renglonesDe('art')).toEqual({ pz: 15120 })
    expect(r.renglonesDe('cta')).toEqual({ cf: 1500, pz: 1890 })
    // Y un fijo de cuenta sin paquete conserva su importe, como hoy (sólo con paquete baja a lo que reparte).
    const conFijo = recalcular(
      [pizza, cafe],
      [ochenta, pct('cta', 50, 67.8, 2), fila('fc', 20, nuevoRepartoDeCuenta({ conPromociones: false }), { createdAt: t(3) })],
    )
    expect(conFijo.montosRederivados.has('fc')).toBe(false)
    expect(conFijo.descuento).toBe(205.1)
    expect(cuentaLlena([pizza, cafe], [{ amount: 219 }])).toBe(true)
  })
})
