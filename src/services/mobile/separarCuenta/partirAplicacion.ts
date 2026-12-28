// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { repartirProporcional } from '@/services/fiscal/ivaMath'
import { sigueSiendoLoSuyo, type CentavosDelCargo } from '@/services/shared/cargoPorRenglones'
import { aCentavos, leerReparto, porcentajeEnCentavos, type RepartoDescuento } from '@/services/shared/repartoDescuento'

/**
 * Partir una aplicación (R6-4): un descuento de cuenta o un cargo por servicio se parte entre la cuenta que se queda y la que se separa
 * con los centavos que CADA PRODUCTO ya tenía. Nadie recalcula ni mueve una parte a otro producto: la suma de las dos partes es la fila de
 * antes, al centavo, y volver a partir lo ya partido da exactamente las mismas piezas. Puro: sin base, sin reloj y sin ids nuevos (quien
 * escribe en la base los pone). `movidos` son los `OrderItem.id` que se van a la cuenta nueva.
 */

/** Lo mínimo que se lee de una fila de `OrderDiscount`; el resto de sus columnas viaja tal cual (copia ENTERA de la fila). */
export type FilaDescuento = {
  amount: unknown
  taxReduction: unknown
  appliedToItemIds: string[]
  /** El uso que ya se contó del cupón. La parte que sale NO lo copia (lo decide quien cuenta usos); la que se queda conserva el de antes. */
  usoContado: boolean
  aplicacionId: string | null
  nacioEnOrderId: string | null
  beneficiarioCustomerId: string | null
  reparto: unknown
}

/** Lo mínimo que se lee de una fila de `OrderServiceCharge`; el resto de sus columnas viaja tal cual (copia ENTERA de la fila). */
export type FilaCargo = {
  type: unknown
  value: unknown
  amount: unknown
  renglones: unknown
}

export type ParteDeDescuento<F extends FilaDescuento> = Omit<
  F,
  'amount' | 'taxReduction' | 'appliedToItemIds' | 'usoContado' | 'reparto'
> & {
  amount: number
  taxReduction: number
  appliedToItemIds: string[]
  usoContado: boolean
  reparto: RepartoDescuento
}

export type ParteDeCargo<F extends FilaCargo> = Omit<F, 'amount' | 'renglones'> & {
  amount: number
  renglones: CentavosDelCargo
}

const aPesos = (centavos: number) => centavos / 100
const suma = (mapa: Record<string, number>) => Object.values(mapa).reduce((s, c) => s + c, 0)
const tiene = (mapa: object, id: string) => Object.prototype.hasOwnProperty.call(mapa, id)

/** Un mapa por renglón → sus dos mitades: los que se quedan y los que se van. */
function partirMapa<T>(mapa: Record<string, T>, movidos: ReadonlySet<string>) {
  const queda: Record<string, T> = {}
  const sale: Record<string, T> = {}
  for (const [id, c] of Object.entries(mapa)) (movidos.has(id) ? sale : queda)[id] = c
  return { queda, sale }
}

/**
 * Parte un descuento entre lo que se queda y lo que se va. Cada parte queda DIRIGIDA (importes por producto, sin ámbito ni base) y
 * `guardaLoQueCabe`: lo que ya estaba son centavos de sus productos, ya no un % de la cuenta. Lanza si el reparto no se lee o no suma el
 * importe de la fila: partir algo que no cuadra dejaría dos filas que juntas no son la de antes.
 *
 * `bases`, sólo de un % que crece con lo que llega después (`esParteDePorcentaje`; `null` = no crece): lo que le quedaba a cada renglón en
 * el turno de este % (`basesDeLosPorcentajes`). Viaja con sus centavos y dice hasta cuándo valen. El que no recibió ni un centavo se guarda
 * con 0: ya estaba al separar, y si el recálculo lo tomara por agregado le daría el suyo y las dos cuentas ya no sumarían la de antes.
 *
 * `tasaPb`: la tasa de IVA de cada renglón en puntos base (16 % = 1600; sin IVA = 0). Sólo se usa la PRIMERA vez que se parte una
 * reducción de IVA (D16) que todavía no está guardada por renglón; si ya lo está (`reduccionPorRenglon`), se parte lo guardado. Pásala en
 * el orden de los renglones de la original (`createdAt`, `id`): el centavo que sobra va al primero.
 *
 * `valeCents`: el total de cada renglón que cobra (los combos sí, una cortesía no); sólo reparte lo que sobra del tope.
 */
