/**
 * W7 A1, rediseño B (decisión (ii) del founder, 12-nov): prueba DIFERENCIAL contra `origin/develop` (61125d8e0).
 *
 * - `recorteDeFila`: fuera de una cuenta LLENA (Σ filas < Σ renglones, antes del recorte) el recorte nuevo da EXACTAMENTE lo mismo que
 *   el de develop, en miles de cuentas generadas. Dentro de una llena sólo cambia un caso: un % de ámbito topado que conserva un
 *   renglón con valor se recorta en vez de retirarse.
 * - `importesDeLasFilas`: sin exceso (Σ filas re-derivadas ≤ Σ renglones) da lo mismo que develop, centavo a centavo, salvo un %
 *   dirigido que no cabe en SU ámbito (D1, Codex r3 #1): ése guarda sólo lo que de verdad se le reparte; y un % de CUENTA, que desde
 *   hz:feb65e93:D1 va sobre lo que les queda a los renglones sin promoción después de su descuento propio y de todo lo dirigido (sólo
 *   las filas con la marca `sobreLoRebajado`: las de antes siguen centavo a centavo como develop), en cascada por fecha (founder, 9-dic).
 *
 * Las dos funciones de develop están copiadas TAL CUAL como oráculo (sólo cambian sus nombres); las piezas que usan no cambiaron.
 */
import { Prisma } from '@prisma/client'
import {
  aCentavos,
  aportacionCents,
  cuentaLlena,
  enAmbito,
  estaRegalado,
  importesDeLasFilas,
  leerReparto,
  nuevoRepartoDeCuenta,
  nuevoRepartoDirigido,
  recorteDeFila,
  repartosDeLaOrden,
  seRecalculaComoPorcentajeDeCuenta,
  seRecalculaDentroDeSuAmbito,
  type FilaParaRecorte,
  type FilaParaReparto,
  type Recorte,
  type RenglonParaReparto,
  type RenglonQueCambia,
  type RepartoDescuento,
} from '@/services/shared/repartoDescuento'

// ── oráculos: develop 61125d8e0, src/services/shared/repartoDescuento.ts, copiados sin cambios ──────────────────────────────────
const aPesosRedondeados = (x: number) => Math.round(x * 100) / 100

function importesDeDevelop(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
): { montosRederivados: Map<string, number>; descuento: number } {
  const suma = (lista: RenglonParaReparto[]) => lista.filter(x => !estaRegalado(x)).reduce((s, x) => s + Number(x.total ?? 0), 0)
  const baseDeCuenta = suma(renglones.filter(x => !x.orderPromotionId))
  const montosRederivados = new Map<string, number>()
  let descuento = 0
  for (const fila of filas) {
    let base: number | null = null
    if (seRecalculaComoPorcentajeDeCuenta(fila)) base = baseDeCuenta
    else if (seRecalculaDentroDeSuAmbito(fila)) {
      const ambito = leerReparto(fila.reparto)!.ambito!
      base = suma(renglones.filter(x => enAmbito(x, ambito)))
    }
    const tope = leerReparto(fila.reparto)?.tope ?? null
    if (base === null) {
      descuento += Number(fila.amount)
      continue
    }
    const calculado = aPesosRedondeados((base * Number(fila.value)) / 100)
    const monto = tope === null ? calculado : Math.min(calculado, tope)
    montosRederivados.set(fila.id, monto)
    descuento += monto
  }
  return { montosRederivados, descuento: aPesosRedondeados(descuento) }
}

/**
 * D2 (pizarrón hz:dcc49fe5:D2, 12-nov): el oráculo de develop con la ÚNICA diferencia buscada, escrita aparte en decimal exacto: el %
 * re-derivado en centavos, mitad hacia arriba (develop en pesos flotantes: 2.135 × 100 = 213.49999999999997 ⇒ $2.13 en vez de $2.14).
 */
