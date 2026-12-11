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

const cobra = (g: { descuento: number }, total = 300) => Math.round((total - g.descuento) * 100) / 100
const importeDe = (g: { filas: FilaParaReparto[] }, id: string) => Number(g.filas.find(f => f.id === id)!.amount)
const todoCuadra = (g: { descuento: number; filas: FilaParaReparto[] }) => {
  for (const f of g.filas) expect([f.id, reparte(f.reparto)]).toEqual([f.id, aCentavos(f.amount)])
  expect(factura(g.descuento, g.filas).motivos).toEqual([])
}

describe('🔴 hz:39c8d06e:D5 — un fijo de toda la cuenta no cae en el combo: cede el % (W7 A1) y, si ni así cabe, guarda lo que reparte', () => {
  it('50 % y luego $170 fijos ⇒ el fijo conserva $170, el 50 % cede a $30, la mesa cobra el combo ($100) y la factura sale (hoy $30 y no sale)', () => {
    const g = guardado([cincuenta, fijo(170)])
    expect([importeDe(g, 'c50'), importeDe(g, 'f170')]).toEqual([30, 170])
    expect(cobra(g)).toBe(100)
    todoCuadra(g)
  })

  it('la ficha: 50 % + $170 fijos + 80 % a A ⇒ el 80 % ya no rebaja nada ($0), la mesa sigue en $100 y la factura sale (hoy $0 y no sale)', () => {
    const g = guardado([cincuenta, fijo(170), ochenta])
    expect([importeDe(g, 'p80'), importeDe(g, 'c50'), importeDe(g, 'f170')]).toEqual([0, 30, 170])
    expect(cobra(g)).toBe(100)
    todoCuadra(g)
  })

  it('si ningún % puede ceder (un fijo de producto ya cubre A), el fijo de cuenta baja a lo que reparte en B ($100) y no vuelve a crecer', () => {
    const fijoA: FilaParaReparto = {
      id: 'fA',
      type: 'FIXED_AMOUNT',
      value: 100,
      amount: 100,
      appliedToItemIds: [],
      reparto: nuevoRepartoDirigido(100, { A: 100 }, { espejo: false, guardaLoQueCabe: true }),
      createdAt: t(1),
    }
    const g = guardado([fijoA, fijo(170)])
    expect(importeDe(g, 'f170')).toBe(100)
    expect(cobra(g)).toBe(100)
    todoCuadra(g)
    // Quitar el fijo de A: el de cuenta se queda en lo que guardó (no vuelve a $170), como el fijo de producto (D1 «A», 8-dic).
    const sinA = guardado([fijo(100)])
    expect(importeDe(sinA, 'f170')).toBe(100)
  })

  it('el fijo bajado conserva su reparto: de CUENTA, sin promociones, con su marca y sólo en B (A ya no tiene lugar)', () => {
    const fijoA: FilaParaReparto = {
      id: 'fA',
      type: 'FIXED_AMOUNT',
      value: 100,
      amount: 100,
      appliedToItemIds: [],
      reparto: nuevoRepartoDirigido(100, { A: 100 }, { espejo: false, guardaLoQueCabe: true }),
      createdAt: t(1),
    }
    const r = leerReparto(guardado([fijoA, fijo(170)]).filas.find(f => f.id === 'f170')!.reparto)!
    expect(r).toMatchObject({ alcance: 'CUENTA', conPromociones: false, guardaLoQueCabe: true })
    expect(Object.keys(r.renglones).sort()).toEqual(['B'])
  })

  it('regresión: sin combo que lo estorbe, un fijo de $170 que cabe se queda en $170', () => {
    const g = guardado([fijo(170)])
    expect(importeDe(g, 'f170')).toBe(170)
    expect(cobra(g)).toBe(130)
  })

  it('regresión: el fijo de ANTES (sin la marca) conserva su importe; ahora el % cede y su reparto cuadra', () => {
    const g = guardado([cincuenta, fijo(170, deAntes())])
    expect([importeDe(g, 'c50'), importeDe(g, 'f170')]).toEqual([30, 170])
    todoCuadra(g)
  })
})

describe('🔴 hz:39c8d06e:D5 — revisión independiente: el fijo de cuenta no se encoge para siempre', () => {
  const sinCombo = [A, B]
  const guardadoSin = (filas: FilaParaReparto[]) => {
    const { montosRederivados, descuento } = importesDeLasFilas(sinCombo, filas)
    return { descuento, filas: conMontos(filas, montosRederivados) }
  }

  it('H2 · SIN combo: 50 % + $90 fijos + 80 % a A ⇒ cede el 80 % (a $50) y el fijo conserva $90, igual que develop; al quitar el 80 % la mesa vuelve a $10', () => {
    const fijo90 = { ...fijo(90), value: 90 }
    const g = guardadoSin([cincuenta, fijo90, ochenta])
    expect([importeDe(g, 'p80'), importeDe(g, 'f170')]).toEqual([50, 90])
    expect(cobra(g, 200)).toBe(0)
    expect(cobra(guardadoSin([cincuenta, fijo90]), 200)).toBe(10)
  })

  it('H1 · con combo: el fijo de cuenta va a los renglones de HOY; una ronda nueva le hace lugar y agregar un % de producto no sube la cuenta', () => {
    const P1 = prod('P1', 80)
    const P2 = prod('P2', 50)
    const P4 = prod('P4', 120)
    const conRonda = [P1, P2, P4, K1, K2]
    const g = (filas: FilaParaReparto[]) => {
      const { montosRederivados, descuento } = importesDeLasFilas(conRonda, filas)
      return { descuento, filas: conMontos(filas, montosRederivados) }
    }
    // «$150 fijos» guardado como lo dejó la ronda de antes (sólo P1 y P2: $130), luego otra ronda (P4), 50 % y 100 % a P1 y P2.
    const f150 = { ...fijo(130), id: 'f150', value: 150, createdAt: t(1) }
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
    const antes = g([f150, c50])
    const despues = g([f150, c50, cien])
    expect(cobra(antes, 350)).toBe(100)
    expect(cobra(despues, 350)).toBeLessThanOrEqual(cobra(antes, 350))
    expect(importeDe(despues, 'f150')).toBe(130)
  })
})