export function partirDescuento<F extends FilaDescuento>(
  fila: F,
  movidos: ReadonlySet<string>,
  tasaPb: Record<string, number>,
  bases: Record<string, number> | null = null,
  valeCents: Record<string, number> = {},
): { queda: ParteDeDescuento<F>; sale: ParteDeDescuento<F> } {
  const reparto = leerReparto(fila.reparto)
  if (!reparto) throw new Error('partirDescuento: el reparto de la fila no se puede leer')
  const importeCents = aCentavos(fila.amount)
  if (suma(reparto.renglones) !== importeCents) {
    throw new Error(`partirDescuento: los renglones suman ${suma(reparto.renglones)} centavos y la fila dice ${importeCents}`)
  }

  const hoy = { ...Object.fromEntries(Object.keys(bases ?? {}).map(id => [id, 0] as const)), ...reparto.renglones }
  const renglones = partirMapa(hoy, movidos)

  // Los centavos de IVA que la fila restó (D16), por renglón: lo guardado se parte tal cual; si todavía no hay, se reparten una vez.
  const reduccionCents = aCentavos(fila.taxReduction)
  let reduccion: { queda: Record<string, number>; sale: Record<string, number> } | null = null
  if (reparto.reduccionPorRenglon) {
    if (suma(reparto.reduccionPorRenglon) !== reduccionCents) {
      throw new Error(
        `partirDescuento: la reducción de IVA guardada suma ${suma(reparto.reduccionPorRenglon)} centavos y la fila dice ${reduccionCents}`,
      )
    }
    reduccion = partirMapa(reparto.reduccionPorRenglon, movidos)
  } else if (reduccionCents > 0) {
    // Orden de las tasas (el de la original); los renglones sin tasa pesan 0 y van al final.
    const ids = [
      ...Object.keys(tasaPb).filter(id => tiene(reparto.renglones, id)),
      ...Object.keys(reparto.renglones).filter(id => !tiene(tasaPb, id)),
    ]
    if (ids.length === 0) throw new Error('partirDescuento: hay reducción de IVA y ningún renglón donde ponerla')
    const partes = repartirProporcional(
      reduccionCents,
      ids.map(id => reparto.renglones[id] * (tasaPb[id] ?? 0)),
    )
    reduccion = partirMapa(Object.fromEntries(ids.map((id, i) => [id, partes[i]] as const)), movidos)
  }
  // Se guarda lo de HOY de cada renglón. En un % va con lo que hoy le queda; lo guardado sin base (un 0 a propósito, `fundirPartesEnTx`)
  // sigue sin ella. En un fijo que ya se había separado, lo que hoy no cabe en nadie de su cuenta se reparte entre los que les falta
  // (hz:14c40593:D4): Σ = lo guardado de antes, también lo de un renglón que ya se fue, que se queda en la original.
  const sinBase = (id: string) => reparto.guardadoPorRenglon?.[id] !== undefined && reparto.basePorRenglon?.[id] === undefined
  const basesDeHoy = bases && Object.fromEntries(Object.entries(bases).filter(([id]) => !sinBase(id)))
  const antes = (!bases && reparto.guardadoPorRenglon) || hoy
  const falta = Object.entries(antes).filter(([id, c]) => c > (hoy[id] ?? 0))
  const noCupo = repartirProporcional(
    suma(antes) - suma(hoy),
    falta.map(([id, c]) => c - (hoy[id] ?? 0)),
  )
  const memoria = { ...hoy, ...Object.fromEntries(falta.map(([id], i) => [id, (hoy[id] ?? 0) + noCupo[i]] as const)) }
  const guardado = partirMapa(memoria, movidos)
  const basesPartidas = basesDeHoy && partirMapa(basesDeHoy, movidos)
  // Con sus centavos va el IVA que restan: el de hoy y, en lo que no cupo, lo que restaba entonces en la misma proporción.
  const previa = reparto.reduccionGuardadaPorRenglon ?? {}
  const ivaQueNoCupo = partirMapa(
    Object.fromEntries(falta.map(([id, c]) => [id, Math.round(((previa[id] ?? 0) * memoria[id]) / c)] as const)),
    movidos,
  )

  // El tope en pesos también se parte: lo que cada parte ya usa más lo que sobra, según lo que VALE cada cuenta y no lo que ya usó (la
  // que se lleva sólo un combo no ha usado nada). Σ = el tope; si nadie cobra, lo que sobra se queda en la original.
  const usado = [suma(renglones.queda), suma(renglones.sale)]
  const vale = partirMapa(valeCents, movidos)
  const sobra = repartirProporcional(Math.max(0, aCentavos(reparto.tope) - importeCents), [suma(vale.queda), suma(vale.sale)])
  const tope = { queda: usado[0] + sobra[0], sale: usado[1] + sobra[1] }

  // Sin ámbito, base ni «sobre lo rebajado»: cada parte ya es sus centavos por producto.
  const {
    base: _base,
    ambito: _ambito,
    ambitoPorRenglon: _porRenglon,
    tope: delCatalogo,
    sobreLoRebajado: _sobre,
    reduccionPorRenglon: _reduccion,
    guardadoPorRenglon: _guardado,
    basePorRenglon: _bases,
    reduccionGuardadaPorRenglon: _reduccionGuardada,
    ...resto
  } = reparto
  const parte = (cual: 'queda' | 'sale'): ParteDeDescuento<F> => {
    const suyos = renglones[cual]
    const suReduccion = reduccion?.[cual]
    const repartoDeLaParte: RepartoDescuento = {
      ...resto,
      alcance: 'DIRIGIDO',
      conPromociones: null,
      renglones: suyos,
      ...(delCatalogo === undefined ? {} : { tope: aPesos(tope[cual]) }),
      guardaLoQueCabe: true,
      ...(suReduccion ? { reduccionPorRenglon: suReduccion, reduccionGuardadaPorRenglon: { ...suReduccion, ...ivaQueNoCupo[cual] } } : {}),
      guardadoPorRenglon: guardado[cual],
      ...(basesPartidas ? { basePorRenglon: basesPartidas[cual] } : {}),
      ...(reparto.conPromociones ? { conCombos: true } : {}),
    }
    return {
      ...fila,
      amount: aPesos(suma(suyos)),
      taxReduction: aPesos(suReduccion ? suma(suReduccion) : 0),
      appliedToItemIds: fila.appliedToItemIds.filter(id => movidos.has(id) === (cual === 'sale')),
      // El uso del cupón no se copia a la parte que sale: lo cuenta quien separa (Task 5).
      usoContado: cual === 'sale' ? false : fila.usoContado,
      reparto: repartoDeLaParte,
    }
  }
  return { queda: parte('queda'), sale: parte('sale') }
}