function importesDeDevelopEnCentavos(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
): { montosRederivados: Map<string, number>; descuento: number } {
  const D = Prisma.Decimal
  const suma = (lista: RenglonParaReparto[]) =>
    lista.filter(x => !estaRegalado(x)).reduce((s, x) => s.plus(new D(String(x.total ?? 0))), new D(0))
  const baseDeCuenta = suma(renglones.filter(x => !x.orderPromotionId))
  const montosRederivados = new Map<string, number>()
  let descuento = new D(0)
  for (const fila of filas) {
    let base: Prisma.Decimal | null = null
    if (seRecalculaComoPorcentajeDeCuenta(fila)) base = baseDeCuenta
    else if (seRecalculaDentroDeSuAmbito(fila)) {
      const ambito = leerReparto(fila.reparto)!.ambito!
      base = suma(renglones.filter(x => enAmbito(x, ambito)))
    }
    const tope = leerReparto(fila.reparto)?.tope ?? null
    if (base === null) {
      descuento = descuento.plus(new D(String(fila.amount)))
      continue
    }
    const calculado = base.mul(String(fila.value)).div(100).toDecimalPlaces(2, D.ROUND_HALF_UP).toNumber()
    const monto = tope === null ? calculado : Math.min(calculado, tope)
    montosRederivados.set(fila.id, monto)
    descuento = descuento.plus(new D(String(monto)))
  }
  return { montosRederivados, descuento: descuento.toDecimalPlaces(2, D.ROUND_HALF_UP).toNumber() }
}

function recorteDeDevelop(fila: FilaParaRecorte, renglones: RenglonQueCambia[]): Recorte {
  const salen = new Map(renglones.map(r => [r.id, r] as const))
  const monto = aCentavos(fila.amount)
  const reparto = leerReparto(fila.reparto)
  const ids = fila.appliedToItemIds ?? []
  const recortar = (quita: number, nuevoReparto: RepartoDescuento | null): Recorte =>
    quita >= monto
      ? { accion: 'RETIRAR', quitaCents: monto }
      : {
          accion: 'RECORTAR',
          quitaCents: quita,
          amountCents: monto - quita,
          appliedToItemIds: ids.filter(id => !salen.has(id)),
          reparto: nuevoReparto,
        }
  if (reparto?.alcance === 'DIRIGIDO') {
    const destinos = Object.keys(reparto.renglones)
    const tocados = destinos.filter(id => salen.has(id))
    if (tocados.length === 0) return { accion: 'NADA' }
    if (tocados.length === destinos.length) return { accion: 'RETIRAR', quitaCents: monto }
    const quedan = destinos.filter(id => !salen.has(id))
    const quita = tocados.reduce((s, id) => s + reparto.renglones[id], 0)
    return recortar(quita, { ...reparto, renglones: Object.fromEntries(quedan.map(id => [id, reparto.renglones[id]] as const)) })
  }
  if (reparto) return { accion: 'NADA' }
  if (ids.length === 1 && fila.discountId && salen.get(ids[0])?.appliedDiscountId === fila.discountId)
    return { accion: 'RETIRAR', quitaCents: monto }
  if (fila.isComp === true && fila.type === 'COMP' && !fila.discountId) {
    const tocados = ids.filter(id => salen.has(id))
    if (tocados.length === 0 || !tocados.every(id => salen.get(id)!.isCortesia)) return { accion: 'NADA' }
    if (tocados.length === ids.length) return { accion: 'RETIRAR', quitaCents: monto }
    const quita = tocados.reduce((s, id) => s + aCentavos(salen.get(id)!.discountAmount), 0)
    return recortar(quita, null)
  }
  return { accion: 'NADA' }
}

