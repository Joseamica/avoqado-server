// src/services/inventory/reponerLoQueFalta.ts
/**
 * «Regresa al almacén lo que salió menos lo que ya regresó», renglón por renglón y una sola vez (decisión «A» del founder,
 * 28-oct; promesa y plan en docs/audit/2026-10-28-inventario-reponer-lo-que-falta/).
 *
 * - «Salió» es `renglonesQueSeReponen`: piezas, o kilos si el renglón se vendió por peso (hz:7bbc2870:D2), igual que las descuenta la
 *   venta. Única excepción: la venta nueva de un cambio que nunca registró su venta no regresa nada.
 * - «Ya resuelto» son las líneas CUSTOMER_RETURN de la venta (las que se reponen y las `NO_REPONER`). Las devoluciones anteriores a
 *   este arreglo no dejaron anotación y no se adivinan: para esas ventas, igual que hoy (decisión «A» del founder, 28-oct).
 * - Quien devuelve (la TPV, el panel o el POS, y el Cambio) lo calcula y anota DENTRO de su transacción, bajo el candado de la
 *   orden: dos devoluciones a la vez no reponen dos veces. El stock se aplica después del commit con `applyCustomerReturnPosting`.
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { devolucionCubreLaVenta, sumarDevuelto } from '@/services/shared/devolucionCompleta'
import { diferenciaEnCentavos } from '@/services/shared/orderBalance'
import { esValeRevendido } from '@/services/shared/renglonDeVale'
import { baseQuantity, createCustomerReturnPostingInTx } from './inventoryPosting.service'

const TOPE = 500

type Db = Pick<Prisma.TransactionClient, 'orderItem' | 'inventoryPosting' | 'inventoryPostingLine' | 'exchange' | 'payment'>

interface RenglonQueSeRepone {
  orderItemId: string
  productId: string
  /** En la unidad del almacén: kilos si el renglón es una pesada; piezas si no. */
  quantity: number
  /** Vendido por peso: UN renglón de cantidad 1 con sus kilos en `weightQuantity`; se devuelve entero o no se devuelve. */
  esPesada: boolean
  /** Lo que costó cada pieza (la pesada entera), en centavos. */
  centavosPorPieza: number
}

/**
 * CUÁNTO repone cada renglón de la venta, sin escribir nada: lo que salió (o lo elegido en `items`, ya en la unidad del almacén), sin
 * productos sueltos, sin vales revendidos y sin renglones liberados de área-ticket que esta cuenta no dedujo. NO mira si el inventario
 * está prendido: eso lo decide quien repone (`restockItem`) o la anotación (`createCustomerReturnPostingInTx`). Es la regla única que
 * usan `restockOrderItems` y «lo que falta por reponer» (`inventory/reponerLoQueFalta.ts`).
 */
