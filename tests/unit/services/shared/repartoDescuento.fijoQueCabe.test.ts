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
  nuevoRepartoDeCuenta,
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

  // Codex r1 #1 (D6): el exceso de toda la cuenta se medía con el importe viejo del fijo (que ya no cabía) y recortaba de más el % de
  // cuenta; repetir el cálculo lo regresaba. Ahora el resultado es un punto fijo: el mismo al calcularlo otra vez.
  it('Codex r1 #1: anular un plato no deja el % de cuenta recortado por un fijo que ya no cabe (y recalcular da lo mismo)', () => {
    const plato = (id: string, cat: string) => rp(id, 100, `p${id}`, cat)
    const [a, b, c, d] = [plato('A', 'X'), plato('B', 'Y'), plato('C', 'X'), plato('D', 'X')]
    const en = (min: number) => new Date(`2026-12-09T10:0${min}:00Z`)
    const fijoDe = (id: string, renglon: string, amount: number, min: number): FilaParaReparto => ({
      id,
      type: 'FIXED_AMOUNT',
      value: 100,
      amount,
      appliedToItemIds: [],
      reparto: nuevoRepartoDirigido(amount, { [renglon]: amount }, { espejo: false, guardaLoQueCabe: true }),
      createdAt: en(min),
    })
    const filas: FilaParaReparto[] = [
      fijoDe('fD', 'D', 100, 0),
      {
        id: 'p50',
        type: 'PERCENTAGE',
        value: 50,
        amount: 150,
        appliedToItemIds: [],
        reparto: nuevoRepartoDirigido(
          150,
          { A: 100, C: 100 },
          { espejo: false, ambito: { productos: [], categorias: ['X'] }, ambitoPorRenglon: { A: true, B: false, C: true, D: true } },
        ),
        createdAt: en(1),
      },
      fijoDe('fA', 'A', 25, 2),
      {
        id: 'c30',
        type: 'PERCENTAGE',
        value: 30,
        amount: 120,
        appliedToItemIds: [],
        reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: {} },
        createdAt: en(3),
      },
    ]
    // CAJERA · TPV SOLA → MESAS: con los cuatro platos la cuenta queda en $5.
    expect(guardado([a, b, c, d], filas).descuento).toBe(395)
    // Anula C: el 50 % pasa a cubrir A entera, el fijo de A no cabe ($0) y el 30 % de $300 ($90) cabe en B. Cuenta: $10 (no $25).
    const anulado = guardado([a, b, d], filas)
    expect(anulado.montosRederivados.get('fA')).toBe(0)
    expect(anulado.montosRederivados.get('c30')).toBe(90)
    expect(anulado.descuento).toBe(290)
    for (const x of anulado.filas) expect(suma(x.reparto)).toBe(aCentavos(x.amount))
    // Otra pasada con lo guardado (la siguiente ronda) da lo mismo.
    const otra = guardado([a, b, d], anulado.filas)
    expect(otra.descuento).toBe(290)
    expect(otra.filas.map(f => aCentavos(f.amount))).toEqual(anulado.filas.map(f => aCentavos(f.amount)))
  })
})

/**
 * hz:a3cf9914:D15 — la cortesía CON tope dada sin red cubre sólo lo que la caja veía (`base`). MESERO la da sobre A ($40); otra caja
 * agrega B ($90) y luego anula A: sin la marca, los $40 seguían en la cabecera y la ronda nueva se cobraba a $50.
 */
