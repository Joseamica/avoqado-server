// src/services/dashboard/commission/reversoPorArticulos.ts
/**
 * 🔴 DINERO (hz:4df666f1:D1): qué fracción de SU comisión pierde cada esquema cuando la devolución dice qué artículos regresaron.
 *
 * El reverso usaba la fracción devuelta del cobro entero para todos los esquemas: de café $20 + postre $100, devolver el postre
 * dejaba la comisión del café en $0.33 en vez de $2.00. Ahora cada esquema por categorías —y el del sobrante— pierde la base de SUS
 * renglones devueltos, con la misma aritmética con que se calculó (`baseDeRenglones`). Lo devuelto sin artículo (por importe, o de
 * algo que no es de esta venta) se reparte, como siempre, en proporción a lo que queda de cada uno.
 *
 * Devuelve `null` —la fracción de siempre, para TODOS los esquemas del cobro— si no hay artículos, si ningún esquema es por categorías
 * o si la venta de HOY no explica AL CENTAVO la base que se comisionó: cuenta en varios cobros (cada uno es una rebanada de toda la
 * venta), producto movido de categoría, esquema editado, renglón agregado después. Nunca adivina.
 *
 * Se llama con el candado de la orden tomado (`createRefundCommission`).
 */
import { Prisma } from '@prisma/client'
import { leerCobradoDeLaOrden } from '../../fiscal/cobradoDeLaOrden'
import { sqlOrigenEconomico, sqlPaymentIsNotExchangeCredit } from '../../exchanges/exchangeMarks'
import { baseDeRenglones, deCategorias, esquemaVigenteEl, loadOrderCommissionLines, sobranteDe } from './commission-utils'
import { categoriasPropias, ORDEN_DE_ESQUEMAS } from './duenoDeCategorias'

/** Una fracción sin dividir: la división es la ÚLTIMA operación de quien la usa. `den` siempre es positivo. */
export type Fraccion = { num: Prisma.Decimal; den: Prisma.Decimal }

const Exacto = Prisma.Decimal.clone({ precision: 100 })
const dec = (v: unknown) => new Exacto(v == null ? 0 : String(v))

/**
 * Centavos devueltos de cada artículo por TODAS las devoluciones completadas del cobro (las de `devolucionesDe`: con su cadena y sin
 * el crédito de un cambio). Sólo cuentan las que sus artículos suman exactamente la venta devuelta: un ajuste de la app de reparto
 * guarda el renglón en bruto, como registro, y no dice cuánto dinero regresó por él.
 */
async function devueltoPorArticulo(db: Prisma.TransactionClient, venueId: string, originalPaymentId: string): Promise<Map<string, number>> {
  const filas = await db.$queryRaw<Array<{ orderItemId: string; cents: Prisma.Decimal }>>(Prisma.sql`
    WITH articulos AS (
      SELECT p.id, ROUND(-p.amount * 100) AS venta, a->>'orderItemId' AS "orderItemId",
             CASE WHEN jsonb_typeof(a->'amountCents') = 'number' THEN (a->>'amountCents')::numeric ELSE 0 END AS cents
      FROM "Payment" p
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(p."processorData"->'refundedItems') = 'array' THEN p."processorData"->'refundedItems' ELSE '[]'::jsonb END
      ) a
      WHERE p."venueId" = ${venueId}
        AND p.type = 'REFUND'
        AND p.status = 'COMPLETED'
        AND ${sqlOrigenEconomico('p')} = ${originalPaymentId}
        AND ${sqlPaymentIsNotExchangeCredit('p')}
    )
    SELECT "orderItemId", SUM(cents) AS cents
    FROM articulos
    WHERE "orderItemId" IS NOT NULL AND id IN (SELECT id FROM articulos GROUP BY id, venta HAVING SUM(cents) = venta)
    GROUP BY "orderItemId"`)
  return new Map(filas.map(f => [f.orderItemId, Number(f.cents)]))
}

