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
  type SeleccionDeRenglones,
} from './commission-utils'
import { COMISION_POR_RENGLON, type CobroDeLaOrden, type OtroCobro } from './repartoPorCobro'

/**
 * De un renglón, en un cobro: los centavos que comisionó; y cómo estaba el renglón entonces: los centavos que valía para ese esquema, sus
 * piezas y los centavos que cobraba la cuenta por él.
 */
type Parte = [base: number, valia: number, piezas: number, precio: number]
/** Los términos de lo que paga el cliente: con IVA y con sus descuentos. */
const LO_QUE_PAGA: OpcionesDeBase = { includeTax: true, includeDiscount: false }
/** Lo que un cobro le comisionó a un esquema, con sus opciones de ese día. `configId: null` = renglones que ningún esquema cobra. */
export type ParteDeEsquema = OpcionesDeBase & { configId: string | null; renglones: Record<string, Parte> }

type Cobro = { id: string; venueId: string; orderId: string }

const Exacto = Prisma.Decimal.clone({ precision: 100 })
const dec = (v: unknown) => new Exacto(v == null ? 0 : String(v))
const suma = (ns: Iterable<number>) => [...ns].reduce((s, n) => s + n, 0)

/** Lo guardado de estos cobros, por id. Un cobro sin nada guardado no aparece. */
async function guardadoDe(db: Prisma.TransactionClient, venueId: string, cobros: string[]): Promise<Map<string, ParteDeEsquema[]>> {
  if (cobros.length === 0) return new Map()
  const filas = await db.paymentEffect.findMany({
    where: { venueId, kind: COMISION_POR_RENGLON, paymentId: { in: cobros } },
    select: { paymentId: true, payload: true },
    take: cobros.length, // una por cobro (`dedupeKey`)
  })
  return new Map(filas.map(f => [f.paymentId, (f.payload as unknown as { esquemas: ParteDeEsquema[] }).esquemas]))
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
 * guardado. Devuelve la base de cada esquema en pesos, sin propina. Un cobro ya guardado se queda como estaba. Con el candado de la orden.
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
  // Corre con la orden bloqueada: lo guardado se lee una vez y la cuenta se valúa una vez por combinación de términos (a lo más cuatro),
  // no una por esquema y por cobro.
  let guardado: Map<string, ParteDeEsquema[]> | undefined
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
  /** ¿La cuenta es la misma que vio ese cobro? Los mismos renglones, piezas e importes. */
  const sinCambios = (suyas: ParteDeEsquema[]) => {
    const renglones = suyas.flatMap(e => Object.entries(e.renglones))
    return (
      renglones.length === piezas.size && renglones.every(([id, [, , pz, precio]]) => piezas.get(id) === pz && precios.get(id) === precio)
    )
  }
  /** `null` mientras no se lee lo guardado; `true` si todos los otros cobros guardaron sus renglones y alguno vio otra cuenta. */
  let laCuentaCambio: boolean | null = null

  /**
   * La parte de este cobro en los renglones de un esquema. La cuenta es la de siempre (`baseDelCobro`); lo que cambia es cómo se cuenta lo que
   * ya se llevaron los otros cobros: por renglón, lo que guardaron, sea de quien fuera ese día.
   */
  const parteDelEsquema = async (
    configId: string | null,
    opciones: OpcionesDeBase,
    suyos: SeleccionDeRenglones,
  ): Promise<ParteDeEsquema> => {
    const vale = centavosPorRenglon(orden, suyos, opciones)
    const cobros = await otrosCobros(db, payment, configId ?? '')
    guardado ??= await guardadoDe(
      db,
      payment.venueId,
      cobros.map(o => o.id),
    )

    const ya = new Map<string, number>()
    /** Lo que este esquema comisionó en sus filas y aquí no le cuenta: hoy lo cobra otro, o lo comisionó en otros términos (con o sin IVA). */
    let noLeCuenta = 0
    const otros: OtroCobro[] = []
    for (const o of cobros) {
      const suyas = guardado.get(o.id)
      if (!suyas) {
        otros.push(o)
        continue
      }
      let base = 0
      for (const e of suyas) {
        const mismosTerminos = e.includeTax === opciones.includeTax && e.includeDiscount === opciones.includeDiscount
        for (const [id, [cents]] of Object.entries(e.renglones)) {
          const suyo = vale.get(id)
          let cuenta = 0
          if (suyo === undefined) {
            // Lo que ya no está en la cuenta se le sigue contando a quien lo comisionó: no pasa de lo que se vendió.
            if (e.configId === configId && !piezas.has(id)) cuenta = cents
          } else {
            const valiaParaEl = mismosTerminos ? 0 : valeParaTerminos(e).get(id)!
            if (mismosTerminos) cuenta = cents
            else if (valiaParaEl > 0) cuenta = Math.round((cents * suyo) / valiaParaEl)
            // En sus términos ese renglón vale $0 (un regalo, en «lo cobrado») y no dice cuánto cubrió: la parte proporcional de siempre.
            else if (enLaOrden.totalOrden.gt(0)) cuenta = Math.round(Math.min(1, o.monto.div(enLaOrden.totalOrden).toNumber()) * suyo)
            ya.set(id, (ya.get(id) ?? 0) + cuenta)
          }
          if (e.configId === configId) noLeCuenta += cents - cuenta
          base += cuenta
        }
      }
      otros.push({ ...o, base: new Prisma.Decimal(base).div(100) })
    }

    const enSusFilas = configId ? await alreadyCommissionedItemBase(payment.orderId, configId, db, true) : 0
    // En centavos enteros: un resto en binario (0.1 + 0.2) no puede decidir un centavo.
    const total = suma(vale.values())
    const tope = Math.round(enSusFilas * 100) - noLeCuenta
    laCuentaCambio ??= cobros.every(o => guardado!.has(o.id)) && cobros.some(o => !sinCambios(guardado!.get(o.id)!))
    let base: number
    if (laCuentaCambio) {
      // La parte proporcional de TODA la cuenta toparía con lo ya comisionado y lo que sobra se le quedaría al último cobro (Codex r5 #1): éste
      // se reparte sobre lo que FALTA, del dinero y de cada esquema. Igual para todos los esquemas, o un centavo cambia de persona (r6 #2).
      const cobrado = otros.reduce((s, o) => s.plus(o.monto), new Prisma.Decimal(0))
      const llevado = suma(otros.map(o => Math.round(Number(o.base ?? 0) * 100)))
      const deLoQueFalta = { ...enLaOrden, totalOrden: enLaOrden.totalOrden.minus(cobrado) }
      base = baseDelCobro(deLoQueFalta, (total - llevado) / 100, (tope - llevado) / 100, [])
    } else base = baseDelCobro(enLaOrden, total / 100, Math.max(0, tope) / 100, otros)
    const ids = [...vale.keys()]
    // A lo que falta de cada renglón: un cobro nunca vuelve a pagar un renglón que otro ya pagó entero.
    const partes = repartirProporcional(
      Math.round(base * 100),
      ids.map(id => Math.max(0, vale.get(id)! - (ya.get(id) ?? 0))),
    )
    return {
      configId,
      includeTax: opciones.includeTax,
      includeDiscount: opciones.includeDiscount,
      renglones: Object.fromEntries(ids.map((id, i) => [id, [partes[i], vale.get(id)!, piezas.get(id)!, precios.get(id)!]])),
    }
  }

  const partes: ParteDeEsquema[] = []
  for (const { config, suyos } of esquemas) partes.push(await parteDelEsquema(config.id, config, suyos))
  // Para que devolver un artículo que nadie comisionó no le quite nada a los demás. Se mide en lo que pagó el cliente.
  if (sinEsquema && orden.lines.some(sinEsquema)) partes.push(await parteDelEsquema(null, LO_QUE_PAGA, sinEsquema))
  await db.paymentEffect.createMany({
    data: [
      {
        venueId: payment.venueId,
        paymentId: payment.id,
        orderId: payment.orderId,
        kind: COMISION_POR_RENGLON,
        dedupeKey: `commission-by-item:${payment.id}:v1`,
        payload: { esquemas: partes } as unknown as Prisma.InputJsonValue,
        status: 'DONE',
        completedAt: new Date(),
      },
    ],
    skipDuplicates: true,
  })
  return new Map(
    partes.flatMap(p => (p.configId ? [[p.configId, suma(Object.values(p.renglones).map(([base]) => base)) / 100] as const] : [])),
  )
}

