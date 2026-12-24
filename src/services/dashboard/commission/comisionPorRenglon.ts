// src/services/dashboard/commission/comisionPorRenglon.ts
/**
 * 🔴 DINERO (hz:4df666f1:D1 y D2; founder «b», 15-dic): qué comisionó cada COBRO de cada RENGLÓN de la cuenta, guardado al comisionar.
 *
 * Antes sólo se guardaba la base total por esquema. La devolución de un artículo le quitaba comisión a todas las categorías por igual
 * (café $20 + postre $100, se devuelve el postre ⇒ el café quedaba en $0.33 en vez de $2.00) y un abono contaba como si se hubiera llevado
 * parte de lo que se agregó después (un pan de $100 comisionaba $75). Deducirlo más tarde con los esquemas y el catálogo de HOY falló tres
 * rondas seguidas: un esquema se edita, se vence, se apaga; un producto cambia de categoría.
 *
 * Con esquemas por categoría, cada cobro deja UNA fila de `PaymentEffect` (`COMISION_POR_RENGLON`), bajo el candado de la orden y en la
 * misma transacción que su comisión. Nace terminada: el worker nunca la reclama y no es una comisión. La leen dos:
 *   · el siguiente cobro de la cuenta, para no comisionar otra vez lo que ya se comisionó de cada renglón, sea de quien sea hoy;
 *   · el reverso de sus devoluciones, para quitarle a cada esquema lo de SUS artículos.
 * Con ella, dos reglas más del reparto:
 *   · si la cuenta se divide «Por producto», la comisión sigue a los productos que pagó cada cobro (hz:b315a89d:D5, founder «a»);
 *   · un artículo devuelto con la cuenta abierta ya no se lleva nada del siguiente cobro (hz:e0a0a18d:D1).
 * Un cobro sin ella (de antes de publicar, o sin esquemas por categoría) sigue SIEMPRE con la regla de antes: su parte proporcional.
 */
import { Prisma } from '@prisma/client'
import { leerCobradoDeLaOrden } from '../../fiscal/cobradoDeLaOrden'
import { repartirProporcional } from '../../fiscal/ivaMath'
import { sqlOrigenEconomico, sqlPaymentIsNotExchangeCredit } from '../../exchanges/exchangeMarks'
import {
  alreadyCommissionedItemBase,
  baseDelCobro,
  baseDeRenglones,
  type OpcionesDeBase,
  type OrdenDeComision,
  otrosCobros,
  type OtroDeLaOrden,
  type SeleccionDeRenglones,
} from './commission-utils'
import { COMISION_POR_RENGLON, type CobroDeLaOrden, type OtroCobro, redondearRepartido } from './repartoPorCobro'

/** De un renglón, en un cobro: los centavos que le comisionó a su esquema y los que valía entonces para él. */
type Parte = [base: number, valia: number]
/** De un renglón, en un cobro: los centavos que puso el cliente por él; y cómo estaba entonces: lo que cobraba la cuenta por él y sus piezas. */
type Dinero = [puso: number, precio: number, piezas: number]
/** Los términos de lo que paga el cliente: con IVA y con sus descuentos. */
const LO_QUE_PAGA: OpcionesDeBase = { includeTax: true, includeDiscount: false }
/** Lo que un cobro le comisionó a un esquema, con sus opciones de ese día. `configId: null` = renglones que ningún esquema cobra. */
export type ParteDeEsquema = OpcionesDeBase & { configId: string | null; renglones: Record<string, Parte> }

/** Lo que guarda un cobro: qué comisionó, y cuánto dinero puso en cada renglón, que es lo que manda al devolver. */
type Guardado = { esquemas: ParteDeEsquema[]; dinero: Record<string, Dinero> }

type Cobro = { id: string; venueId: string; orderId: string }

const Exacto = Prisma.Decimal.clone({ precision: 100 })
const dec = (v: unknown) => new Exacto(v == null ? 0 : String(v))
const suma = (ns: Iterable<number>) => [...ns].reduce((s, n) => s + n, 0)
const sumaExacta = (ns: Iterable<Prisma.Decimal>) => [...ns].reduce((s, n) => s.plus(n), dec(0))
/** Pesos con decimales para `repartirProporcional`, que los lee en enteros. */
const conDecimales = (pesos: Prisma.Decimal[]) => pesos.map(p => p.mul(1e6).toNumber())

/** Lo guardado de estos cobros, por id. Un cobro sin nada guardado no aparece. */
async function guardadoDe(db: Prisma.TransactionClient, venueId: string, cobros: string[]): Promise<Map<string, Guardado>> {
  if (cobros.length === 0) return new Map()
  const filas = await db.paymentEffect.findMany({
    where: { venueId, kind: COMISION_POR_RENGLON, paymentId: { in: cobros } },
    select: { paymentId: true, payload: true },
    take: cobros.length, // una por cobro (`dedupeKey`)
  })
  return new Map(filas.map(f => [f.paymentId, f.payload as unknown as Guardado]))
}