export async function fraccionesPorArticulos(
  db: Prisma.TransactionClient,
  input: {
    cobro: { id: string; venueId: string; orderId: string | null; amount: Prisma.Decimal; createdAt: Date }
    /** La venta devuelta por TODAS las devoluciones del cobro, en pesos y en positivo. */
    ventaDevuelta: unknown
    /** Las comisiones vivas del cobro. */
    filas: Array<{ configId: string; baseAmount: unknown; tipAmount: unknown }>
  },
): Promise<Map<string, Fraccion> | null> {
  const { cobro, filas } = input
  if (!cobro.orderId || filas.length === 0) return null
  const devuelto = await devueltoPorArticulo(db, cobro.venueId, cobro.id)
  if (devuelto.size === 0) return null

  // Los esquemas que repartieron la venta: los que dejaron comisión —aunque ya estén apagados— y los vigentes ese día que no la
  // dejaron (nada suyo, persona excluida), que también reclaman sus categorías. Uno creado después de la venta no la repartió.
  const conFila = [...new Set(filas.map(f => f.configId))]
  const candidatos = await db.commissionConfig.findMany({
    where: {
      OR: [
        { id: { in: conFila } },
        {
          AND: [
            esquemaVigenteEl(cobro.createdAt),
            { createdAt: { lte: cobro.createdAt } },
            { OR: [{ venueId: cobro.venueId }, { venueId: null, org: { venues: { some: { id: cobro.venueId } } } }] },
          ],
        },
      ],
    },
    select: { id: true, venueId: true, filterByCategories: true, categoryIds: true, includeTax: true, includeDiscount: true },
    orderBy: ORDEN_DE_ESQUEMAS,
  })
  // Los de la sede ganan a los de la organización (`findActiveCommissionConfigs`): nunca se mezclan.
  const deLaSede = candidatos.some(c => conFila.includes(c.id) && c.venueId !== null)
  const esquemas = candidatos.filter(c => (c.venueId !== null) === deLaSede)
  const porCategorias = esquemas.filter(c => c.filterByCategories && c.categoryIds.length > 0)
  if (porCategorias.length === 0) return null
  const propias = categoriasPropias(porCategorias)
  const reclamadas = porCategorias.flatMap(c => c.categoryIds)

  const orden = await loadOrderCommissionLines(cobro.orderId, db)
  // Lo que cobró cada renglón, con la misma lectura que decidió cuánto devolver por él.
  const { atribuible, cobradoCents } = await leerCobradoDeLaOrden(db, cobro.orderId)
  if (!atribuible) return null
  const devueltoDe = (id: string) => Math.min(devuelto.get(id) ?? 0, cobradoCents.get(id) ?? 0)
  const parteDevuelta = (linea: { id: string }) => {
    const cents = devueltoDe(linea.id)
    return cents > 0 ? cents / cobradoCents.get(linea.id)! : 0
  }

  // Lo devuelto que no dice artículo se reparte sobre lo que queda del cobro: t = suelto / (cobrado − artículos).
  const enArticulos = dec(orden.lines.reduce((s, l) => s + devueltoDe(l.id), 0)).div(100)
  const queda = dec(cobro.amount).minus(enArticulos)
  if (queda.lt(0)) return null
  const suelto = Exacto.min(Exacto.max(dec(input.ventaDevuelta).minus(enArticulos), 0), queda)

  const fracciones = new Map<string, Fraccion>()
  for (const configId of conFila) {
    const esquema = esquemas.find(c => c.id === configId)
    if (!esquema) return null
    const suyos = propias.has(configId) ? deCategorias(propias.get(configId)!) : sobranteDe(reclamadas)
    const total = dec(baseDeRenglones(orden, suyos, esquema))
    const comisionado = filas
      .filter(f => f.configId === configId)
      .reduce((s, f) => s.plus(dec(f.baseAmount)).minus(dec(f.tipAmount)), dec(0))
    if (!total.eq(comisionado)) return null
    if (total.lte(0)) continue // sólo propina: la venta no le quita nada
    const suya = Exacto.min(dec(baseDeRenglones(orden, suyos, esquema, parteDevuelta)), total)
    // (suya + t × (total − suya)) / total, con una sola división al final. Sin nada por devolver, todo regresó (también lo de $0).
    fracciones.set(
      configId,
      queda.eq(0)
        ? { num: dec(1), den: dec(1) }
        : { num: suya.mul(queda).plus(suelto.mul(total.minus(suya))), den: total.mul(queda) },
    )
  }
  return fracciones
}