// ── generador determinista ──────────────────────────────────────────────────────────────────────────────────────────────────────
function mulberry32(semilla: number) {
  let a = semilla
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function cuentaAlAzar(azar: () => number) {
  const entero = (min: number, max: number) => min + Math.floor(azar() * (max - min + 1))
  const pesos = (maxCents: number) => entero(0, maxCents) / 100
  const n = entero(2, 5)
  const renglones: RenglonParaReparto[] = Array.from({ length: n }, (_, i) => {
    const total = azar() < 0.1 ? 0 : pesos(20000)
    const cortesia = azar() < 0.1
    const promo = azar() < 0.1 // también regalada: una promoción que después se da de cortesía
    const propio = cortesia ? total : azar() < 0.15 ? Math.min(total, pesos(5000)) : 0
    const sinProducto = azar() < 0.05 // «Otro importe»: nunca entra a un ámbito
    return {
      id: `r${i}`,
      total,
      discountAmount: propio,
      orderPromotionId: promo ? 'op' : null,
      isCortesia: cortesia,
      productId: sinProducto ? null : `p${i}`,
      product: sinProducto ? null : { categoryId: azar() < 0.6 ? 'c1' : 'c2' },
    }
  })
  const ids = renglones.map(r => r.id)
  const algunos = () => ids.filter(() => azar() < 0.6)
  const centavosPara = (lista: string[]) => Object.fromEntries(lista.map(id => [id, entero(0, 9000)] as const))
  const filas: FilaParaRecorte[] = Array.from({ length: entero(1, 4) }, (_, k) => {
    const id = `f${k}`
    const createdAt = new Date(Date.UTC(2026, 10, 1, 0, 0, k))
    const amount = pesos(15000)
    const tipo = entero(0, 6)
    const destinos = algunos().length > 0 ? algunos() : [ids[0]]
    if (tipo === 0) {
      // % de ámbito (re-derivable), a veces con tope del catálogo.
      const tope = azar() < 0.2 ? pesos(3000) : undefined
      const reparto = {
        v: 1,
        alcance: 'DIRIGIDO',
        conPromociones: null,
        espejo: false,
        renglones: centavosPara(destinos),
        ambito: { productos: [], categorias: ['c1'] },
        ...(tope !== undefined ? { tope } : {}),
      }
      return { id, type: 'PERCENTAGE', value: entero(1, 50), amount, appliedToItemIds: [], reparto, createdAt }
    }
    if (tipo === 1) {
      // Dirigida fija (premio, 2×1), a veces espejo.
      const espejo = azar() < 0.3
      return {
        id,
        type: 'FIXED_AMOUNT',
        value: amount,
        amount,
        appliedToItemIds: espejo ? destinos : [],
        reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo, renglones: centavosPara(destinos) },
        createdAt,
      }
    }
    if (tipo === 2) {
      return {
        id,
        type: azar() < 0.5 ? 'PERCENTAGE' : 'FIXED_AMOUNT',
        value: entero(1, 50),
        amount,
        appliedToItemIds: [],
        reparto: nuevoRepartoDeCuenta({
          conPromociones: azar() < 0.5,
          base: azar() < 0.3 ? destinos : null,
          tope: azar() < 0.2 ? pesos(3000) : null,
          sobreLoRebajado: azar() < 0.7, // hz:feb65e93:D1: también filas de antes, que deben seguir igual que develop
          naceDePorcentaje: azar() < 0.4, // hz:39c8d06e:D4: un premio de sellos en % (en una fila que ya es % no cambia nada)
        }),
        createdAt,
      }
    }
    if (tipo === 5) {
      // Cortesía moderna de la terminal: COMP espejo con reparto, sin discountId.
      return {
        id,
        type: 'COMP',
        value: 100,
        amount,
        appliedToItemIds: destinos,
        reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: true, renglones: centavosPara(destinos) },
        isComp: true,
        discountId: null,
        createdAt,
      }
    }
    if (tipo === 3) {
      // Espejo viejo sin reparto ligado al descuento del renglón.
      return { id, type: 'PERCENTAGE', value: 10, amount, appliedToItemIds: [destinos[0]], reparto: null, discountId: 'd1', createdAt }
    }
    if (tipo === 4) {
      // Cortesía vieja de «Cobrar» (COMP sin discountId).
      return { id, type: 'COMP', value: 100, amount, appliedToItemIds: destinos, reparto: null, isComp: true, discountId: null, createdAt }
    }
    return {
      id,
      type: 'FIXED_AMOUNT',
      value: amount,
      amount,
      appliedToItemIds: [],
      reparto: nuevoRepartoDirigido(amount, {}, { espejo: false }),
      createdAt,
    }
  })
  if (azar() < 0.35) {
    const falta = renglones.reduce((s, r) => s + aCentavos(r.total), 0) - filas.reduce((s, f) => s + aCentavos(f.amount), 0)
    if (falta > 0)
      filas.push({
        id: 'justa',
        type: 'FIXED_AMOUNT',
        value: falta / 100,
        amount: falta / 100,
        appliedToItemIds: [],
        reparto: nuevoRepartoDeCuenta({ conPromociones: true }),
        createdAt: new Date(Date.UTC(2026, 10, 1, 0, 1, 0)),
      })
  }
  const cambian: RenglonQueCambia[] = ids
    .filter(() => azar() < 0.4)
    .map(id => {
      const r = renglones.find(x => x.id === id)!
      return {
        id,
        appliedDiscountId: azar() < 0.3 ? 'd1' : null,
        isCortesia: azar() < 0.3 || !!r.isCortesia,
        discountAmount: r.discountAmount,
      }
    })
  return {
    renglones,
    filas,
    cambian: cambian.length > 0 ? cambian : [{ id: ids[0], appliedDiscountId: null, isCortesia: false, discountAmount: 0 }],
  }
}