/**
 * Lo que guardó un cobro, sin lo que sus devoluciones volvieron a deber (hz:b315a89d:D3: se cobra otra vez y vuelve a comisionar) ni los
 * ARTÍCULOS que regresaron (hz:e0a0a18d:D1: ya no están en la cuenta). La fila guardada no cambia: sigue diciendo qué comisionó ese día, y de
 * ahí sale su reverso. Un importe que no vuelve a deberse no baja nada: ese dinero ni se cobra otra vez ni dice de qué era.
 *
 * Sin artículos cada renglón baja parejo, y cada esquema queda en lo que suman sus filas con sus reversos; lo que no tiene filas (el dinero, lo
 * que nadie cobra, una persona excluida), en la parte del cobro que sigue cobrada. Con artículos, cada renglón queda en lo que le deja su
 * reverso, con la misma cuenta (`loQueSeVa`).
 */
async function sinLoDevuelto(
  cobro: OtroDeLaOrden,
  g: Guardado,
  regresos: Regresos | undefined,
  otrosDe: (configId: string) => Promise<OtroDeLaOrden[]>,
): Promise<Guardado> {
  const cobrado = dec(cobro.monto.plus(cobro.reabierto)).mul(100)
  const { porEsquema, dinero, enArticulos } = loQueSeVa(g, regresos ?? new Map())
  const devuelto = sumaExacta([...(regresos?.values() ?? [])].flat().map(r => r.cents.plus(r.servicio))).plus(dec(cobro.reabierto).mul(100))
  const { queda, suelto } = loSuelto(cobrado, devuelto, enArticulos)
  const bajar = <T extends Parte | Dinero>(
    renglones: Record<string, T>,
    seVa: Map<string, Prisma.Decimal>,
    filas?: Prisma.Decimal | null,
  ) => {
    const ids = Object.keys(renglones)
    const siguen = ids.map(id => dec(renglones[id][0]).minus(seVa.get(id) ?? 0))
    // Con todo lo cobrado ya devuelto no queda nada; un cobro de $0 (sólo propina) no tenía dinero que repartir: cuentan sus artículos.
    const proporcional = queda.gt(0) ? sumaExacta(siguen).mul(queda.minus(suelto)).div(queda) : cobrado.gt(0) ? dec(0) : sumaExacta(siguen)
    const partes = repartirProporcional(
      Math.round(Number(filas ? filas.mul(100) : proporcional)),
      regresos ? conDecimales(siguen) : siguen.map(Number),
    )
    return Object.fromEntries(ids.map((id, i) => [id, [partes[i], ...renglones[id].slice(1)] as T]))
  }
  const esquemas: ParteDeEsquema[] = []
  for (const [i, e] of g.esquemas.entries()) {
    const enFilas = e.configId && !regresos ? (await otrosDe(e.configId)).find(o => o.id === cobro.id)?.base : null
    esquemas.push({ ...e, renglones: bajar(e.renglones, porEsquema[i], enFilas) })
  }
  return { esquemas, dinero: bajar(g.dinero, dinero) }
}

/** Lo que vale cada renglón de una selección, en centavos que suman EXACTAMENTE su base. */
function centavosPorRenglon(orden: OrdenDeComision, suyos: SeleccionDeRenglones, opciones: OpcionesDeBase): Map<string, number> {
  const { total, porRenglon } = baseDeRenglones(orden, suyos, opciones)
  const partes = repartirProporcional(
    Math.round(total * 100),
    porRenglon.map(r => Math.round(r.base * 100)),
  )
  return new Map(porRenglon.map((r, i) => [r.id, partes[i]]))
}

/**
 * Reparte ESTE cobro entre los esquemas de la cuenta —cada uno con los renglones que le tocan; `sinEsquema`, los que nadie cobra— y lo deja
 * guardado. Devuelve la base en pesos, sin propina, de los esquemas de los que este cobro trae algo: el que no sale no cobra nada, ni por la
 * propina (hz:97eaf58b:D1). Un cobro ya guardado se queda como estaba. Con el candado de la orden.
 */
