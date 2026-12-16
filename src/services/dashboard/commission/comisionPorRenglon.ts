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
import { COMISION_POR_RENGLON, type CobroDeLaOrden, type OtroCobro } from './repartoPorCobro'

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
 * Lo que guardó un cobro, sin lo que sus devoluciones volvieron a deber (hz:b315a89d:D3): eso se cobra otra vez y vuelve a comisionar. La fila
 * guardada no cambia: sigue diciendo qué comisionó ese día, y de ahí sale su reverso. Cada esquema queda en lo que suman sus filas con sus
 * reversos; lo que no tiene filas (el dinero, lo que nadie cobra, una persona excluida), en la parte del cobro que sigue cobrada. Sólo reabre
 * una devolución por IMPORTE, así que cada renglón baja parejo.
 */
async function sinLoReabierto(
  cobro: OtroDeLaOrden,
  g: Guardado,
  otrosDe: (configId: string) => Promise<OtroDeLaOrden[]>,
): Promise<Guardado> {
  const bajar = <T extends Parte | Dinero>(renglones: Record<string, T>, filas?: Prisma.Decimal | null): Record<string, T> => {
    const [ids, antes] = [Object.keys(renglones), Object.values(renglones).map(([cents]) => cents)]
    const proporcional = dec(suma(antes)).mul(cobro.monto).div(cobro.monto.plus(cobro.reabierto))
    const partes = repartirProporcional(Math.round(Number(filas ? filas.mul(100) : proporcional)), antes)
    return Object.fromEntries(ids.map((id, i) => [id, [partes[i], ...renglones[id].slice(1)] as T]))
  }
  const esquemas: ParteDeEsquema[] = []
  for (const e of g.esquemas) {
    const enFilas = e.configId ? (await otrosDe(e.configId)).find(o => o.id === cobro.id)?.base : null
    esquemas.push({ ...e, renglones: bajar(e.renglones, enFilas) })
  }
  return { esquemas, dinero: bajar(g.dinero) }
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
  for (const o of cobros) {
    const suyo = guardado.get(o.id)
    if (suyo && o.reabierto.gt(0)) guardado.set(o.id, await sinLoReabierto(o, suyo, otrosDe))
  }
  /** ¿La cuenta es la misma que vio ese cobro? Los mismos renglones, piezas e importes. */
  const sinCambios = ({ dinero }: Guardado) => {
    const renglones = Object.entries(dinero)
    return (
      renglones.length === piezas.size && renglones.every(([id, [, precio, pz]]) => piezas.get(id) === pz && precios.get(id) === precio)
    )
  }
  /** Todos los otros cobros guardaron sus renglones y alguno vio otra cuenta. */
  const laCuentaCambio = cobros.every(o => guardado.has(o.id)) && cobros.some(o => !sinCambios(guardado.get(o.id)!))

  /** La parte de este cobro en unos renglones, dado lo que ya se llevaron los otros cobros (`otros`, y `ya` de cada renglón). En centavos. */
  const repartirEntre = (vale: Map<string, number>, otros: OtroCobro[], ya: Map<string, number>, tope: number): Map<string, number> => {
    const total = suma(vale.values())
    let base: number
    if (laCuentaCambio) {
      // La parte proporcional de TODA la cuenta toparía con lo ya comisionado y lo que sobra se le quedaría al último cobro (Codex r5 #1): éste
      // se reparte sobre lo que FALTA, del dinero y de cada esquema. Igual para todos los esquemas, o un centavo cambia de persona (r6 #2).
      const cobrado = otros.reduce((s, o) => s.plus(o.monto), new Prisma.Decimal(0))
      const llevado = suma(otros.map(o => Math.round(Number(o.base ?? 0) * 100)))
      const deLoQueFalta = { ...enLaOrden, totalOrden: enLaOrden.totalOrden.minus(cobrado) }
      base = baseDelCobro(deLoQueFalta, (total - llevado) / 100, (tope - llevado) / 100, [])
    } else base = baseDelCobro(enLaOrden, total / 100, Math.max(0, tope) / 100, otros)
    // A lo que falta de cada renglón: un cobro nunca vuelve a pagar un renglón que otro ya pagó entero.
    const ids = [...vale.keys()]
    const partes = repartirProporcional(
      Math.round(base * 100),
      ids.map(id => Math.max(0, vale.get(id)! - (ya.get(id) ?? 0))),
    )
    return new Map(ids.map((id, i) => [id, partes[i]]))
  }

  // El dinero que puso este cobro en cada renglón, aparte de lo que comisiona: a «precio de lista» no son proporcionales si el precio cambió a
  // media cuenta, y la devolución va por dinero.
  const yaPuesto = new Map<string, number>()
  const puso = repartirEntre(
    precios,
    cobros.map(o => {
      const suyo = guardado.get(o.id)
      if (!suyo) return o
      for (const [id, [cents]] of Object.entries(suyo.dinero)) yaPuesto.set(id, (yaPuesto.get(id) ?? 0) + cents)
      return { ...o, base: new Prisma.Decimal(suma(Object.values(suyo.dinero).map(([cents]) => cents))).div(100) }
    }),
    yaPuesto,
    0,
  )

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
    const partes = repartirEntre(vale, otros, ya, enSusFilas - noLeCuenta)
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
  // regalado lo trae cualquier cobro de la cuenta: medirlo por el dinero que puso le quitaba su comisión a un abono de centavos (r3 #2).
  const trae = (renglones: Record<string, Parte>) =>
    Object.entries(renglones).some(([id, [base]]) => base > 0 || (puso.get(id) ?? 0) > 0 || !precios.get(id) || enLaOrden.cobro.isZero())
  return new Map(
    partes.flatMap(({ configId, renglones }) =>
      configId && trae(renglones) ? [[configId, suma(Object.values(renglones).map(([base]) => base)) / 100] as const] : [],
    ),
  )
}