/**
 * Parte un cargo por servicio entre lo que se queda y lo que se va. Copia ENTERA de la fila (`type`, `value`, `taxable`, `appliedById`,
 * `serviceChargeId`, `isAutomatic`, `name`, `aplicacionId`); sólo cambian `amount` y `renglones`. Los centavos guardados que siguen siendo
 * lo suyo se parten tal cual; lo demás del importe es de los demás renglones (todos la primera vez; después, en un %, los agregados y los
 * que ya no valen lo mismo) y se les reparte y guarda en proporción de `baseCents` (`baseDelCargo`: lo que cada renglón pone como base, en
 * el orden de la original).
 *
 * `vivos` (fix round 1): los renglones que hoy cobran (no en cortesía). `renglones` guarda lo de TODOS, también lo de uno en cortesía (si
 * se la quitan, vuelve); `amount` es la suma de los vivos (`guardarCargoPorRenglonesEnTx`). Sin `vivos`, todos cobran.
 *
 * Un monto fijo es de toda la cuenta: lo que guardaba un renglón que ya no cobra (cancelado o en cortesía) lo ponen los que sí, según su
 * base. Si hoy no cobra ninguno, se queda donde estaba.
 */
export function partirCargo<F extends FilaCargo>(
  cargo: F,
  baseCents: Record<string, number>,
  movidos: ReadonlySet<string>,
  vivos?: ReadonlySet<string>,
): { queda: ParteDeCargo<F>; sale: ParteDeCargo<F> } {
  const esPorcentaje = cargo.type === 'PERCENTAGE'
  const cobra = (mapa: CentavosDelCargo) =>
    Object.entries(mapa).reduce((s, [id, x]) => (!esPorcentaje || !vivos || vivos.has(id) ? s + x.cents : s), 0)
  const importeCents = aCentavos(cargo.amount)
  const guardado = cargo.renglones as CentavosDelCargo | null
  const seLee = (x: CentavosDelCargo[string] | null) =>
    !!x && Number.isInteger(x.cents) && x.cents >= 0 && (x.base === null || Number.isInteger(x.base))
  if (guardado != null && (typeof guardado !== 'object' || Array.isArray(guardado) || !Object.values(guardado).every(seLee))) {
    throw new Error('partirCargo: los renglones guardados del cargo no se pueden leer')
  }
  const porRenglon: CentavosDelCargo = { ...guardado }
  for (const [id, base] of Object.entries(baseCents)) {
    if (tiene(porRenglon, id) && !sigueSiendoLoSuyo(cargo, porRenglon[id], base)) delete porRenglon[id]
  }
  const cobran = Object.keys(baseCents)
  if (!esPorcentaje && guardado != null && cobran.length > 0) {
    const yaNo = Object.keys(porRenglon).filter(id => vivos && !vivos.has(id))
    const suelto = repartirProporcional(
      yaNo.reduce((s, id) => s + porRenglon[id].cents, 0),
      cobran.map(id => baseCents[id]),
    )
    yaNo.forEach(id => delete porRenglon[id])
    cobran.forEach((id, i) => {
      if (suelto[i] > 0) porRenglon[id] = { cents: (porRenglon[id]?.cents ?? 0) + suelto[i], base: null }
    })
  }
  const nuevos = cobran.filter(id => !tiene(porRenglon, id))
  const pesos = nuevos.map(id => baseCents[id])
  const resto = importeCents - cobra(porRenglon)
  if (guardado == null && resto !== 0 && nuevos.length === 0) {
    throw new Error('partirCargo: el cargo no tiene renglones guardados y no hay base para repartirlo')
  }
  const agregado = esPorcentaje
    ? porcentajeEnCentavos(
        pesos.reduce((s, c) => s + c, 0),
        cargo.value,
      )
    : 0
  if (guardado != null && resto !== agregado) {
    throw new Error(`partirCargo: los renglones suman ${cobra(porRenglon) + agregado} centavos y el cargo dice ${importeCents}`)
  }
  const partes = repartirProporcional(resto, pesos)
  // Un % guarda también los 0, con su base: si el renglón vuelve a costar, su servicio se calcula otra vez.
  nuevos.forEach((id, i) => {
    if (esPorcentaje || partes[i] > 0) porRenglon[id] = { cents: partes[i], base: esPorcentaje ? pesos[i] : null }
  })

  const mitades = partirMapa(porRenglon, movidos)
  const parte = (cual: 'queda' | 'sale'): ParteDeCargo<F> => ({ ...cargo, amount: aPesos(cobra(mitades[cual])), renglones: mitades[cual] })
  return { queda: parte('queda'), sale: parte('sale') }
}