export async function comisionarPorRenglon(
  db: Prisma.TransactionClient,
  payment: Cobro,
  enLaOrden: CobroDeLaOrden,
  orden: OrdenDeComision,
  esquemas: Array<{ config: OpcionesDeBase & { id: string }; suyos: SeleccionDeRenglones }>,
  sinEsquema: SeleccionDeRenglones | null,
): Promise<Map<string, number>> {
  const piezas = new Map(orden.lines.map(l => [l.id, l.piezas]))
  // Corre con la orden bloqueada: la cuenta se valúa una vez por combinación de términos (a lo más cuatro), no una por esquema y por cobro.
  const valuada = new Map<string, Map<string, number>>()
  const valeParaTerminos = (o: OpcionesDeBase) => {
    const clave = `${o.includeTax}·${o.includeDiscount}`
    if (!valuada.has(clave))
      valuada.set(
        clave,
        centavosPorRenglon(orden, () => true, o),
      )
    return valuada.get(clave)!
  }
  // Con la misma lectura que decide cuánto se devuelve por cada artículo (`issueRefund`). Si la venta no se puede repartir por artículo, tampoco se
  // devolverá por artículo: basta lo que dice la comisión.
  const { atribuible, cobradoCents } = await leerCobradoDeLaOrden(db, payment.orderId)
  const precios = atribuible ? cobradoCents : valeParaTerminos(LO_QUE_PAGA)

  // Una lectura por esquema: lo que ve no cambia mientras la orden siga bloqueada, y cada abono devuelto la vuelve a pedir (Codex r1).
  const leidos = new Map<string, OtroDeLaOrden[]>()
  const otrosDe = async (configId: string) => {
    if (!leidos.has(configId)) leidos.set(configId, await otrosCobros(db, payment, configId))
    return leidos.get(configId)!
  }
  const cobros = await otrosDe('')
  const guardado = await guardadoDe(
    db,
    payment.venueId,
    cobros.map(o => o.id),
  )
  const todosGuardaron = cobros.every(o => guardado.has(o.id))
  // Los artículos que ya regresaron de los otros cobros. Los de ÉSTE (si se comisiona tarde) se los quita su propio reverso.
  const regresaron = todosGuardaron
    ? await devueltoPorArticulo(
        db,
        payment,
        cobros.map(o => o.id),
      )
    : new Map<string, Regresos>()
  for (const o of cobros) {
    const suyo = guardado.get(o.id)
    const regresos = regresaron.get(o.id)
    if (suyo && (regresos || o.reabierto.gt(0))) guardado.set(o.id, await sinLoDevuelto(o, suyo, regresos, otrosDe))
  }
  /** ¿La cuenta es la misma que vio ese cobro? Los mismos renglones, piezas e importes. */
  const sinCambios = ({ dinero }: Guardado) => {
    const renglones = Object.entries(dinero)
    return (
      renglones.length === piezas.size && renglones.every(([id, [, precio, pz]]) => piezas.get(id) === pz && precios.get(id) === precio)
    )
  }
  /** Todos los otros cobros guardaron sus renglones y alguno vio otra cuenta, o ya regresó un artículo. */
  const laCuentaCambio = todosGuardaron && (regresaron.size > 0 || cobros.some(o => !sinCambios(guardado.get(o.id)!)))

  // Lo que SIGUE en la cuenta. Cuenta la pieza que regresó, no su importe de ese día: con un descuento fijo, agregar algo lo vuelve a repartir y
  // el renglón devuelto «subía» (Codex diseño r2 #1). Lo vendido menos lo devuelto se reparte entre las piezas que siguen.
  const deCadaRenglon = new Map<string, Regreso[]>()
  for (const regresos of regresaron.values())
    for (const [id, suyos] of regresos) deCadaRenglon.set(id, [...(deCadaRenglon.get(id) ?? []), ...suyos])
  /** La fracción de las piezas de un renglón que sigue en la cuenta. */
  const sigue = (id: string) => {
    const [regresos, pz] = [deCadaRenglon.get(id), piezas.get(id) ?? 0]
    if (!regresos) return dec(1)
    return pz > 0 ? Exacto.max(0, dec(pz).minus(enPiezas(regresos, [0, precios.get(id) ?? 0, pz]).piezas)).div(pz) : dec(0)
  }
  const preciosHoy = (() => {
    if (regresaron.size === 0) return precios
    const ids = [...precios.keys()]
    const pesos = conDecimales(ids.map(id => sigue(id).mul(precios.get(id)!)))
    const devuelto = sumaExacta([...deCadaRenglon.values()].flat().map(r => r.cents)).toNumber()
    const partes =
      suma(pesos) > 0 ? repartirProporcional(Math.max(0, Math.round(suma(precios.values()) - devuelto)), pesos) : pesos.map(() => 0)
    return new Map(ids.map((id, i) => [id, partes[i]]))
  })()
  /** Lo que vale hoy cada renglón para un esquema: en «lo cobrado» baja como su precio; en «precio de lista» y en un regalo, por pieza. */
  const valeHoy = (vale: Map<string, number>, { includeDiscount }: OpcionesDeBase) =>
    regresaron.size === 0
      ? vale
      : new Map(
          [...vale].map(([id, v]) => {
            const precio = precios.get(id) ?? 0
            const hoy = includeDiscount || precio === 0 ? sigue(id).mul(v) : dec(v).mul(preciosHoy.get(id)!).div(precio)
            return [id, Math.round(hoy.toNumber())]
          }),
        )

  // Qué renglones pagó cada cobro lo dice su reparto, nunca `splitType` (una cuenta mezcla formas de dividir y el efectivo lo reescribe) ni el
  // `amount` de ese reparto, que es el precio lleno. El tope son todos los pares posibles de ESTA cuenta: no trunca nunca.
  const porProducto = todosGuardaron
    ? await db.paymentAllocation.findMany({
        where: {
          orderId: payment.orderId,
          paymentId: { in: [payment.id, ...cobros.map(o => o.id)] },
          orderItemId: { in: [...piezas.keys()] },
        },
        select: { paymentId: true, orderItemId: true },
        distinct: ['paymentId', 'orderItemId'],
        take: (cobros.length + 1) * piezas.size,
      })
    : []
  /** Los renglones que pagó ESTE cobro. Vacío = no dijo cuáles. */
  const losSuyos = new Set(porProducto.filter(a => a.paymentId === payment.id).map(a => a.orderItemId!))

  /** La parte de este cobro en unos renglones que hoy valen `total`, dado lo que ya se llevaron los otros cobros. En centavos. */
  const leToca = (total: number, otros: OtroCobro[], tope: number): number => {
    let base: number
    if (laCuentaCambio) {
      // La parte proporcional de TODA la cuenta toparía con lo ya comisionado y lo que sobra se le quedaría al último cobro (Codex r5 #1): éste
      // se reparte sobre lo que FALTA, del dinero y de cada esquema. Igual para todos los esquemas, o un centavo cambia de persona (r6 #2).
      const cobrado = otros.reduce((s, o) => s.plus(o.monto), new Prisma.Decimal(0))
      const llevado = suma(otros.map(o => Math.round(Number(o.base ?? 0) * 100)))
      const deLoQueFalta = { ...enLaOrden, totalOrden: enLaOrden.totalOrden.minus(cobrado) }
      base = baseDelCobro(deLoQueFalta, (total - llevado) / 100, (tope - llevado) / 100, [])
    } else base = baseDelCobro(enLaOrden, total / 100, Math.max(0, tope) / 100, otros)
    return Math.round(base * 100)
  }
  const faltaDe = (vale: Map<string, number>, ya: Map<string, number>) =>
    new Map([...vale].map(([id, v]) => [id, Math.max(0, v - (ya.get(id) ?? 0))]))
  /** A lo que falta de cada renglón: un cobro nunca vuelve a pagar un renglón que otro ya pagó entero. */
  const repartir = (cents: number, falta: Map<string, number>) => {
    const partes = repartirProporcional(cents, [...falta.values()])
    return new Map([...falta.keys()].map((id, i) => [id, partes[i]]))
  }

  // El dinero que puso este cobro en cada renglón, aparte de lo que comisiona: a «precio de lista» no son proporcionales si el precio cambió a
  // media cuenta, y la devolución va por dinero.
  const yaPuesto = new Map<string, number>()
  const otrosEnDinero = cobros.map(o => {
    const suyo = guardado.get(o.id)
    if (!suyo) return o
    for (const [id, [cents]] of Object.entries(suyo.dinero)) yaPuesto.set(id, (yaPuesto.get(id) ?? 0) + cents)
    return { ...o, base: new Prisma.Decimal(suma(Object.values(suyo.dinero).map(([cents]) => cents))).div(100) }
  })
  const puesto = leToca(suma(preciosHoy.values()), otrosEnDinero, 0)
  const faltaPagar = faltaDe(preciosHoy, yaPuesto)
  // Primero lo que les falta a SUS productos; lo que sobre (la terminal no les quita su parte de un descuento de la cuenta), a los demás.
  const deLosSuyos = new Map([...faltaPagar].map(([id, f]) => [id, losSuyos.has(id) ? f : 0]))
  const paraLosSuyos = Math.min(puesto, suma(deLosSuyos.values()))
  const puso = repartir(
    puesto - paraLosSuyos,
    paraLosSuyos ? new Map([...faltaPagar].map(([id, f]) => [id, losSuyos.has(id) ? 0 : f])) : faltaPagar,
  )
  if (paraLosSuyos) for (const [id, cents] of repartir(paraLosSuyos, deLosSuyos)) puso.set(id, puso.get(id)! + cents)

  /**
   * Con cobros «Por producto» en la cuenta, la comisión sigue al dinero: de lo que a cada renglón le falta comisionar, la misma parte que se pagó
   * de lo que le faltaba pagar. Un regalo, que nadie paga, va con la parte de la cuenta que pagó este cobro. Se redondea una vez por esquema:
   * por renglón, diez regalos de $10.01 se pasaban 5 centavos (Codex diseño r1 #5).
   *
   * A «precio de lista» la parte se mide contra lo que se DEBÍA: con un descuento posterior, lo ya pagado de más en un renglón deja en los demás
   * menos dinero que su precio, y quien saldaba la cuenta comisionaba $94.44 de una lista de $100. En «lo cobrado» eso sí es dinero que no entró.
   */
  const siguiendoAlDinero = (falta: Map<string, number>, cabe: number, aLista: boolean): Map<string, number> => {
    const faltaba = suma(preciosHoy.values()) - suma(otrosEnDinero.map(o => Math.round(Number(o.base ?? 0) * 100)))
    const parteDe = (id: string) => {
      if (!faltaPagar.get(id)) return [puesto, faltaba]
      if (!aLista) return [puso.get(id)!, faltaPagar.get(id)!]
      return losSuyos.has(id)
        ? [paraLosSuyos, Math.min(suma(deLosSuyos.values()), faltaba)]
        : [puesto - paraLosSuyos, faltaba - paraLosSuyos]
    }
    const exactos = [...falta].map(([id, f]) => {
      const [parte, de] = parteDe(id)
      return de > 0 ? dec(f).mul(Math.min(parte, de)).div(de) : dec(f)
    })
    const partes = redondearRepartido(exactos.map(x => x.div(100))).map(x => Math.round(x.toNumber() * 100))
    const topadas = suma(partes) > cabe ? repartirProporcional(Math.max(0, cabe), conDecimales(exactos)) : partes
    return new Map([...falta.keys()].map((id, i) => [id, topadas[i]]))
  }

  /** La parte de este cobro en los renglones de un esquema: lo que ya se llevaron los otros cobros cuenta por renglón, sea de quien fuera ese día. */
  const parteDelEsquema = async (config: OpcionesDeBase & { id: string }, suyos: SeleccionDeRenglones): Promise<ParteDeEsquema> => {
    const vale = centavosPorRenglon(orden, suyos, config)
    const ya = new Map<string, number>()
    /** Lo que este esquema comisionó en sus filas y aquí no le cuenta: hoy lo cobra otro, o lo comisionó en otros términos (con o sin IVA). */
    let noLeCuenta = 0
    const otros: OtroCobro[] = []
    for (const o of await otrosDe(config.id)) {
      const suyas = guardado.get(o.id)?.esquemas
      if (!suyas) {
        otros.push(o)
        continue
      }
      let base = 0
      for (const e of suyas) {
        const mismosTerminos = e.includeTax === config.includeTax && e.includeDiscount === config.includeDiscount
        for (const [id, [cents]] of Object.entries(e.renglones)) {
          const suyo = vale.get(id)
          let cuenta = 0
          if (suyo === undefined) {
            // Lo que ya no está en la cuenta se le sigue contando a quien lo comisionó: no pasa de lo que se vendió.
            if (e.configId === config.id && !piezas.has(id)) cuenta = cents
          } else {
            const valiaParaEl = mismosTerminos ? 0 : valeParaTerminos(e).get(id)!
            if (mismosTerminos) cuenta = cents
            // Cuenta lo que ya se PAGÓ de ese renglón: si además creció, la base vieja a precios de hoy decía de más (Codex diseño r1 #2).
            else if (porProducto.length > 0 && precios.get(id)! > 0)
              cuenta = Math.round(((guardado.get(o.id)!.dinero[id]?.[0] ?? 0) * suyo) / precios.get(id)!)
            else if (valiaParaEl > 0) cuenta = Math.round((cents * suyo) / valiaParaEl)
            // En sus términos ese renglón vale $0 (un regalo, en «lo cobrado») y no dice cuánto cubrió: la parte proporcional de siempre.
            else if (enLaOrden.totalOrden.gt(0)) cuenta = Math.round(Math.min(1, o.monto.div(enLaOrden.totalOrden).toNumber()) * suyo)
            ya.set(id, (ya.get(id) ?? 0) + cuenta)
          }
          if (e.configId === config.id) noLeCuenta += cents - cuenta
          base += cuenta
        }
      }
      otros.push({ ...o, base: new Prisma.Decimal(base).div(100) })
    }
    // En centavos enteros: un resto en binario (0.1 + 0.2) no puede decidir un centavo.
    const enSusFilas = Math.round((await alreadyCommissionedItemBase(payment.orderId, config.id, db, true)) * 100)
    const hoy = valeHoy(vale, config)
    const [total, tope, falta] = [suma(hoy.values()), enSusFilas - noLeCuenta, faltaDe(hoy, ya)]
    // En «lo cobrado», lo que un renglón ya comisionó de más (pagó $100 y un descuento posterior lo dejó en $90) no le quita a este cobro: comisiona
    // el dinero que cobró. El tope sigue cortando lo que ningún renglón explica.
    const deMas = config.includeDiscount ? 0 : suma(falta.values()) + suma(ya.values()) - total
    const partes =
      porProducto.length > 0
        ? siguiendoAlDinero(falta, total - tope + deMas, config.includeDiscount)
        : repartir(leToca(total, otros, tope), falta)
    return {
      configId: config.id,
      includeTax: config.includeTax,
      includeDiscount: config.includeDiscount,
      renglones: Object.fromEntries([...partes].map(([id, base]) => [id, [base, vale.get(id)!]])),
    }
  }

  const partes: ParteDeEsquema[] = []
  for (const { config, suyos } of esquemas) partes.push(await parteDelEsquema(config, suyos))
  // Lo que nadie comisionó, medido en lo que pagó el cliente: devolverlo no le quita nada a los demás, y si mañana lo cobra un esquema, ya cuenta.
  const deNadie = sinEsquema ? orden.lines.filter(sinEsquema) : []
  if (deNadie.length > 0)
    partes.push({
      configId: null,
      ...LO_QUE_PAGA,
      renglones: Object.fromEntries(deNadie.map(l => [l.id, [puso.get(l.id) ?? 0, precios.get(l.id) ?? 0]])),
    })
  const lineas: Guardado = {
    esquemas: partes,
    dinero: Object.fromEntries(orden.lines.map(l => [l.id, [puso.get(l.id) ?? 0, precios.get(l.id) ?? 0, l.piezas]])),
  }
  await db.paymentEffect.createMany({
    data: [
      {
        venueId: payment.venueId,
        paymentId: payment.id,
        orderId: payment.orderId,
        kind: COMISION_POR_RENGLON,
        dedupeKey: `commission-by-item:${payment.id}:v1`,
        payload: lineas as unknown as Prisma.InputJsonValue,
        status: 'DONE',
        completedAt: new Date(),
      },
    ],
    skipDuplicates: true,
  })
  // Trae algo de un esquema si puso dinero en un renglón suyo, si se lo comisiona o si lleva uno regalado ($0). Va por el dinero y no sólo por la base:
  // al que termina de pagar un postre puede no quedarle base (Codex r1 #1). El de sólo propina es de toda la cuenta: basta que ella lo tenga. Y lo
  // regalado lo trae cualquier cobro de la cuenta: medirlo por el dinero que puso le quitaba su comisión a un abono de centavos (r3 #2). Salvo uno
  // «Por producto», que dice qué pagó: la propina del café no paga el postre de cortesía. Un artículo que ya regresó entero no lo trae nadie.
  const loRegalado = (id: string) => !precios.get(id) && (losSuyos.size === 0 || losSuyos.has(id))
  const trae = (renglones: Record<string, Parte>) =>
    Object.entries(renglones).some(
      ([id, [base]]) => sigue(id).gt(0) && (base > 0 || (puso.get(id) ?? 0) > 0 || loRegalado(id) || enLaOrden.cobro.isZero()),
    )
  return new Map(
    partes.flatMap(({ configId, renglones }) =>
      configId && trae(renglones) ? [[configId, suma(Object.values(renglones).map(([base]) => base)) / 100] as const] : [],
    ),
  )
}