describe('D15 · una fila de cuenta con base y la marca no se pasa a lo que no veía', () => {
  const vista = rp('A', 40, 'pA', 'X')
  const nueva = rp('B', 90, 'pB', 'X')
  const cortesia = (marca: boolean): FilaParaReparto => ({
    id: 'cortesia',
    type: 'COMP',
    value: 100,
    amount: 40,
    appliedToItemIds: [],
    reparto: nuevoRepartoDeCuenta({ conPromociones: true, base: ['A'], ...(marca ? { guardaLoQueCabe: true, tope: 40 } : {}) }),
    createdAt: new Date('2026-12-21T10:00:00Z'),
  })

  it('🔴 anulan lo que veía la caja ⇒ la cortesía baja a $0 y la ronda nueva se cobra entera; otra pasada da lo mismo', () => {
    expect(guardado([vista, nueva], [cortesia(true)]).descuento).toBe(40)
    const anulado = guardado([nueva], [cortesia(true)])
    expect(anulado.descuento).toBe(0)
    expect(leerReparto(anulado.filas[0].reparto)).toMatchObject({ base: ['A'], guardaLoQueCabe: true, renglones: {} })
    expect(guardado([nueva], anulado.filas).descuento).toBe(0)
  })

  it('anulan una parte ⇒ baja a lo que queda de lo visto', () => {
    const otraVista = rp('A2', 15, 'pA', 'X')
    const f = {
      ...cortesia(true),
      reparto: nuevoRepartoDeCuenta({ conPromociones: true, base: ['A', 'A2'], guardaLoQueCabe: true, tope: 40 }),
    }
    expect(guardado([otraVista, nueva], [f]).descuento).toBe(15)
  })

  // Codex r2 #1: bajaba y ya no volvía. MESERO · POS SOLO sin red: hasta $70 de cortesía sobre A ($100); otra caja tiene B y C ($50 c/u) y
  // un fijo de $60 de toda la cuenta puesto antes. Anula C, lo vuelve a agregar: los mismos productos deben lo mismo que al principio.
  it('🔴 Codex r2 #1: si el lugar regresa, la cortesía vuelve a lo que dio la mesa (los mismos productos deben lo mismo)', () => {
    const [a, b, c, otraVezC] = [rp('A', 100, 'pA', 'X'), rp('B', 50, 'pB', 'X'), rp('C', 50, 'pC', 'X'), rp('C2', 50, 'pC', 'X')]
    const fijoDeCuenta: FilaParaReparto = {
      id: 'fijo60',
      type: 'FIXED_AMOUNT',
      value: 60,
      amount: 60,
      appliedToItemIds: [],
      reparto: nuevoRepartoDeCuenta({ conPromociones: true }),
      createdAt: new Date('2026-12-21T09:59:00Z'),
    }
    const dada: FilaParaReparto = {
      ...cortesia(true),
      amount: 70,
      reparto: nuevoRepartoDeCuenta({ conPromociones: true, base: ['A'], guardaLoQueCabe: true, tope: 70 }),
    }
    const alLlegar = guardado([a, b, c], [fijoDeCuenta, dada])
    expect(alLlegar.descuento).toBe(130)
    // Sin C, el fijo ocupa $40 de A: la cortesía cubre los $60 que A todavía debía (A queda gratis y B debe $30).
    const sinC = guardado([a, b], alLlegar.filas)
    expect(sinC.descuento).toBe(120)
    const deRegreso = guardado([a, b, otraVezC], sinC.filas)
    expect(deRegreso.descuento).toBe(130)
    for (const r of [alLlegar, sinC, deRegreso]) for (const f of r.filas) expect(suma(f.reparto)).toBe(aCentavos(f.amount))
    // Nunca pasa de lo que dio la mesa, aunque quede lugar de sobra.
    expect(guardado([a, b, otraVezC], [deRegreso.filas[1]]).descuento).toBe(70)
  })

  // Junto con hz:39c8d06e:D4 (el premio de sellos en % entra a la cascada de los %): la cortesía es un importe, no un %, así que no baja la
  // base del 20 % que viene después; el premio sí ($200 - $20 ⇒ $36). Si anulan lo que veía la caja, sólo ella se va.
  it.each([
    ['la cortesía antes del premio', 1, 2],
    ['el premio antes de la cortesía', 2, 1],
  ])('con un premio en %% y un 20 %% después · %s', (_orden, minutoCortesia, minutoPremio) => {
    const en = (min: number) => new Date(Date.UTC(2026, 11, 22, 10, min))
    const [a, b] = [rp('A', 100, 'pA', 'X'), rp('B', 100, 'pB', 'X')]
    const deCuenta = (
      id: string,
      type: string,
      value: number,
      amount: number,
      min: number,
      naceDePorcentaje: boolean,
    ): FilaParaReparto => ({
      id,
      type,
      value,
      amount,
      appliedToItemIds: [],
      reparto: nuevoRepartoDeCuenta({ conPromociones: naceDePorcentaje, naceDePorcentaje }),
      createdAt: en(min),
    })
    const filas = [
      { ...cortesia(true), createdAt: en(minutoCortesia) },
      deCuenta('premio', 'FIXED_AMOUNT', 20, 20, minutoPremio, true),
      deCuenta('c20', 'PERCENTAGE', 20, 36, 3, false),
    ]
    const importes = (r: ReturnType<typeof guardado>) => Object.fromEntries(r.filas.map(f => [f.id, Number(f.amount)]))
    const alLlegar = guardado([a, b], filas)
    expect(importes(alLlegar)).toEqual({ cortesia: 40, premio: 20, c20: 36 })
    const anulado = guardado([b], alLlegar.filas)
    expect(importes(anulado)).toEqual({ cortesia: 0, premio: 20, c20: 16 })
    const deRegreso = guardado([a, b], anulado.filas)
    expect(importes(deRegreso)).toEqual({ cortesia: 40, premio: 20, c20: 36 })
    for (const r of [alLlegar, anulado, deRegreso]) for (const f of r.filas) expect(suma(f.reparto)).toBe(aCentavos(f.amount))
  })

  it('control: una fila de cuenta sin la marca conserva su importe, como siempre', () => {
    expect(nuevoRepartoDeCuenta({ conPromociones: true })).not.toHaveProperty('guardaLoQueCabe')
    expect(guardado([nueva], [cortesia(false)]).descuento).toBe(40)
  })
})
