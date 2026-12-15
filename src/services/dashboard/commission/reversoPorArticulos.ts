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
 * o si la venta de HOY no explica AL CENTAVO la base que se comisionó en este cobro: cuenta en varios cobros (cada uno es una rebanada de
 * toda la venta), producto movido de categoría, esquema editado, renglón agregado después. Nunca adivina.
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

/** Un negocio tiene unos cuantos esquemas. Pasado el tope no se sabe quién reclama qué: la fracción de siempre. */
const TOPE_DE_ESQUEMAS = 200

const Exacto = Prisma.Decimal.clone({ precision: 100 })
const dec = (v: unknown) => new Exacto(v == null ? 0 : String(v))

/** `cents`: todo lo que regresó por el artículo. `piezas`: las de una devolución. `centsDeCambio`: el dinero de la diferencia de un cambio. */
type Devuelto = { cents: number; piezas: number; centsDeCambio: number }
/**
 * Centavos y piezas devueltos de cada artículo de la orden por TODAS las devoluciones completadas del cobro (las de `devolucionesDe`, sin
 * el crédito de un cambio; lo devuelto en la orden de un cambio posterior son artículos de ESA orden y aquí cuenta como importe). Sólo
 * cuentan las que sus artículos suman exactamente la venta devuelta: un ajuste de la app de reparto guarda el renglón en bruto, como
 * registro, y no dice cuánto dinero regresó por él.
 */
async function devueltoPorArticulo(
  db: Prisma.TransactionClient,
  cobro: { id: string; venueId: string; orderId: string },
): Promise<Map<string, Devuelto>> {
  const filas = await db.$queryRaw<
    Array<{ orderItemId: string; cents: Prisma.Decimal; piezas: Prisma.Decimal; centsDeCambio: Prisma.Decimal }>
  >(Prisma.sql`
    WITH articulos AS (
      SELECT p.id, ROUND(-p.amount * 100) AS venta, a->>'orderItemId' AS "orderItemId",
             p."processorData"->'exchange'->>'role' IS NOT NULL AS "esCambio",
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
    )
    SELECT "orderItemId", SUM(cents) AS cents,
           COALESCE(SUM(piezas) FILTER (WHERE NOT "esCambio"), 0) AS piezas,
           COALESCE(SUM(cents) FILTER (WHERE "esCambio"), 0) AS "centsDeCambio"
    FROM articulos
    WHERE "orderItemId" IS NOT NULL AND id IN (SELECT id FROM articulos GROUP BY id, venta HAVING SUM(cents) = venta)
    GROUP BY "orderItemId"`)
  return new Map(
    filas.map(f => [f.orderItemId, { cents: Number(f.cents), piezas: Number(f.piezas), centsDeCambio: Number(f.centsDeCambio) }]),
  )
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
  const { orderId } = cobro
  if (!orderId || filas.length === 0) return null
  const devuelto = await devueltoPorArticulo(db, { id: cobro.id, venueId: cobro.venueId, orderId })
  if (devuelto.size === 0) return null

  // Los esquemas que repartieron la venta: los que dejaron comisión —aunque ya estén apagados— y los vigentes ese día que no la
  // dejaron (nada suyo, persona excluida), que también reclaman sus categorías. Uno creado después de la venta no la repartió.
  const conFila = [...new Set(filas.map(f => f.configId))]
  const candidatos = await db.commissionConfig.findMany({
    take: TOPE_DE_ESQUEMAS + 1,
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
    select: {
      id: true,
      venueId: true,
      filterByCategories: true,
      categoryIds: true,
      includeTax: true,
      includeDiscount: true,
      active: true,
      updatedAt: true,
    },
    orderBy: ORDEN_DE_ESQUEMAS,
  })
  if (candidatos.length > TOPE_DE_ESQUEMAS) return null
  // Los de la sede ganan a los de la organización (`findActiveCommissionConfigs`): nunca se mezclan.
  const deLaSede = candidatos.some(c => conFila.includes(c.id) && c.venueId !== null)
  const esquemas = candidatos.filter(c => (c.venueId !== null) === deLaSede)
  // Un esquema editado después de la venta ya no dice qué cobró ese día, aunque las cuentas cuadren (Codex r2 #2). Uno apagado sí:
  // reemplazarlo sólo lo desactiva.
  if (esquemas.some(c => c.active && c.updatedAt > cobro.createdAt)) return null
  const porCategorias = esquemas.filter(c => c.filterByCategories && c.categoryIds.length > 0)
  if (porCategorias.length === 0) return null
  const propias = categoriasPropias(porCategorias)
  const reclamadas = porCategorias.flatMap(c => c.categoryIds)

  const orden = await loadOrderCommissionLines(orderId, db)
  if (orden.lines.some(l => l.cambioDeCategoria)) return null // se vendió en otra categoría (Codex r1 #1)
  // Lo que cobró cada renglón, con la misma lectura que decidió cuánto devolver por él.
  const { atribuible, cobradoCents, renglones } = await leerCobradoDeLaOrden(db, orderId)
  if (!atribuible) return null
  const cobrado = (id: string) => cobradoCents.get(id) ?? 0
  const devueltoDe = (id: string) => Math.min(devuelto.get(id)?.cents ?? 0, cobrado(id))
  const cantidad = new Map(renglones.map(r => [r.id, r.quantity]))
  // Por PIEZAS: el centavo que sobra al partir un renglón ($33.34 de $100 entre tres) no es parte de otra pieza, y un artículo gratis también
  // comisiona en «precio de lista». La diferencia de un cambio, por dinero: lo demás de esa pieza se fue a la venta nueva, no regresó.
  const parteDevuelta = ({ id }: { id: string }) => {
    const d = devuelto.get(id)
    if (!d) return 0
    const deCambio = cobrado(id) > 0 ? d.centsDeCambio / cobrado(id) : 0
    return Math.min(1, d.piezas / Math.max(1, cantidad.get(id) ?? 1) + deCambio)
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
    // (suya + t × (total − suya)) / total, con una sola división al final. Con toda la venta cobrada ya devuelta, todo se revierte; una
    // venta de $0 (sólo propina) no tiene dinero que repartir y cuenta nada más sus artículos.
    const fraccion = queda.gt(0)
      ? { num: suya.mul(queda).plus(suelto.mul(total.minus(suya))), den: total.mul(queda) }
      : { num: dec(cobro.amount).gt(0) ? total : suya, den: total }
    fracciones.set(configId, fraccion)
  }
  return fracciones
}