/**
 * Lo que regresó de un artículo en una devolución: sus centavos y sus piezas; y a cuánto estaba entonces el renglón entero (0 = no lo dice).
 * `servicio`: su parte de los cobros por servicio (hz:28d26371:D3), que no es del producto ni comisiona.
 */
type Regreso = {
  cents: Prisma.Decimal
  servicio: Prisma.Decimal
  piezas: Prisma.Decimal
  precioHoy: Prisma.Decimal
  piezasHoy: Prisma.Decimal
}

/** Los regresos de las devoluciones de UN cobro, por renglón. */
type Regresos = Map<string, Regreso[]>

/** Una fracción sin dividir: la división es la ÚLTIMA operación de quien la usa. `den` siempre es positivo. */
export type Fraccion = { num: Prisma.Decimal; den: Prisma.Decimal }

/**
 * Centavos y piezas que regresaron de cada artículo en CADA devolución completada de estos cobros. Sólo cuentan las que sus artículos,
 * con su parte del servicio, suman exactamente la venta devuelta (un ajuste de la app de reparto los guarda en bruto, como registro).
 * La diferencia de un cambio tampoco dice qué regresó —el reparto la carga al primer renglón con dinero, y lo demás se fue a la venta
 * nueva—: cuenta como importe. Un paquete de la tienda se devuelve por importe, en partes, y su cantidad sólo lo cuenta una vez en los
 * reportes: llega sin piezas. Un cobro del que no regresó ningún artículo no aparece.
 */
