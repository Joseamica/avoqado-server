// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { repartirProporcional } from '@/services/fiscal/ivaMath'
import { aCentavos, leerReparto, type RepartoDescuento } from '@/services/shared/repartoDescuento'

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

export type ParteDeCargo<F extends FilaCargo> = Omit<F, 'type' | 'amount' | 'renglones'> & {
  type: 'FIXED_AMOUNT'
  amount: number
  renglones: Record<string, number>
}

const aPesos = (centavos: number) => centavos / 100
const suma = (mapa: Record<string, number>) => Object.values(mapa).reduce((s, c) => s + c, 0)
const tiene = (mapa: object, id: string) => Object.prototype.hasOwnProperty.call(mapa, id)

/** Un mapa por renglón → sus dos mitades: los que se quedan y los que se van. */
function partirMapa(mapa: Record<string, number>, movidos: ReadonlySet<string>) {
  const queda: Record<string, number> = {}
  const sale: Record<string, number> = {}
  for (const [id, c] of Object.entries(mapa)) (movidos.has(id) ? sale : queda)[id] = c
  return { queda, sale }
}

/**
 * Parte un descuento entre lo que se queda y lo que se va. Cada parte queda DIRIGIDA (importes por producto, sin ámbito ni base) y
 * `guardaLoQueCabe`: ya no es un % de la cuenta, son centavos de sus productos. Lanza si el reparto no se lee o no suma el importe de la
 * fila: partir algo que no cuadra dejaría dos filas que juntas no son la de antes.
 *
 * `tasaPb`: la tasa de IVA de cada renglón en puntos base (16 % = 1600; sin IVA = 0). Sólo se usa la PRIMERA vez que se parte una
 * reducción de IVA (D16) que todavía no está guardada por renglón; si ya lo está (`reduccionPorRenglon`), se parte lo guardado. Pásala en
 * el orden de los renglones de la original (`createdAt`, `id`): el centavo que sobra va al primero.
 */
export function partirDescuento<F extends FilaDescuento>(
  fila: F,
  movidos: ReadonlySet<string>,
  tasaPb: Record<string, number>,
): { queda: ParteDeDescuento<F>; sale: ParteDeDescuento<F> } {
  const reparto = leerReparto(fila.reparto)
  if (!reparto) throw new Error('partirDescuento: el reparto de la fila no se puede leer')
  const importeCents = aCentavos(fila.amount)
  if (suma(reparto.renglones) !== importeCents) {
    throw new Error(`partirDescuento: los renglones suman ${suma(reparto.renglones)} centavos y la fila dice ${importeCents}`)
  }

  const renglones = partirMapa(reparto.renglones, movidos)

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
  // Fix round 1: el TECHO de cada renglón (lo que tenía al separar) viaja con él, también el de un renglón que hoy no tiene lugar (una
  // cortesía): si se lo devuelven, vuelve. La primera vez, el techo es lo que hoy tiene.
  const techo = partirMapa(reparto.guardadoPorRenglon ?? reparto.renglones, movidos)
  const techoDeReduccion = reparto.guardadoPorRenglon
    ? reparto.reduccionGuardadaPorRenglon
      ? partirMapa(reparto.reduccionGuardadaPorRenglon, movidos)
      : null
    : reduccion

  // Sin ámbito, base, tope ni «sobre lo rebajado»: cada parte ya es sus centavos por producto.
  const {
    base: _base,
    ambito: _ambito,
    ambitoPorRenglon: _porRenglon,
    tope: _tope,
    sobreLoRebajado: _sobre,
    reduccionPorRenglon: _reduccion,
    guardadoPorRenglon: _techo,
    reduccionGuardadaPorRenglon: _techoDeReduccion,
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
      guardaLoQueCabe: true,
      ...(suReduccion ? { reduccionPorRenglon: suReduccion } : {}),
      guardadoPorRenglon: techo[cual],
      ...(techoDeReduccion ? { reduccionGuardadaPorRenglon: techoDeReduccion[cual] } : {}),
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
 * Parte un cargo por servicio entre lo que se queda y lo que se va. Copia ENTERA de la fila (`taxable`, `appliedById`,
 * `serviceChargeId`, `isAutomatic`, `name`, `value` = el % de antes, `aplicacionId`); sólo cambian `type` (ahora `FIXED_AMOUNT`: son
 * centavos fijos), `amount` y `renglones`. Si el cargo ya tiene sus centavos por renglón (ya se había partido), se parten ésos; si no, se
 * reparte el importe en proporción de `baseCents` (lo que cada renglón pone como base del cargo, en el orden de la original).
 *
 * `vivos` (fix round 1): los renglones que hoy cobran (no en cortesía). `renglones` guarda TODOS los centavos de cada renglón, también
 * los de uno en cortesía (si se la quitan, vuelven); `amount` es la suma de los vivos (`guardarCargoPorRenglonesEnTx`). Sin `vivos`,
 * todos cobran.
 */
export function partirCargo<F extends FilaCargo>(
  cargo: F,
  baseCents: Record<string, number>,
  movidos: ReadonlySet<string>,
  vivos?: ReadonlySet<string>,
): { queda: ParteDeCargo<F>; sale: ParteDeCargo<F> } {
  const cobra = (mapa: Record<string, number>) => Object.entries(mapa).reduce((s, [id, c]) => (!vivos || vivos.has(id) ? s + c : s), 0)
  const importeCents = aCentavos(cargo.amount)
  let porRenglon: Record<string, number>
  if (cargo.renglones != null) {
    const guardado = cargo.renglones
    if (
      typeof guardado !== 'object' ||
      Array.isArray(guardado) ||
      !Object.values(guardado as Record<string, unknown>).every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0)
    ) {
      throw new Error('partirCargo: los renglones guardados del cargo no se pueden leer')
    }
    porRenglon = { ...(guardado as Record<string, number>) }
    if (cobra(porRenglon) !== importeCents) {
      throw new Error(`partirCargo: los renglones vivos suman ${cobra(porRenglon)} centavos y el cargo dice ${importeCents}`)
    }
  } else {
    const ids = Object.keys(baseCents)
    if (ids.length === 0) throw new Error('partirCargo: el cargo no tiene renglones guardados y no hay base para repartirlo')
    const partes = repartirProporcional(
      importeCents,
      ids.map(id => baseCents[id]),
    )
    porRenglon = Object.fromEntries(ids.map((id, i) => [id, partes[i]] as const))
  }

  const mitades = partirMapa(porRenglon, movidos)
  const parte = (cual: 'queda' | 'sale'): ParteDeCargo<F> => ({
    ...cargo,
    type: 'FIXED_AMOUNT',
    amount: aPesos(cobra(mitades[cual])),
    renglones: mitades[cual],
  })
  return { queda: parte('queda'), sale: parte('sale') }
}
