/**
 * hz:39c8d06e:D5 — un FIJO de toda la cuenta del catálogo no cae en las líneas de un combo («sin promociones»), así que guarda sólo lo
 * que de verdad reparte en sus renglones, como el fijo de producto (hz:2a215c44:D1/D6). Antes guardaba lo que cabía en TODA la cuenta
 * (también el combo): la mesa quedaba en $0, el combo seguía con su importe en el reparto y la factura con IVA mezclado no salía.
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
/** Lo que escribe el motor desde D5 para un fijo de toda la cuenta del catálogo: sin promociones y «guarda lo que le cabe». */
const marcado = () => nuevoRepartoDeCuenta({ conPromociones: false, guardaLoQueCabe: true })
/** El de antes (cuenta abierta al publicar): sin la marca. */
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
const guardado = (filas: FilaParaReparto[]) => {
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const finales = conMontos(filas, montosRederivados)
  const repartos = repartosDeLaOrden(renglones, finales, { rederivadas: new Set(montosRederivados.keys()) })
  return { descuento, filas: finales.map(f => ({ ...f, reparto: repartos.get(f.id) ?? f.reparto })) }
}

const reparte = (reparto: unknown) => Object.values(leerReparto(reparto)?.renglones ?? {}).reduce((s, c) => s + c, 0)

const factura = (cabecera: number, filas: Array<{ amount: unknown; reparto?: unknown }>) =>
  descuentoDeCuentaPorRenglon({
    cabeceraCents: aCentavos(cabecera),
    renglones: [
      { llave: 'A', propioEnCabeceraCents: 0, vivo: { grupoIva: '16', disponibleCents: 10000 } },
      { llave: 'B', propioEnCabeceraCents: 0, vivo: { grupoIva: '16', disponibleCents: 10000 } },
      { llave: 'K1', propioEnCabeceraCents: 0, vivo: { grupoIva: '16', disponibleCents: 5000 } },
      { llave: 'K2', propioEnCabeceraCents: 0, vivo: { grupoIva: '0', disponibleCents: 5000 } },
    ],
    filas,
  })

const cobra = (g: { descuento: number }) => Math.round((300 - g.descuento) * 100) / 100

describe('🔴 hz:39c8d06e:D5 — un fijo de toda la cuenta guarda sólo lo que reparte (no cae en el combo)', () => {
  it('la ficha: 50 % + $170 fijos + 80 % a A ⇒ cada fila reparte lo que guarda, la mesa cobra el combo ($100) y la factura sale (hoy $0 y no sale)', () => {
    const g = guardado([cincuenta, fijo(170), ochenta])
    for (const f of g.filas) expect(reparte(f.reparto)).toBe(aCentavos(f.amount))
    expect(cobra(g)).toBe(100)
    expect(g.filas.find(f => f.id === 'f170')!.amount).toBe(60)
    expect(factura(g.descuento, g.filas).motivos).toEqual([])
  })

  it('50 % y luego $170 fijos ⇒ el fijo baja a $100 (lo que les queda a A y B); la mesa cobra $100 (hoy $30) y la factura sale', () => {
    const g = guardado([cincuenta, fijo(170)])
    expect(g.filas.map(f => [f.id, Number(f.amount)])).toEqual([
      ['c50', 100],
      ['f170', 100],
    ])
    expect(cobra(g)).toBe(100)
    expect(factura(g.descuento, g.filas).motivos).toEqual([])
  })

  it('agregar el 80 % a A después NO sube la cuenta: sigue en $100', () => {
    expect(cobra(guardado([cincuenta, fijo(100)]))).toBe(100)
    expect(cobra(guardado([cincuenta, fijo(100), ochenta]))).toBe(100)
  })

  it('nunca crece: quitar el 50 % deja el fijo en lo que guardaba ($100), no en sus $170', () => {
    const g = guardado([fijo(100)])
    expect(Number(g.filas[0].amount)).toBe(100)
    expect(cobra(g)).toBe(200)
  })

  it('el fijo bajado conserva su reparto: de CUENTA, sin promociones, con su marca y sólo en A y B', () => {
    const r = leerReparto(guardado([cincuenta, fijo(170)]).filas.find(f => f.id === 'f170')!.reparto)!
    expect(r).toMatchObject({ alcance: 'CUENTA', conPromociones: false, guardaLoQueCabe: true })
    expect(Object.keys(r.renglones).sort()).toEqual(['A', 'B'])
  })

  it('el exceso de la cuenta nunca recorta el fijo bajado (sale de lo que se re-deriva)', () => {
    const { montosRederivados } = importesDeLasFilas(renglones, [cincuenta, fijo(170), ochenta])
    expect(montosRederivados.get('f170')).toBe(60)
    expect(montosRederivados.get('p80')).toBe(80)
  })

  it('regresión: sin combo que lo estorbe, un fijo de $170 que cabe se queda en $170', () => {
    const g = guardado([fijo(170)])
    expect(Number(g.filas[0].amount)).toBe(170)
    expect(cobra(g)).toBe(130)
  })

  it('regresión: el fijo de ANTES (sin la marca) conserva su importe, como cualquier fila de una cuenta abierta al publicar', () => {
    const { montosRederivados } = importesDeLasFilas(renglones, [cincuenta, fijo(170, deAntes())])
    expect(montosRederivados.has('f170')).toBe(false)
  })
})