async function devueltoPorArticulo(
  db: Prisma.TransactionClient,
  cuenta: { venueId: string; orderId: string },
  cobros: string[],
): Promise<Map<string, Regresos>> {
  if (cobros.length === 0) return new Map()
  const filas = await db.$queryRaw<Array<{ cobro: string; orderItemId: string } & Regreso>>(Prisma.sql`
    WITH articulos AS (
      SELECT p.id, ${sqlOrigenEconomico('p')} AS cobro, ROUND(-p.amount * 100) AS venta, a->>'orderItemId' AS "orderItemId",
             CASE WHEN jsonb_typeof(a->'amountCents') = 'number' THEN (a->>'amountCents')::numeric ELSE 0 END AS cents,
             CASE WHEN jsonb_typeof(a->'serviceChargeCents') = 'number' THEN (a->>'serviceChargeCents')::numeric ELSE 0 END AS servicio,
             CASE WHEN jsonb_typeof(a->'quantity') = 'number' AND p."processorData"->>'dePaquete' IS NULL THEN (a->>'quantity')::numeric ELSE 0 END AS piezas,
             CASE WHEN jsonb_typeof(a->'lineChargedCents') = 'number' THEN (a->>'lineChargedCents')::numeric ELSE 0 END AS "precioHoy",
             CASE WHEN jsonb_typeof(a->'lineQuantity') = 'number' THEN (a->>'lineQuantity')::numeric ELSE 0 END AS "piezasHoy"
      FROM "Payment" p
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(p."processorData"->'refundedItems') = 'array' THEN p."processorData"->'refundedItems' ELSE '[]'::jsonb END
      ) a
      WHERE p."venueId" = ${cuenta.venueId}
        AND p."orderId" = ${cuenta.orderId}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND ${sqlOrigenEconomico('p')} IN (${Prisma.join(cobros)})
        AND ${sqlPaymentIsNotExchangeCredit('p')}
        AND p."processorData"->'exchange'->>'role' IS NULL
    )
    SELECT cobro, "orderItemId", cents, servicio, piezas, "precioHoy", "piezasHoy"
    FROM articulos
    WHERE "orderItemId" IS NOT NULL AND id IN (SELECT id FROM articulos GROUP BY id, venta HAVING SUM(cents + servicio) = venta)`)
  const porCobro = new Map<string, Regresos>()
  for (const { cobro, orderItemId, cents, servicio, piezas, precioHoy, piezasHoy } of filas) {
    const regresos = porCobro.get(cobro) ?? new Map<string, Regreso[]>()
    porCobro.set(cobro, regresos)
    regresos.set(orderItemId, [
      ...(regresos.get(orderItemId) ?? []),
      { cents: dec(cents), servicio: dec(servicio), piezas: dec(piezas), precioHoy: dec(precioHoy), piezasHoy: dec(piezasHoy) },
    ])
  }
  return porCobro
}