const CASOS = 20_000

describe('W7 A1 · diferencial contra develop (61125d8e0)', () => {
  it(`recorteDeFila: en ${CASOS.toLocaleString('es-MX')} cuentas generadas NO llenas, el recorte nuevo = el de develop, fila por fila`, () => {
    const azar = mulberry32(20261112)
    let comparadas = 0
    let llenas = 0
    for (let i = 0; i < CASOS; i++) {
      const { renglones, filas, cambian } = cuentaAlAzar(azar)
      const llena = cuentaLlena(renglones, filas)
      if (llena) {
        llenas++
        continue
      }
      for (const fila of filas) {
        expect({ caso: i, fila: fila.id, recorte: recorteDeFila(fila, cambian, { vivos: renglones, cuentaLlena: false }) }).toEqual({
          caso: i,
          fila: fila.id,
          recorte: recorteDeDevelop(fila, cambian),
        })
        comparadas++
      }
    }
    // Que el generador de verdad ejercite los dos lados.
    expect(comparadas).toBeGreaterThan(20_000)
    expect(llenas).toBeGreaterThan(100)
  })

  it(`recorteDeFila: dentro de una cuenta llena sólo cambia el % de ámbito topado con un renglón con valor; todo lo demás = develop`, () => {
    const azar = mulberry32(7)
    let distintas = 0
    let exactas = 0
    for (let i = 0; i < CASOS; i++) {
      const { renglones, filas, cambian } = cuentaAlAzar(azar)
      if (!cuentaLlena(renglones, filas)) continue
      const techo = renglones.reduce((s, r) => s + aCentavos(r.total), 0)
      if (filas.reduce((s, f) => s + aCentavos(f.amount), 0) === techo) exactas++
      for (const fila of filas) {
        const nuevo = recorteDeFila(fila, cambian, { vivos: renglones, cuentaLlena: true })
        const viejo = recorteDeDevelop(fila, cambian)
        if (JSON.stringify(nuevo) === JSON.stringify(viejo)) continue
        distintas++
        // La única diferencia permitida: develop retira y el nuevo recorta a $0 un % de ámbito.
        expect(seRecalculaDentroDeSuAmbito(fila)).toBe(true)
        expect(viejo.accion).toBe('RETIRAR')
        expect(nuevo).toMatchObject({ accion: 'RECORTAR', amountCents: 0, quitaCents: aCentavos(fila.amount) })
      }
    }
    expect(distintas).toBeGreaterThan(0)
    expect(exactas).toBeGreaterThan(1_000) // Codex r8: también cuentas EXACTAMENTE llenas, no sólo excedidas
  })

  it(`importesDeLasFilas: en ${CASOS.toLocaleString('es-MX')} cuentas generadas SIN exceso, los importes y la cabecera = develop salvo el medio centavo de D2, el tope del ámbito de D1 y el % de cuenta sobre lo rebajado`, () => {
    const azar = mulberry32(12112026)
    let sinExceso = 0
    let medioCentavo = 0
    let topadas = 0
    let deCuenta = 0
    let premiosQueBajan = 0
    const enLaBase = (reparto: Record<string, number> | undefined, base: ReadonlySet<string>) =>
      Object.entries(reparto ?? {}).reduce((s, [id, c]) => s + (base.has(id) ? c : 0), 0)
    for (let i = 0; i < CASOS; i++) {
      const { renglones, filas } = cuentaAlAzar(azar)
      const exacto = importesDeDevelopEnCentavos(renglones, filas)
      const techo = renglones.reduce((s, r) => s + aCentavos(r.total), 0)
      const suma = filas.reduce((s, f) => s + aCentavos(exacto.montosRederivados.get(f.id) ?? f.amount), 0)
      if (suma > techo) continue
      sinExceso++
      const nuevo = importesDeLasFilas(renglones, filas)
      // D1 (Codex r3 #1): la ÚNICA otra diferencia permitida es un % dirigido que no cabe en SU ámbito (aunque la cuenta no se
      // pase): se topa a lo que de verdad se le reparte. Develop guardaba de más y su reparto quedaba incompleto (el CFDI lo rechaza).
      const rederivadas = new Set(exacto.montosRederivados.keys())
      const colocado = (montos: Map<string, number>) => {
        const finales = repartosDeLaOrden(
          renglones,
          filas.map(f => (montos.has(f.id) ? { ...f, amount: montos.get(f.id)! } : f)),
          { rederivadas },
        )
        return (id: string) => Object.values(finales.get(id)?.renglones ?? {}).reduce((s, c) => s + c, 0)
      }
      const colocadoConDevelop = colocado(exacto.montosRederivados)
      const colocadoConNuevo = colocado(nuevo.montosRederivados)
      // hz:feb65e93:D1: la base de un % de cuenta = Σ, en los renglones sin promoción, lo que les queda después de su descuento propio y
      // de lo que les coloca lo DIRIGIDO no espejo (develop: Σ total sin lo regalado).
      const finalesNuevos = repartosDeLaOrden(
        renglones,
        filas.map(f => (nuevo.montosRederivados.has(f.id) ? { ...f, amount: nuevo.montosRederivados.get(f.id)! } : f)),
        { rederivadas },
      )
      const dirigidas = filas.filter(f => {
        const r = leerReparto(f.reparto)
        return r?.alcance === 'DIRIGIDO' && !r.espejo
      })
      const baseDeCuenta = renglones
        .filter(x => !x.orderPromotionId)
        .reduce((s, x) => s + aportacionCents(x) - dirigidas.reduce((d, f) => d + (finalesNuevos.get(f.id)?.renglones[x.id] ?? 0), 0), 0)
      // Codex r1 #2 y r2 #1/#2: cada marcado, el % de esa base (con su tope), pero nunca más de lo que de verdad le cabe en SUS
      // destinos en el reparto canónico (en su turno, después de lo dirigido y de las filas de cuenta más viejas).
      // En cascada (founder, 9-dic): por fecha, cada marcado va sobre la base menos lo que guardaron los % de cuenta anteriores (las de
      // antes con su importe de develop, igual que aquí).
      const sinTope = new Map<string, number>()
      let yaRebajado = 0
      const ms = (f: (typeof filas)[number]) => (f.createdAt ? new Date(f.createdAt).getTime() : 0)
      const porFecha = (a: (typeof filas)[number], b: (typeof filas)[number]) => ms(a) - ms(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      const esPremioEnPorcentaje = (f: (typeof filas)[number]) =>
        !seRecalculaComoPorcentajeDeCuenta(f) && !!leerReparto(f.reparto)?.naceDePorcentaje
      const sinPromo = new Set(renglones.filter(x => !x.orderPromotionId).map(x => x.id))
      for (const f of filas.filter(x => seRecalculaComoPorcentajeDeCuenta(x) || esPremioEnPorcentaje(x)).sort(porFecha)) {
        if (esPremioEnPorcentaje(f)) {
          // hz:39c8d06e:D4: el premio en % baja la base de los que vienen después en lo que de verdad puso fuera de los combos.
          const puso = enLaBase(finalesNuevos.get(f.id)?.renglones, sinPromo)
          if (puso > 0) premiosQueBajan++
          yaRebajado += puso
          continue
        }
        if (!leerReparto(f.reparto)?.sobreLoRebajado) {
          yaRebajado += aCentavos(exacto.montosRederivados.get(f.id)!)
          continue
        }
        const tope = leerReparto(f.reparto)?.tope ?? null
        const pct = new Prisma.Decimal(Math.max(0, baseDeCuenta - yaRebajado))
          .mul(String(f.value))
          .div(100)
          .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
          .toNumber()
        const monto = tope === null ? pct : Math.min(pct, aCentavos(tope))
        sinTope.set(f.id, monto)
        yaRebajado += monto
      }
      const montosSinTope = new Map(nuevo.montosRederivados)
      for (const [id, cents] of sinTope) montosSinTope.set(id, cents / 100)
      const cabeConSinTope = colocado(montosSinTope)
      const esperadoDeCuenta = new Map([...sinTope].map(([id, cents]) => [id, Math.min(cents, cabeConSinTope(id))] as const))
      let quitado = 0
      for (const [id, monto] of exacto.montosRederivados) {
        const ahora = nuevo.montosRederivados.get(id)!
        const fila = filas.find(f => f.id === id)!
        if (esperadoDeCuenta.has(id)) {
          expect({ caso: i, fila: id, monto: aCentavos(ahora) }).toEqual({ caso: i, fila: id, monto: esperadoDeCuenta.get(id) })
          expect(aCentavos(ahora)).toBeLessThanOrEqual(aCentavos(monto)) // nunca rebaja más que develop
          expect({ caso: i, fila: id, colocado: colocadoConNuevo(id) }).toEqual({ caso: i, fila: id, colocado: aCentavos(ahora) }) // y cuadra
          if (aCentavos(ahora) < aCentavos(monto)) deCuenta++
          quitado += aCentavos(monto) - aCentavos(ahora)
          continue
        }
        if (aCentavos(ahora) === aCentavos(monto)) continue
        topadas++
        expect({ caso: i, fila: id, deAmbito: seRecalculaDentroDeSuAmbito(fila) }).toEqual({ caso: i, fila: id, deAmbito: true })
        expect(aCentavos(ahora)).toBeLessThan(aCentavos(monto))
        expect(colocadoConDevelop(id)).toBeLessThan(aCentavos(monto)) // con develop de verdad no cabía
        expect(colocadoConNuevo(id)).toBe(aCentavos(ahora)) // y ahora guarda exactamente lo que se reparte
        quitado += aCentavos(monto) - aCentavos(ahora)
      }
      expect({ caso: i, descuento: aCentavos(nuevo.descuento) }).toEqual({ caso: i, descuento: aCentavos(exacto.descuento) - quitado })
      // D2: contra develop, lo único distinto es un centavo MÁS de rebaja (el medio centavo que los pesos flotantes tiraban abajo).
      const viejo = importesDeDevelop(renglones, filas)
      for (const [id, monto] of exacto.montosRederivados) {
        const antes = viejo.montosRederivados.get(id)!
        if (aCentavos(monto) === aCentavos(antes)) continue
        medioCentavo++
        expect({ caso: i, fila: id, diferencia: aCentavos(monto) - aCentavos(antes) }).toEqual({ caso: i, fila: id, diferencia: 1 })
      }
    }
    expect(sinExceso).toBeGreaterThan(1_000)
    expect(medioCentavo).toBeGreaterThan(0)
    expect(topadas).toBeGreaterThan(0) // el generador de verdad ejercita el tope del ámbito
    expect(deCuenta).toBeGreaterThan(0) // y un % de cuenta sobre lo ya rebajado
    expect(premiosQueBajan).toBeGreaterThan(100) // y un premio en % que baja la base de los que siguen
  })

  // hz:39c8d06e:D4, la regla del founder dicha como propiedad: un premio de sellos del P % y un Q % de toda la cuenta cobran lo mismo en
  // cualquier orden (salvo centavos de redondeo), con combos y con un producto ya rebajado. El importe del premio lo pone el canje: P % de
  // lo que la cuenta debe en ese momento, y ahí se queda. La igualdad es de poner los dos una vez sobre la misma cuenta: con un FIJO de
  // cuenta anterior, un % con tope, o una cuenta que cambia después (un producto más, una cortesía, quitar el % y volver a ponerlo), el
  // orden sí cuenta, porque el premio no se recalcula y el % de cuenta ignora un fijo (founder, 9-dic). Lo que siempre vale es la regla: el
  // % va sobre lo que dejó el premio que se puso antes.
  // El redondeo: el reparto le da los centavos que sobran a los renglones con más fracción. Si todos caen del lado de los productos (o del
  // de los combos) se corren hasta un cuarto de los renglones, más el centavo del propio %. El caso 0 es el de Codex r1 #3 (4 centavos).
  it('premio del P % y Q % de toda la cuenta: en los dos órdenes se cobra lo mismo, y el segundo descuento nunca sube la cuenta', () => {
    const azar = mulberry32(22122026)
    const entero = (min: number, max: number) => min + Math.floor(azar() * (max - min + 1))
    const reloj = (k: number) => new Date(Date.UTC(2026, 11, 22, 0, 0, k))
    for (let i = 0; i < 5_000; i++) {
      const parejo = i === 0
      const cuantos = parejo ? 32 : azar() < 0.05 ? entero(5, 40) : entero(1, 4)
      const renglones: RenglonParaReparto[] = Array.from({ length: cuantos }, (_, k) => {
        const combo = parejo ? k >= 16 : azar() < 0.3 // su total ya es neto (`aportacionCents`): nunca lleva rebaja propia
        const total = parejo ? (combo ? 19.9 : 29.9) : entero(100, 50_000) / 100
        return {
          id: `r${k}`,
          total,
          discountAmount: !parejo && !combo && azar() < 0.2 ? entero(0, Math.floor(total * 50)) / 100 : 0,
          orderPromotionId: combo ? 'op' : null,
          isCortesia: false,
          productId: `p${k}`,
          product: { categoryId: 'c1' },
        }
      })
      // El descuento propio de un renglón va en su fila espejo, como en la caja.
      const propias: FilaParaRecorte[] = renglones
        .filter(r => Number(r.discountAmount) > 0)
        .map((r, k) => ({
          id: `espejo${k}`,
          type: 'FIXED_AMOUNT',
          value: Number(r.discountAmount),
          amount: Number(r.discountAmount),
          appliedToItemIds: [r.id],
          reparto: nuevoRepartoDirigido(r.discountAmount, { [r.id]: r.discountAmount }, { espejo: true }),
          createdAt: reloj(0),
        }))
      const subtotal = renglones.reduce((s, r) => s + aCentavos(r.total), 0)
      const debe = (filas: FilaParaRecorte[]) => subtotal - aCentavos(importesDeLasFilas(renglones, filas).descuento)
      const [p, q] = parejo ? [15, 50] : [entero(1, 90), entero(1, 90)]
      const premio = (sobreCents: number, k: number): FilaParaRecorte => {
        const amount = Math.round((sobreCents * p) / 100) / 100
        const reparto = nuevoRepartoDeCuenta({ conPromociones: true, naceDePorcentaje: true })
        return { id: 'premio', type: 'FIXED_AMOUNT', value: amount, amount, appliedToItemIds: [], reparto, createdAt: reloj(k) }
      }
      const deCuenta = (k: number): FilaParaRecorte => ({
        id: 'cuenta',
        type: 'PERCENTAGE',
        value: q,
        amount: 0,
        appliedToItemIds: [],
        reparto: nuevoRepartoDeCuenta({ conPromociones: false }),
        createdAt: reloj(k),
      })
      const sinNada = debe(propias)
      const premioPrimero = [...propias, premio(sinNada, 1)]
      const cuentaPrimero = [...propias, deCuenta(1)]
      const a = debe([...premioPrimero, deCuenta(2)])
      const b = debe([...cuentaPrimero, premio(debe(cuentaPrimero), 2)])
      expect({ caso: i, p, q, cerca: Math.abs(a - b) <= Math.ceil(cuantos / 4) + 1 }).toEqual({ caso: i, p, q, cerca: true })
      if (parejo) expect([a, b]).toEqual([47_400, 47_396])
      // Codex r2: contra una cuenta aparte, en centavos y sin tolerancia. Con el % primero, siempre; con el premio primero, si no hay combos.
      const pct = (base: number, cuanto: number) => Math.round((base * cuanto) / 100)
      const normales = renglones.filter(r => !r.orderPromotionId).reduce((t, r) => t + aCentavos(r.total) - aCentavos(r.discountAmount), 0)
      const trasElPorciento = sinNada - pct(normales, q)
      expect({ caso: i, b }).toEqual({ caso: i, b: trasElPorciento - pct(trasElPorciento, p) })
      const trasElPremio = sinNada - pct(sinNada, p)
      if (normales === sinNada) expect({ caso: i, a }).toEqual({ caso: i, a: trasElPremio - pct(trasElPremio, q) })
      expect([debe(cuentaPrimero), debe(premioPrimero)]).toEqual([trasElPorciento, trasElPremio])
      expect(a).toBeLessThanOrEqual(trasElPremio)
      expect(Math.min(a, b)).toBeGreaterThanOrEqual(0)
    }
  })
})