/** Una fracción sin dividir: la división es la ÚLTIMA operación de quien la usa. `den` siempre es positivo. */
export type Fraccion = { num: Prisma.Decimal; den: Prisma.Decimal }

/**
 * Centavos y piezas que regresaron de cada artículo en TODAS las devoluciones completadas del cobro. Sólo cuentan las que sus artículos
 * suman exactamente la venta devuelta (un ajuste de la app de reparto los guarda en bruto, como registro). La diferencia de un cambio tampoco
 * dice qué regresó —el reparto la carga al primer renglón con dinero, y lo demás se fue a la venta nueva—: cuenta como importe.
 */
async function devueltoPorArticulo(db: Prisma.TransactionClient, cobro: Cobro) {
  const filas = await db.$queryRaw<Array<{ orderItemId: string; cents: Prisma.Decimal; piezas: Prisma.Decimal }>>(Prisma.sql`
    WITH articulos AS (
      SELECT p.id, ROUND(-p.amount * 100) AS venta, a->>'orderItemId' AS "orderItemId",
             CASE WHEN jsonb_typeof(a->'amountCents') = 'number' THEN (a->>'amountCents')::numeric ELSE 0 END AS cents,
             CASE WHEN jsonb_typeof(a->'quantity') = 'number' THEN (a->>'quantity')::numeric ELSE 0 END AS piezas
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
    SELECT "orderItemId", SUM(cents) AS cents, SUM(piezas) AS piezas
    FROM articulos
    WHERE "orderItemId" IS NOT NULL AND id IN (SELECT id FROM articulos GROUP BY id, venta HAVING SUM(cents) = venta)
    GROUP BY "orderItemId"`)
  return new Map(filas.map(f => [f.orderItemId, { cents: dec(f.cents), piezas: dec(f.piezas) }]))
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
  const esquemas = (await guardadoDe(db, venueId, [id])).get(id)
  if (!esquemas) return null
  const devuelto = await devueltoPorArticulo(db, { id, venueId, orderId })
  if (devuelto.size === 0) return null
  let enArticulos = dec(0)
  const porEsquema = esquemas.map(({ configId, includeDiscount, renglones }) => {
    let [total, regreso] = [dec(0), dec(0)]
    for (const [renglon, [base, valia, piezas, precio]] of Object.entries(renglones)) {
      total = total.plus(base)
      const d = devuelto.get(renglon)
      if (!d || base === 0) continue
      // Al artículo se le carga lo que ESTE cobro puso por él (`base × precio / valia`), y nunca más de lo que regresó. Lo demás es importe. Así
      // la comisión que queda corresponde siempre al dinero que queda del cobro.
      const suyo = Exacto.min(d.cents, dec(base).mul(precio).div(valia))
      enArticulos = enArticulos.plus(suyo)
      const porPiezas = Exacto.min(base, d.piezas.mul(valia).div(piezas))
      // Un regalo que comisiona en «precio de lista» no devuelve dinero: cuentan sus piezas.
      const porDinero = precio === 0 ? porPiezas : suyo.mul(valia).div(precio)
      // Y en «precio de lista» la base no es dinero: el centavo de más de una pieza no pesa más que la pieza (Codex r10 #1).
      regreso = regreso.plus(includeDiscount && d.piezas.gt(0) ? Exacto.min(porDinero, porPiezas) : porDinero)
    }
    return { configId, total, regreso }
  })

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