/**
 * Las piezas que regresaron de un renglón, y de su dinero lo que esas piezas costaban cuando el cobro lo comisionó: si la pieza subió de precio
 * después, lo de más es importe. La devolución dice a cuánto estaba el renglón: no se deduce de su importe, que trae centavos sin partir (Codex
 * r12 a r14). Sin piezas (un paquete, por importe) cuenta el dinero que trae.
 */
function enPiezas(regresos: Regreso[], [, precio, piezas]: Dinero) {
  let [cents, cuantas] = [dec(0), dec(0)]
  for (const r of regresos) {
    const [antes, hoy] = [r.piezasHoy.mul(precio), r.precioHoy.mul(piezas)] // precio de una pieza, en cruz para no dividir
    cents = cents.plus(hoy.gt(antes) ? r.cents.mul(antes).div(hoy) : r.cents)
    cuantas = cuantas.plus(r.piezas.gt(0) || precio === 0 ? r.piezas : r.cents.mul(piezas).div(precio))
  }
  return { cents, piezas: cuantas }
}

/** De lo que guardó un cobro, lo que se va con los artículos que regresaron: la base de cada renglón por esquema y sus centavos. */
function loQueSeVa(guardado: Guardado, regresaron: Regresos) {
  const dinero = new Map<string, Prisma.Decimal>()
  const porEsquema = guardado.esquemas.map(({ includeDiscount, renglones }) => {
    const bases = new Map<string, Prisma.Decimal>()
    for (const [renglon, [base, valia]] of Object.entries(renglones)) {
      const regresos = regresaron.get(renglon)
      if (!regresos) continue
      const [puso, , piezas] = guardado.dinero[renglon]
      // Dos cuentas aparte: la comisión que se va y el dinero que se va, cada una hasta donde ESTE cobro llegó. No son la misma proporción en
      // «precio de lista»: con un descuento grande, un centavo de más en una pieza valía varios de comisión, y se le cargaban a los demás
      // artículos (Astra, Codex r10 a r12). Ahí la comisión va por pieza. En «lo cobrado» la base es dinero, y va por dinero. Un regalo no
      // devuelve dinero: cuentan sus piezas.
      const porPieza = includeDiscount || puso === 0
      const suyo = enPiezas(regresos, guardado.dinero[renglon])
      const cents = Exacto.min(puso, includeDiscount ? suyo.cents : sumaExacta(regresos.map(r => r.cents)))
      dinero.set(renglon, cents)
      if (base > 0) bases.set(renglon, porPieza ? Exacto.min(base, suyo.piezas.mul(valia).div(piezas)) : cents.div(puso).mul(base))
    }
    return bases
  })
  // hz:28d26371:D3: el servicio que regresó con un producto sale del cobro sin quitarle comisión a nadie: no es un importe suelto.
  const servicio = sumaExacta([...regresaron.values()].flat().map(r => r.servicio))
  // Un tercio por tres vuelve a ser uno.
  return { porEsquema, dinero, enArticulos: sumaExacta(dinero.values()).plus(servicio).toDecimalPlaces(50) }
}