export async function renglonesQueSeReponen(
  db: Pick<Prisma.TransactionClient, 'orderItem' | 'inventoryPosting'>,
  venueId: string,
  orderId: string,
  items?: Array<{ orderItemId: string; quantity: number }>,
): Promise<RenglonQueSeRepone[]> {
  const selected = items ? new Map(items.map(item => [item.orderItemId, item.quantity])) : null
  const result: RenglonQueSeRepone[] = []
  let cursor: string | undefined
  do {
    const page = await db.orderItem.findMany({
      where: { orderId, order: { venueId }, productId: { not: null }, ...(selected ? { id: { in: [...selected.keys()] } } : {}) },
      select: {
        id: true,
        productId: true,
        quantity: true,
        weightQuantity: true,
        total: true,
        areaTicketLineId: true,
        releasedAreaTicketLineId: true,
        areaTicketLine: { select: { areaTicket: { select: { orderId: true } } } },
      },
      orderBy: { id: 'asc' },
      take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    const releasedIds = page.filter(item => item.areaTicketLineId && !item.areaTicketLine?.areaTicket.orderId).map(item => item.id)
    const ownPosting = releasedIds.length
      ? await db.inventoryPosting.findUnique({
          where: { venueId_sourceKind_sourceId_effectKind: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE' } },
          select: {
            lines: {
              where: { effectKey: { in: releasedIds } },
              select: { effectKey: true },
              take: 100,
            },
          },
        })
      : null
    const deductionIds = new Set(ownPosting?.lines.map(line => line.effectKey))
    for (const item of page) {
      const quantity = selected ? (selected.get(item.id) ?? 0) : baseQuantity(item).toNumber()
      if (!item.productId || quantity <= 0) continue
      // El posting propio también acredita una deducción PENDIENTE: su reposición la compensa cuando se recupere.
      if (esValeRevendido(item) || (item.areaTicketLineId && !item.areaTicketLine?.areaTicket.orderId && !deductionIds.has(item.id)))
        continue
      result.push({
        orderItemId: item.id,
        productId: item.productId,
        quantity,
        esPesada: item.weightQuantity != null,
        centavosPorPieza: Math.round((Number(item.total) * 100) / item.quantity),
      })
    }
    cursor = page.length === 100 ? page[page.length - 1].id : undefined
  } while (cursor)
  return result
}

export interface Falta {
  orderItemId: string
  productId: string
  /** En la unidad del almacén: kilos de una pesada, piezas de lo demás. */
  falta: number
  esPesada: boolean
  centavosPorPieza: number
}

/** Las piezas que pide devolver el panel, el POS o el Cambio, en la unidad del almacén y topadas por lo que falta: «1» de una pesada son
 *  todos sus kilos. */
export const enElAlmacen = (piezas: number, f: Falta): number => (f.esPesada && piezas > 0 ? f.falta : Math.min(piezas, f.falta))

/** La venta nueva de un cambio que nunca registró su venta (cancelado, o cobro tardío tras liberarlo): no salió nada. */
async function nuncaSalio(db: Db, venueId: string, orderId: string): Promise<boolean> {
  const cambio = await db.exchange.findFirst({ where: { venueId, newOrderId: orderId }, select: { status: true, reviewReason: true } })
  return (
    !!cambio && (cambio.status === 'CANCELLED' || (cambio.status === 'NEEDS_REVIEW' && cambio.reviewReason === 'LATE_CHARGE_AFTER_RELEASE'))
  )
}

/**
 * Lo ya resuelto de cada renglón: las líneas CUSTOMER_RETURN de la venta (las que se reponen y las `NO_REPONER`). Las devoluciones
 * anteriores a este arreglo no dejaron anotación y NO se adivinan (decisión «A» del founder, 28-oct, tras 3 rondas de Codex en las
 * que cada regla para leerlas abría otro hueco): para esas ventas el comportamiento es el de hoy. Rebasar el tope no adivina:
 * devuelve `null` y quien llama no repone nada.
 */
async function yaResuelto(db: Db, venueId: string, orderId: string): Promise<Map<string, number> | null> {
  const lineas = await db.inventoryPostingLine.findMany({
    where: { posting: { venueId, orderId, effectKind: 'CUSTOMER_RETURN' }, orderItemId: { not: null } },
    select: { orderItemId: true, expectedQuantityBase: true },
    take: TOPE + 1,
  })
  if (lineas.length > TOPE) {
    logger.error('Venta con demasiados regresos anotados: no se repone nada', { venueId, orderId })
    return null
  }
  const resuelto = new Map<string, number>()
  for (const l of lineas) resuelto.set(l.orderItemId!, (resuelto.get(l.orderItemId!) ?? 0) + Number(l.expectedQuantityBase))
  return resuelto
}

/** Lo que falta por reponer de cada renglón de la venta (sólo los que tienen algo). */
export async function faltaPorReponerEnTx(db: Db, venueId: string, orderId: string): Promise<Map<string, Falta>> {
  const falta = new Map<string, Falta>()
  const renglones = await renglonesQueSeReponen(db, venueId, orderId)
  if (renglones.length === 0 || (await nuncaSalio(db, venueId, orderId))) return falta
  const resuelto = await yaResuelto(db, venueId, orderId)
  if (!resuelto) return falta
  for (const r of renglones) {
    const queda = Math.max(0, r.quantity - (resuelto.get(r.orderItemId) ?? 0))
    if (queda <= 0) continue
    const { orderItemId, productId, esPesada, centavosPorPieza } = r
    falta.set(orderItemId, { orderItemId, productId, falta: queda, esPesada, centavosPorPieza })
  }
  return falta
}

/** `FALTA_UN_CENTAVO`: toda devuelta, menos el centavo que tampoco se cobró. */
export type ComoQuedaDevuelta = 'NO' | 'TODA' | 'FALTA_UN_CENTAVO'

/**
 * ¿Con esta devolución la venta queda toda devuelta? La misma suma de siempre (`crossedFullRefundThreshold` de la terminal), leída
 * dentro de la transacción y bajo el candado de la orden: lo devuelto de VENTA contra la mercancía (total sin propina).
 */
export async function comoQuedaDevueltaEnTx(
  db: Pick<Prisma.TransactionClient, 'order' | 'payment'>,
  venueId: string,
  orderId: string,
  estaVezPesos: number,
): Promise<ComoQuedaDevuelta> {
  const orden = await db.order.findUnique({ where: { id: orderId }, select: { venueId: true, total: true, tipAmount: true } })
  if (!orden || orden.venueId !== venueId) return 'NO'
  // Misma lectura que hacía la terminal (venta de cada devolución COMPLETED), acotada: una venta no tiene mil devoluciones.
  const devoluciones = await db.payment.findMany({
    where: { venueId, orderId, type: 'REFUND', status: 'COMPLETED' },
    select: { amount: true, reopenedAmount: true },
    take: TOPE + 1,
  })
  if (devoluciones.length > TOPE) {
    logger.error('Venta con demasiadas devoluciones: no se repone el inventario de la devolución completa', { venueId, orderId })
    return 'NO'
  }
  const mercancia = Math.max(0, Number(orden.total) - Number(orden.tipAmount ?? 0))
  if (diferenciaEnCentavos(mercancia, 0) <= 0) return 'NO'
  const { devuelto, reabierto } = sumarDevuelto(devoluciones)
  const cubre = (importe: number) => devolucionCubreLaVenta(db, { venueId, orderId, mercancia, devuelto: importe, reabierto })
  if (!(await cubre(devuelto)) || (await cubre(devuelto - estaVezPesos))) return 'NO'
  return diferenciaEnCentavos(mercancia, devuelto) > 0 ? 'FALTA_UN_CENTAVO' : 'TODA'
}

export const quedaTodaDevueltaEnTx = async (...args: Parameters<typeof comoQuedaDevueltaEnTx>): Promise<boolean> =>
  (await comoQuedaDevueltaEnTx(...args)) !== 'NO'

export interface Regreso {
  postingId: string | null
  /** Recetas de restaurante: siguen por `restockItem` después del commit, como hoy (no entran a este saldo de piezas). */
  recetas: Array<{ orderItemId: string; quantity: number }>
}

/**
 * Anota UN regreso por devolución (la llave del posting es la devolución): lo que se repone y lo resuelto que no vuelve al estante.
 * Sin `eligibility`, la anotación toma la del momento, como hoy en la terminal y en el panel.
 */
export async function anotarRegresoEnTx(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    orderId: string
    refundPaymentId: string
    staffId?: string | null
    motivo: string
    reponer: Array<{
      orderItemId: string
      productId: string
      cantidad: number
      eligibility?: { inventoryMethod: string | null; eligible: boolean }
    }>
    noReponer: Array<{ orderItemId: string; productId: string; cantidad: number }>
  },
): Promise<Regreso> {
  const reponer = args.reponer.filter(r => r.cantidad > 0)
  const noReponer = args.noReponer.filter(r => r.cantidad > 0)
  if (reponer.length === 0 && noReponer.length === 0) return { postingId: null, recetas: [] }
  // Codex c1 #3: el producto se clasifica UNA vez (pieza o receta) y de esa lectura salen la elegibilidad de su línea y el camino
  // de recetas; con dos lecturas, un cambio de método en medio regresaba la prenda por los dos caminos.
  const productIds = [...new Set(reponer.filter(r => !r.eligibility).map(r => r.productId))]
  const productos = productIds.length
    ? await tx.product.findMany({
        where: { venueId: args.venueId, id: { in: productIds } },
        select: { id: true, trackInventory: true, inventoryMethod: true, inventory: { select: { id: true } } },
        take: productIds.length,
      })
    : []
  const porId = new Map(productos.map(p => [p.id, p]))
  const deReceta = new Set(productos.filter(p => p.trackInventory && p.inventoryMethod === 'RECIPE').map(p => p.id))
  const elegibilidad = (productId: string) => {
    const p = porId.get(productId)
    return {
      inventoryMethod: p?.inventoryMethod ?? null,
      eligible: !!(p?.trackInventory && p.inventoryMethod === 'QUANTITY' && p.inventory),
    }
  }
  const posting = await createCustomerReturnPostingInTx(tx, {
    venueId: args.venueId,
    refundPaymentId: args.refundPaymentId,
    orderId: args.orderId,
    staffId: args.staffId,
    motivo: args.motivo,
    lines: [
      ...reponer.map(r => ({
        orderItemId: r.orderItemId,
        productId: r.productId,
        quantity: r.cantidad,
        eligibility: r.eligibility ?? elegibilidad(r.productId),
      })),
      ...noReponer.map(r => ({
        orderItemId: r.orderItemId,
        productId: r.productId,
        quantity: r.cantidad,
        noReponer: { reason: 'NOT_RESTOCKED' },
      })),
    ],
  })
  return {
    postingId: posting?.id ?? null,
    recetas: reponer
      .filter(r => !r.eligibility && deReceta.has(r.productId))
      .map(r => ({ orderItemId: r.orderItemId, quantity: r.cantidad })),
  }
}

/** La venta quedó toda devuelta: se anota el regreso de TODO lo que falta, con la elegibilidad del momento. */
export async function anotarRegresoDeLaVentaEnTx(
  tx: Prisma.TransactionClient,
  args: { venueId: string; orderId: string; refundPaymentId: string; staffId?: string | null },
): Promise<Regreso> {
  const falta = await faltaPorReponerEnTx(tx, args.venueId, args.orderId)
  return anotarRegresoEnTx(tx, {
    ...args,
    motivo: 'Devolución: regresa al inventario',
    reponer: [...falta.values()].map(f => ({ orderItemId: f.orderItemId, productId: f.productId, cantidad: f.falta })),
    noReponer: [],
  })
}

/**
 * Devolución por ARTÍCULOS (panel y POS): cada artículo devuelto queda resuelto, topado por lo que falta de su renglón; el elegido
 * para reponer vuelve al estante y el otro queda `NO_REPONER`. La venta nueva de un cambio que nunca salió no regresa nada.
 */
export async function anotarRegresoDeArticulosEnTx(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    orderId: string
    refundPaymentId: string
    staffId?: string | null
    articulos: ReadonlyArray<{ orderItemId: string; quantity: number }>
    reponerIds: ReadonlySet<string>
  },
): Promise<Regreso> {
  const falta = await faltaPorReponerEnTx(tx, args.venueId, args.orderId)
  const pedidos = new Map<string, number>()
  for (const a of args.articulos) pedidos.set(a.orderItemId, (pedidos.get(a.orderItemId) ?? 0) + a.quantity)
  const reponer: Array<{ orderItemId: string; productId: string; cantidad: number }> = []
  const noReponer: Array<{ orderItemId: string; productId: string; cantidad: number }> = []
  for (const [orderItemId, cantidad] of pedidos) {
    const f = falta.get(orderItemId)
    if (!f) continue
    const linea = { orderItemId, productId: f.productId, cantidad: enElAlmacen(cantidad, f) }
    ;(args.reponerIds.has(orderItemId) ? reponer : noReponer).push(linea)
  }
  return anotarRegresoEnTx(tx, { ...args, motivo: 'Devolución: regresa al inventario', reponer, noReponer })
}