/** Lo que regresó de un artículo en una devolución: sus centavos y sus piezas; y a cuánto estaba entonces el renglón entero (0 = no lo dice). */
type Regreso = { cents: Prisma.Decimal; piezas: Prisma.Decimal; precioHoy: Prisma.Decimal; piezasHoy: Prisma.Decimal }

/** Una fracción sin dividir: la división es la ÚLTIMA operación de quien la usa. `den` siempre es positivo. */
export type Fraccion = { num: Prisma.Decimal; den: Prisma.Decimal }

/**
 * Centavos y piezas que regresaron de cada artículo en CADA devolución completada del cobro. Sólo cuentan las que sus artículos
 * suman exactamente la venta devuelta (un ajuste de la app de reparto los guarda en bruto, como registro). La diferencia de un cambio tampoco
 * dice qué regresó —el reparto la carga al primer renglón con dinero, y lo demás se fue a la venta nueva—: cuenta como importe. Un paquete de la
 * tienda se devuelve por importe, en partes, y su cantidad sólo lo cuenta una vez en los reportes: llega sin piezas.
 */
async function devueltoPorArticulo(db: Prisma.TransactionClient, cobro: Cobro) {
  const filas = await db.$queryRaw<Array<{ orderItemId: string } & Regreso>>(Prisma.sql`
    WITH articulos AS (
      SELECT p.id, ROUND(-p.amount * 100) AS venta, a->>'orderItemId' AS "orderItemId",
             CASE WHEN jsonb_typeof(a->'amountCents') = 'number' THEN (a->>'amountCents')::numeric ELSE 0 END AS cents,
             CASE WHEN jsonb_typeof(a->'quantity') = 'number' AND p."processorData"->>'dePaquete' IS NULL THEN (a->>'quantity')::numeric ELSE 0 END AS piezas,
             CASE WHEN jsonb_typeof(a->'lineChargedCents') = 'number' THEN (a->>'lineChargedCents')::numeric ELSE 0 END AS "precioHoy",
             CASE WHEN jsonb_typeof(a->'lineQuantity') = 'number' THEN (a->>'lineQuantity')::numeric ELSE 0 END AS "piezasHoy"
      FROM "Payment" p
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(p."processorData"->'refundedItems') = 'array' THEN p."processorData"->'refundedItems' ELSE '[]'::jsonb END
      ) a
      WHERE p."venueId" = ${cobro.venueId}
        AND p."orderId" = ${cobro.orderId}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND ${sqlOrigenEconomico('p')} = ${cobro.id}
        AND ${sqlPaymentIsNotExchangeCredit('p')}
        AND p."processorData"->'exchange'->>'role' IS NULL
    )
    SELECT "orderItemId", cents, piezas, "precioHoy", "piezasHoy"
    FROM articulos
    WHERE "orderItemId" IS NOT NULL AND id IN (SELECT id FROM articulos GROUP BY id, venta HAVING SUM(cents) = venta)`)
  const porArticulo = new Map<string, Regreso[]>()
  for (const { orderItemId, cents, piezas, precioHoy, piezasHoy } of filas)
    porArticulo.set(orderItemId, [
      ...(porArticulo.get(orderItemId) ?? []),
      { cents: dec(cents), piezas: dec(piezas), precioHoy: dec(precioHoy), piezasHoy: dec(piezasHoy) },
    ])
  return porArticulo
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
  const devuelto = await devueltoPorArticulo(db, { id, venueId, orderId })
  if (devuelto.size === 0) return null
  let enArticulos = dec(0)
  const porEsquema = guardado.esquemas.map(({ configId, includeDiscount, renglones }) => {
    let [total, regreso] = [dec(0), dec(0)]
    for (const [renglon, [base, valia]] of Object.entries(renglones)) {
      total = total.plus(base)
      const regresos = devuelto.get(renglon)
      if (!regresos) continue
      const dinero = guardado.dinero[renglon]
      const [puso, , piezas] = dinero
      // Dos cuentas aparte: la comisión que se va y el dinero que se va, cada una hasta donde ESTE cobro llegó. No son la misma proporción en
      // «precio de lista»: con un descuento grande, un centavo de más en una pieza valía varios de comisión, y se le cargaban a los demás
      // artículos (Astra, Codex r10 a r12). Ahí la comisión va por pieza. En «lo cobrado» la base es dinero, y va por dinero. Un regalo no
      // devuelve dinero: cuentan sus piezas.
      const porPieza = includeDiscount || puso === 0
      const suyo = enPiezas(regresos, dinero)
      const devueltos = regresos.reduce((t, r) => t.plus(r.cents), dec(0))
      const cents = Exacto.min(puso, includeDiscount ? suyo.cents : devueltos)
      enArticulos = enArticulos.plus(cents)
      if (base > 0) regreso = regreso.plus(porPieza ? Exacto.min(base, suyo.piezas.mul(valia).div(piezas)) : cents.div(puso).mul(base))
    }
    return { configId, total, regreso }
  })

  enArticulos = enArticulos.toDecimalPlaces(50) // un tercio por tres vuelve a ser uno
  const cobrado = dec(cobro.amount).mul(100)
  const queda = Exacto.max(cobrado.minus(enArticulos), 0)
  const suelto = Exacto.min(Exacto.max(dec(ventaDevuelta).mul(100).minus(enArticulos), 0), queda)
  return new Map(
    porEsquema.flatMap(({ configId, total, regreso }) => {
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
