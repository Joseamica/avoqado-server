/**
 * hz:2a215c44:D6 — un fijo dirigido del motor (D1: «guarda lo que le cabe») que una ronda deja sin lugar para un centavo baja su
 * importe a lo que reparte, en la regla única de los recalculadores. Antes la cabecera conservaba el centavo que ningún renglón
 * recibía y la factura con IVA mezclado se bloqueaba. El 2×1 de «Monto fijo» (R10) no lleva la marca y sigue como hoy.
 */
import { descuentoDeCuentaPorRenglon } from '@/services/fiscal/descuentoPorRenglon'
import {
  aCentavos,
  importesDeLasFilas,
  leerReparto,
  nuevoRepartoDirigido,
  repartosDeLaOrden,
  type FilaParaReparto,
} from '@/services/shared/repartoDescuento'

const rp = (id: string, total: number, productId: string, categoryId: string) => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null,
  productId,
  product: { categoryId },
})

// CAJERA · TPV SOLA → MESAS: A de $100.04 (categoría X) y B de $100 (categoría Y).
const A = rp('A', 100.04, 'pA', 'X')
const B = rp('B', 100, 'pB', 'Y')
// MESERO agrega C de $100.03, de la misma categoría que A y con otra tasa de IVA.
const C = rp('C', 100.03, 'pC', 'X')

const porcentaje: FilaParaReparto = {
  id: 'p10',
  type: 'PERCENTAGE',
  value: 10,
  amount: 10,
  appliedToItemIds: [],
  reparto: nuevoRepartoDirigido(
    10,
    { A: 100.04 },
    { espejo: false, ambito: { productos: [], categorias: ['X'] }, ambitoPorRenglon: { A: true, B: false } },
  ),
  createdAt: new Date('2026-12-09T10:00:00Z'),
}

/** Lo que escribe el motor desde D6 para un fijo de producto: guarda lo que le cabe ($90.04) y lo declara. */
const fijo = (amount: number, marca: boolean): FilaParaReparto => ({
  id: 'f100',
  type: 'FIXED_AMOUNT',
  value: 100,
  amount,
  appliedToItemIds: [],
  reparto: nuevoRepartoDirigido(amount, { A: amount }, { espejo: false, ...(marca ? { guardaLoQueCabe: true } : {}) }),
  createdAt: new Date('2026-12-09T10:01:00Z'),
})

const conMontos = (filas: FilaParaReparto[], montos: ReadonlyMap<string, number>) =>
  filas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f))

/** Lo que la sincronización guarda y la factura lee. */
const guardado = (renglones: ReturnType<typeof rp>[], filas: FilaParaReparto[]) => {
  const { montosRederivados, descuento } = importesDeLasFilas(renglones, filas)
  const finales = conMontos(filas, montosRederivados)
  const repartos = repartosDeLaOrden(renglones, finales, { rederivadas: new Set(montosRederivados.keys()) })
  return { montosRederivados, descuento, filas: finales.map(f => ({ ...f, reparto: repartos.get(f.id) ?? f.reparto })) }
}

const suma = (reparto: unknown) => Object.values(leerReparto(reparto)?.renglones ?? {}).reduce((s, c) => s + c, 0)

const factura = (cabecera: number, filas: Array<{ amount: unknown; reparto?: unknown }>) =>
  descuentoDeCuentaPorRenglon({
    cabeceraCents: aCentavos(cabecera),
    renglones: [
      { llave: 'A', propioEnCabeceraCents: 0, vivo: { grupoIva: '16', disponibleCents: 10004 } },
      { llave: 'B', propioEnCabeceraCents: 0, vivo: { grupoIva: '16', disponibleCents: 10000 } },
      { llave: 'C', propioEnCabeceraCents: 0, vivo: { grupoIva: '0', disponibleCents: 10003 } },
    ],
    filas,
  })

describe('🔴 hz:2a215c44:D6 — un fijo que llena su producto no pierde un centavo al agregar una ronda', () => {
  it('antes de la ronda: el 10 % pone $10.00 en A y el fijo cabe entero ($90.04)', () => {
    const { descuento, montosRederivados, filas } = guardado([A, B], [porcentaje, fijo(90.04, true)])
    expect(descuento).toBe(100.04)
    expect(montosRederivados.has('f100')).toBe(false)
    expect(suma(filas.find(f => f.id === 'f100')!.reparto)).toBe(9004)
  })

  it('la ronda le quita un centavo: el fijo baja a lo que reparte ($90.03) y la cabecera con él', () => {
    const { descuento, montosRederivados, filas } = guardado([A, B, C], [porcentaje, fijo(90.04, true)])
    expect(montosRederivados.get('p10')).toBe(20.01)
    expect(montosRederivados.get('f100')).toBe(90.03)
    expect(descuento).toBe(110.04)
    const f = filas.find(x => x.id === 'f100')!
    // Sigue DIRIGIDO a A y con su marca: re-derivar su importe no lo vuelve un descuento de cuenta.
    expect(leerReparto(f.reparto)).toMatchObject({ alcance: 'DIRIGIDO', renglones: { A: 9003 }, guardaLoQueCabe: true })
    for (const x of filas) expect(suma(x.reparto)).toBe(aCentavos(x.amount))
  })

  it('la factura cuadra con IVA mezclado (antes se bloqueaba por el centavo sin repartir)', () => {
    const { descuento, filas } = guardado([A, B, C], [porcentaje, fijo(90.04, true)])
    expect(factura(descuento, filas)).toEqual({ porLlave: { A: 10004, C: 1000 }, motivos: [] })
  })

  it('nunca crece: con el fijo ya en $90.03, quitar la ronda no lo regresa a $90.04 (D1, «A»)', () => {
    const { descuento, montosRederivados } = guardado([A, B], [porcentaje, fijo(90.03, true)])
    expect(montosRederivados.has('f100')).toBe(false)
    expect(descuento).toBe(100.03)
  })

  it('control R10: un fijo dirigido SIN la marca (el 2×1 de «Monto fijo», o uno de antes de D6) conserva su importe, como hoy', () => {
    const { descuento, montosRederivados } = guardado([A, B, C], [porcentaje, fijo(90.04, false)])
    expect(montosRederivados.has('f100')).toBe(false)
    expect(descuento).toBe(110.05)
  })

  it('el exceso de toda la cuenta sigue saliendo sólo de lo que se re-deriva, nunca del fijo', () => {
    // A sola y llena: el 10 % ($10.00) y el fijo ($90.04) ya topan; un 100 % de cuenta más nuevo no cabe y el exceso sale de él.
    const cuenta: FilaParaReparto = {
      id: 'c100',
      type: 'PERCENTAGE',
      value: 100,
      amount: 0,
      appliedToItemIds: [],
      reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: {} },
      createdAt: new Date('2026-12-09T10:02:00Z'),
    }
    const { montosRederivados, descuento } = guardado([A], [porcentaje, fijo(90.04, true), cuenta])
    expect(montosRederivados.has('f100')).toBe(false)
    expect(montosRederivados.get('c100')).toBe(0)
    expect(descuento).toBe(100.04)
  })
})