/** Lo devuelto que no salió de esos artículos, y lo demás del cobro, de donde sale en proporción. En centavos. */
function loSuelto(cobrado: Prisma.Decimal, devuelto: Prisma.Decimal, enArticulos: Prisma.Decimal) {
  const queda = Exacto.max(cobrado.minus(enArticulos), 0)
  return { queda, suelto: Exacto.min(Exacto.max(devuelto.minus(enArticulos), 0), queda) }
}

/**
 * Qué fracción de SU comisión de este cobro pierde cada esquema cuando las devoluciones dicen sus artículos: la de los renglones que regresaron,
 * por el dinero que regresó y hasta donde ESTE cobro los pagó. Lo demás que se devolvió —un importe suelto, la parte de un artículo que pagó otro cobro, algo
 * que no es de esta venta— se reparte, como siempre, en proporción a lo que queda del cobro. `null` = la fracción de siempre para todos: el
 * cobro no guardó sus renglones o ninguna devolución dice artículos. Con el candado de la orden tomado (`createRefundCommission`).
 */
export async function fraccionesPorArticulos(
  db: Prisma.TransactionClient,
  cobro: { id: string; venueId: string; orderId: string | null; amount: Prisma.Decimal },
  /** La venta devuelta por TODAS las devoluciones del cobro, en pesos y en positivo. */
  ventaDevuelta: Prisma.Decimal,
): Promise<Map<string, Fraccion> | null> {
  const { id, venueId, orderId } = cobro
  if (!orderId) return null
  const guardado = (await guardadoDe(db, venueId, [id])).get(id)
  if (!guardado) return null
  const regresaron = (await devueltoPorArticulo(db, { venueId, orderId }, [id])).get(id)
  if (!regresaron) return null
  const { porEsquema, enArticulos } = loQueSeVa(guardado, regresaron)
  const cobrado = dec(cobro.amount).mul(100)
  const { queda, suelto } = loSuelto(cobrado, dec(ventaDevuelta).mul(100), enArticulos)
  return new Map(
    guardado.esquemas.flatMap(({ configId, renglones }, i) => {
      const [total, regreso] = [dec(suma(Object.values(renglones).map(([base]) => base))), sumaExacta(porEsquema[i].values())]
      if (!configId || total.lte(0)) return [] // nada que quitarle a la venta: su fila es sólo propina
      // (regresó + suelto/queda × (total − regresó)) / total. Con todo lo cobrado ya devuelto, se revierte todo; una venta de $0 (sólo propina)
      // no tiene dinero que repartir y cuenta nada más sus artículos.
      const fraccion = queda.gt(0)
        ? { num: regreso.mul(queda).plus(suelto.mul(total.minus(regreso))), den: total.mul(queda) }
        : { num: cobrado.gt(0) ? total : regreso, den: total }
      return [[configId, fraccion] as const]
    }),
  )
}
