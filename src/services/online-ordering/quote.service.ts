// src/services/online-ordering/quote.service.ts
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { MAX_CART_LINES, MAX_LINE_QUANTITY, NOTE_MAX_LENGTH } from './constants'
import {
  exceedsQueryLimits,
  isUnsatisfiable,
  loadCategoryVisibility,
  ONLINE_PRODUCT_SELECT,
  ONLINE_PRODUCT_WHERE,
  toVisibleProduct,
  type CategorySchedule,
  type VisibleGroup,
  type VisibleModifier,
  type VisibleProduct,
} from './menu.service'
import { getSettings } from './settings.service'
import { tiposDe, type Tipo } from '@/services/credits/palabrasDelPaquete'
import { contenidoDelPaquete, paquetesVendiblesEnTienda, paraQueSirve, versionDelPaquete } from './paqueteDeLaTienda'
import { textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import type { CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import type { BeneficioAplicado, BeneficioElegido, OfertaDeBeneficios, QuoteConBeneficios } from './beneficios.service'

export interface CartModifierInput {
  modifierId: string
  quantity?: number
}
/** Un renglón del carrito: un producto (`productId`) o un paquete de la tienda (`creditPackId`, cantidad 1). Exactamente uno (la ruta). */
export interface CartItemInput {
  productId?: string
  creditPackId?: string
  /** Sólo al pedir y sólo en un paquete: el `packVersion` de la cotización que la clienta confirmó. */
  packVersion?: string
  quantity: number
  modifiers?: CartModifierInput[]
  note?: string | null
  /** hz:a5bfc2b4:D1: pidió pagar este renglón aunque su paquete lo cubra. */
  aparte?: boolean
  /** hz:a5bfc2b4:D1, sólo al pedir: cuántas unidades vio pagadas con su paquete. Al cotizar no se lee: lo decide el SERVIDOR. */
  conPaquete?: number
}
export interface PricedModifier {
  modifierId: string
  name: string
  /** Cuántos de este extra por UNA unidad del platillo. */
  quantity: number
  /** Precio por unidad del extra (F2: así se guarda, como la terminal). */
  unitPrice: Prisma.Decimal
}
export interface PricedLine {
  productId: string
  productName: string
  productSku: string | null
  categoryName: string
  quantity: number
  unitPrice: Prisma.Decimal
  modifiers: PricedModifier[]
  note: string | null
  lineTotal: Prisma.Decimal
  /** Índice (desde 0) del renglón del carrito de entrada. Opcional: las cotizaciones guardadas antes no lo traen. */
  lineIndex?: number
  /** hz:a5bfc2b4:D1: cuántas unidades paga su paquete; `lineTotal` ya no trae su precio base, sólo sus extras. */
  conPaquete?: number
}
/** Paquete en el folio (hz:433063d4:D18): el renglón cotizado de un paquete, con la foto con que se vendería (sin titular). */
export interface PricedPackLine {
  lineIndex: number
  creditPackId: string
  name: string
  unitPrice: Prisma.Decimal
  lineTotal: Prisma.Decimal
  snapshot: CreditPackSnapshot
  /** `paraQueSirve`. Opcional: sólo en un paquete para varias clases; las cotizaciones guardadas antes no lo traen. */
  goodFor?: string[]
  /** hz:05efe1a4:D2: sólo si cuenta desde la primera: los tipos de lo que trae, para decir «primera clase» o «primera cita». */
  productTypes?: Tipo[]
}
export type QuoteIssueCode =
  | 'EMPTY_CART'
  | 'TOO_MANY_LINES'
  | 'QUANTITY_INVALID'
  | 'PRODUCT_UNAVAILABLE'
  | 'MODIFIER_INVALID'
  | 'MODIFIER_GROUP_REQUIRED'
  | 'MODIFIER_GROUP_SINGLE'
  | 'MODIFIER_GROUP_MAX'
  | 'BELOW_MINIMUM'
  | 'PACK_UNAVAILABLE'
  | 'PACK_DUPLICATE'
  | 'PACK_NEEDS_SESSION'
  | 'PACK_NADIE_ONLY'
export interface QuoteIssue {
  code: QuoteIssueCode
  productId?: string
  groupId?: string
  /** M-5: índice (desde 0) del renglón del carrito; el mismo platillo puede ir dos veces. Falta en los avisos del carrito entero. */
  lineIndex?: number
  message: string
}
export interface QuoteResult {
  ok: boolean
  lines: PricedLine[]
  /** Los renglones de paquete, aparte de `lines` (que siguen siendo sólo productos). */
  packs: PricedPackLine[]
  /** `subtotal` y `total` incluyen los paquetes; esto es lo de los productos solos. */
  subtotal: Prisma.Decimal
  subtotalSinPaquetes: Prisma.Decimal
  total: Prisma.Decimal
  minOrderAmount: Prisma.Decimal
  issues: QuoteIssue[]
}

const ZERO = new Prisma.Decimal(0)

/**
 * R17: el cotizador NO usa la carta recortada. Consulta directo los productos del carrito (≤ MAX_CART_LINES distintos) con
 * TODOS sus grupos y opciones, con las mismas reglas de la carta (`ONLINE_PRODUCT_WHERE`, categoría activa, horario propio de
 * la categoría y menú vigente, H4). Un producto que no cupo completo en la consulta no se cotiza: su renglón sale como no
 * disponible. Tampoco pasa por el caché de 60 s de `getPublicMenu`: un precio o una disponibilidad deben estar vigentes al
 * cotizar dinero.
 */
async function loadQuotableProducts(venueId: string, ids: string[], now: Date, sinHorario: boolean): Promise<Map<string, VisibleProduct>> {
  const out = new Map<string, VisibleProduct>()
  if (ids.length === 0) return out
  const rows = await prisma.product.findMany({
    where: { venueId, id: { in: ids }, ...ONLINE_PRODUCT_WHERE, category: { active: true } },
    take: MAX_CART_LINES,
    select: ONLINE_PRODUCT_SELECT,
  })
  if (rows.length === 0) return out
  // H4: sólo las categorías de lo pedido, cada una con su horario propio; sus menús se leen sólo para ellas.
  const categories = new Map<string, CategorySchedule>()
  for (const r of rows) {
    categories.set(r.categoryId, {
      id: r.categoryId,
      availableFrom: r.category.availableFrom,
      availableUntil: r.category.availableUntil,
      availableDays: r.category.availableDays,
    })
  }
  // F12: sólo el modo caja lleva la opción (la llamada de la tienda queda idéntica).
  const isVisibleNow = sinHorario
    ? await loadCategoryVisibility(venueId, now, [...categories.values()], { modoCaja: true })
    : await loadCategoryVisibility(venueId, now, [...categories.values()])
  for (const row of rows) {
    // M-4: lo que la carta no ofrece por imposible tampoco se cotiza.
    if (isVisibleNow(row.categoryId) && !exceedsQueryLimits(row) && !isUnsatisfiable(row)) out.set(row.id, toVisibleProduct(row))
  }
  return out
}

/**
 * ÚNICA fuente de verdad de precios para la tienda en línea. Recalcula todo contra los productos VIGENTES del servidor:
 * nunca confía en un total que mande el navegador. Precios con IVA incluido (`contratoDePrecio: IVA_INCLUIDO`).
 * F12 (`modoCaja`, «Ya llegó»): sin el pedido mínimo ni el horario del día (`loadCategoryVisibility`); el producto, sus extras y la
 * vigencia por fecha de su menú se exigen igual. Con `conHorario` (hz:a5bfc2b4:D1: se prepara para la salida de una clase), también el
 * horario del día, a la hora de `now`.
 */
export async function quoteCart(
  venueId: string,
  items: CartItemInput[],
  opts: { now?: Date; modoCaja?: boolean; conHorario?: boolean; customerId?: string | null } = {},
): Promise<QuoteResult> {
  const issues: QuoteIssue[] = []
  const lines: PricedLine[] = []
  const packs: PricedPackLine[] = []
  const now = opts.now ?? new Date()

  if (items.length === 0) issues.push({ code: 'EMPTY_CART', message: 'Tu carrito está vacío.' })
  if (items.length > MAX_CART_LINES) {
    issues.push({ code: 'TOO_MANY_LINES', message: `Máximo ${MAX_CART_LINES} renglones por pedido.` })
  }
  const cart = items.slice(0, MAX_CART_LINES)
  // Paquete en el folio: un renglón con `creditPackId` es de paquete; los de producto se cotizan EXACTAMENTE como antes.
  const productIds = cart.flatMap(i => (!i.creditPackId && i.productId ? [i.productId] : []))
  const packIds = [...new Set(cart.flatMap(i => (i.creditPackId ? [i.creditPackId] : [])))]

  const [products, settings, vendibles] = await Promise.all([
    loadQuotableProducts(venueId, [...new Set(productIds)], now, opts.modoCaja === true && !opts.conHorario),
    getSettings(venueId),
    // Sin paquetes, o sin sesión (ningún paquete se cotiza), no se lee nada más. Si no, paquete y renglones de una sola foto de la base
    // (Prisma los lee en dos consultas).
    packIds.length > 0 && opts.customerId
      ? prisma.$transaction(tx => paquetesVendiblesEnTienda(tx, venueId, packIds), {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        })
      : null,
  ])

  const paquetesVistos = new Set<string>()
  for (const [lineIndex, item] of cart.entries()) {
    if (item.creditPackId) {
      const creditPackId = item.creditPackId
      const aviso = (code: QuoteIssueCode, message: string) => issues.push({ code, lineIndex, message })
      if (item.quantity !== 1) aviso('QUANTITY_INVALID', 'Un paquete se compra de uno en uno.')
      // El mismo valor con que `createOnlineOrder` llena `requiresAcceptance` («Nadie» sólo con `=== false`).
      else if (settings.requiresAcceptance !== false) aviso('PACK_NADIE_ONLY', textoDePaquete('PACK_NADIE_ONLY'))
      else if (!opts.customerId) aviso('PACK_NEEDS_SESSION', textoDePaquete('PACK_NEEDS_SESSION'))
      else if (paquetesVistos.has(creditPackId)) aviso('PACK_DUPLICATE', textoDePaquete('PACK_DUPLICATE'))
      else {
        paquetesVistos.add(creditPackId)
        const vendible = vendibles?.get(creditPackId)
        if (!vendible) aviso('PACK_UNAVAILABLE', textoDePaquete('PACK_UNAVAILABLE'))
        else {
          const { pack, snapshotBase } = vendible
          const goodFor = paraQueSirve(pack)
          packs.push({
            lineIndex,
            creditPackId,
            name: pack.name,
            unitPrice: pack.price,
            lineTotal: pack.price,
            snapshot: snapshotBase,
            ...(goodFor && { goodFor }),
            ...(snapshotBase.validityStartsOnFirstClass && { productTypes: tiposDe(pack.items) }),
          })
        }
      }
      continue
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_LINE_QUANTITY) {
      issues.push({
        code: 'QUANTITY_INVALID',
        productId: item.productId,
        lineIndex,
        message: `La cantidad debe ser un entero entre 1 y ${MAX_LINE_QUANTITY}.`,
      })
      continue
    }
    const product = item.productId ? products.get(item.productId) : undefined
    if (!product) {
      issues.push({
        code: 'PRODUCT_UNAVAILABLE',
        productId: item.productId,
        lineIndex,
        message: 'Un producto de tu pedido ya no está disponible.',
      })
      continue
    }

    const index = new Map<string, { group: VisibleGroup; modifier: VisibleModifier }>()
    for (const g of product.groups) for (const m of g.modifiers) index.set(m.id, { group: g, modifier: m })

    const picked: PricedModifier[] = []
    const perGroupQty = new Map<string, number>()
    const perGroupDistinct = new Map<string, number>()
    let broken = false

    for (const sel of item.modifiers ?? []) {
      const qty = sel.quantity ?? 1
      const hit = index.get(sel.modifierId)
      if (!hit || !Number.isInteger(qty) || qty < 1 || qty > MAX_LINE_QUANTITY) {
        issues.push({ code: 'MODIFIER_INVALID', productId: item.productId, lineIndex, message: 'Una opción de tu pedido ya no es válida.' })
        broken = true
        continue
      }
      picked.push({ modifierId: hit.modifier.id, name: hit.modifier.name, quantity: qty, unitPrice: hit.modifier.price })
      perGroupQty.set(hit.group.id, (perGroupQty.get(hit.group.id) ?? 0) + qty)
      perGroupDistinct.set(hit.group.id, (perGroupDistinct.get(hit.group.id) ?? 0) + 1)
    }

    for (const g of product.groups) {
      const chosen = perGroupQty.get(g.id) ?? 0
      const min = g.required ? Math.max(1, g.minSelections) : g.minSelections
      if (chosen < min) {
        issues.push({
          code: 'MODIFIER_GROUP_REQUIRED',
          productId: item.productId,
          groupId: g.id,
          lineIndex,
          message: min > 1 ? `En «${g.name}» elige al menos ${min} opciones.` : `Elige una opción de «${g.name}».`,
        })
        broken = true
      }
      if (!g.allowMultiple && ((perGroupDistinct.get(g.id) ?? 0) > 1 || chosen > 1)) {
        issues.push({
          code: 'MODIFIER_GROUP_SINGLE',
          productId: item.productId,
          groupId: g.id,
          lineIndex,
          message: `En «${g.name}» sólo puedes elegir una opción.`,
        })
        broken = true
      }
      if (g.maxSelections !== null && chosen > g.maxSelections) {
        issues.push({
          code: 'MODIFIER_GROUP_MAX',
          productId: item.productId,
          groupId: g.id,
          lineIndex,
          message: `En «${g.name}» puedes elegir hasta ${g.maxSelections}.`,
        })
        broken = true
      }
    }
    if (broken) continue

    // F2: el precio del extra es POR UNIDAD (como la terminal); cada unidad del platillo lleva todos sus extras.
    const modsPerUnit = picked.reduce((s, m) => s.plus(m.unitPrice.mul(m.quantity)), ZERO)
    const lineTotal = product.price.plus(modsPerUnit).mul(item.quantity)
    lines.push({
      productId: product.id,
      productName: product.name,
      productSku: product.sku,
      categoryName: product.categoryName,
      quantity: item.quantity,
      unitPrice: product.price,
      modifiers: picked,
      note: item.note?.trim().slice(0, NOTE_MAX_LENGTH) || null,
      lineTotal,
      lineIndex,
    })
  }

  const subtotalSinPaquetes = lines.reduce((s, l) => s.plus(l.lineTotal), ZERO)
  const subtotal = packs.reduce((s, p) => s.plus(p.lineTotal), subtotalSinPaquetes)
  const cotizados = lines.length + packs.length
  const minOrderAmount = new Prisma.Decimal(settings.minOrderAmount ?? 0)
  if (!opts.modoCaja && cotizados > 0 && minOrderAmount.gt(0) && subtotal.lt(minOrderAmount)) {
    issues.push({ code: 'BELOW_MINIMUM', message: `El pedido mínimo es de $${minOrderAmount.toFixed(2)}.` })
  }

  return {
    ok: issues.length === 0 && cotizados > 0,
    lines,
    packs,
    subtotal,
    subtotalSinPaquetes,
    total: subtotal,
    minOrderAmount,
    issues,
  }
}

/**
 * hz:a5bfc2b4:D1 · lo que un paquete ya pagó: a cada renglón (por su lugar en el carrito) se le quita el precio base de las unidades
 * cubiertas; los extras se cobran completos. `unitPrice` se queda en el de lista. No toca `issues`: el mínimo se mide con precio de lista.
 */
export function cubrir<Q extends Pick<QuoteResult, 'lines' | 'packs' | 'subtotal' | 'total'>>(q: Q, porRenglon: Map<number, number>): Q {
  let yaPagado = ZERO
  const lines = q.lines.map((l, idx) => {
    const conPaquete = Math.min(porRenglon.get(l.lineIndex ?? idx) ?? 0, l.quantity)
    if (conPaquete <= 0) return l
    const base = l.unitPrice.mul(conPaquete)
    yaPagado = yaPagado.plus(base)
    return { ...l, conPaquete, lineTotal: l.lineTotal.minus(base) }
  })
  const { subtotalSinPaquetes } = q as Partial<QuoteResult>
  return {
    ...q,
    lines,
    subtotal: q.subtotal.minus(yaPagado),
    total: q.total.minus(yaPagado),
    ...(subtotalSinPaquetes && { subtotalSinPaquetes: subtotalSinPaquetes.minus(yaPagado) }),
  }
}

/** Lo que ella trae en `items[].conPaquete`, por el lugar de su renglón (sin ceros). */
export const loQueVio = (items: CartItemInput[]): Map<number, number> =>
  new Map(items.flatMap((i, lineIndex): [number, number][] => (i.conPaquete ? [[lineIndex, i.conPaquete]] : [])))

/** De un renglón: lo que paga su paquete y lo que le queda tras TODO el carrito; o, si va `aparte`, cuántas unidades podría pagar. */
export type CreditosDelRenglon = { conPaquete: { unidades: number; quedan: number } } | { podrias: number }

export interface PublicQuote {
  ok: boolean
  lines: Array<{
    productId: string
    name: string
    quantity: number
    unitPrice: number
    modifiers: Array<{ modifierId: string; name: string; quantity: number; price: number }>
    note: string | null
    lineTotal: number
    /** Lugar (desde 0) del renglón en el carrito que se mandó. Opcional. */
    lineIndex?: number
    /** hz:a5bfc2b4:D1, `CreditosDelRenglon`: sólo si la tienda pidió `usarPaquetes` y a la clienta le sirve alguno. */
    conPaquete?: { unidades: number; quedan: number }
    podrias?: number
  }>
  /** Paquete en el folio (hz:433063d4:D18), opcional: sólo si el carrito trae paquetes. Sin la foto. */
  packs?: Array<{
    lineIndex: number
    creditPackId: string
    name: string
    unitPrice: number
    lineTotal: number
    /** Opaco: la tienda lo regresa tal cual al pedir; si ya no es el vigente, 409 `PACK_CHANGED`. */
    packVersion?: string
    packContents?: ReturnType<typeof contenidoDelPaquete> & Pick<PricedPackLine, 'goodFor' | 'productTypes'>
  }>
  subtotal: number
  /** S10: con sesión y beneficios calculados, el total CON beneficios (el que la caja cobraría); si no, el de siempre. */
  total: number
  minOrderAmount: number
  issues: QuoteIssue[]
  // ── S10 (P2-4), opcionales para quien ya lee esta respuesta. Sólo con sesión.
  /** `calculados: false` = con mucha carga no se simularon; la tienda dice que se calculan al pedir. */
  beneficios?: { calculados: boolean }
  /**
   * D8: `lineIndex` sólo en el PREMIO de producto gratis: el índice (desde 0) del renglón del carrito donde cae. Opcional.
   * hz:8095744c:D14: un PREMIO de varias partes manda `renglones` en su lugar: cada renglón que regala y cuánto. Opcional.
   */
  aplicados?: Array<{
    tipo: BeneficioAplicado['tipo']
    nombre: string
    monto: number
    lineIndex?: number
    renglones?: Array<{ lineIndex: number; monto: number }>
  }>
  /** D8: `premio.lineIndex` (opcional) = el renglón donde caería si lo usa («Va en tu Latte»). */
  oferta?: OfertaDeBeneficios
  /** Lo que la clienta eligió y ya no está disponible (premio canjeado, puntos de más, cupón agotado). */
  descartados?: BeneficioElegido[]
}

const n = (d: Prisma.Decimal): number => Number(d.toFixed(2))

export function toPublicQuote(q: QuoteResult | QuoteConBeneficios): PublicQuote {
  const b = q as QuoteConBeneficios
  // S11 (Codex r8): un desglose que la cadena SABE recortado (más de `MAX_APLICADOS` filas) nunca sale como completo, venga de donde
  // venga: la cotización entera degrada como en S10 (o todo o nada), sin desglose ni oferta y con el total de lista. Quien necesita el
  // total estricto para autorizar lo manda aparte (`totalEstricto` del borrador de tarjeta).
  if (b.aplicadosCompletos === false) return { beneficios: { calculados: false }, ...toPublicQuoteBase(q, q.total) }
  return {
    ...(b.beneficios ? { beneficios: b.beneficios } : {}),
    ...(b.aplicados
      ? {
          aplicados: b.aplicados.map(a => ({
            tipo: a.tipo,
            // El ticket dice «Premio: …» (hz:a029cb6b:D28); la tienda ya agrega «(tu premio)» y lo diría dos veces.
            nombre: a.tipo === 'PREMIO' ? a.nombre.replace(/^Premio: /, '') : a.nombre,
            monto: n(a.monto),
            ...(a.lineIndex !== undefined ? { lineIndex: a.lineIndex } : {}),
            ...(a.renglones ? { renglones: a.renglones.map(r => ({ lineIndex: r.lineIndex, monto: n(r.monto) })) } : {}),
          })),
        }
      : {}),
    ...(b.oferta ? { oferta: b.oferta } : {}),
    ...(b.descartados ? { descartados: b.descartados } : {}),
    ...toPublicQuoteBase(q, b.totalConBeneficios ?? q.total),
  }
}

function toPublicQuoteBase(q: QuoteConBeneficios, total: Prisma.Decimal): PublicQuote {
  return {
    ok: q.ok,
    lines: q.lines.map(l => ({
      productId: l.productId,
      name: l.productName,
      quantity: l.quantity,
      unitPrice: n(l.unitPrice),
      modifiers: l.modifiers.map(m => ({ modifierId: m.modifierId, name: m.name, quantity: m.quantity, price: n(m.unitPrice) })),
      note: l.note,
      lineTotal: n(l.lineTotal),
      ...(l.lineIndex !== undefined ? { lineIndex: l.lineIndex, ...q.creditos?.get(l.lineIndex) } : {}),
    })),
    // Un carrito sin paquetes contesta igual que antes (sin el campo).
    ...(q.packs?.length
      ? {
          packs: q.packs.map(p => ({
            lineIndex: p.lineIndex,
            creditPackId: p.creditPackId,
            name: p.name,
            unitPrice: n(p.unitPrice),
            lineTotal: n(p.lineTotal),
            packVersion: versionDelPaquete(p.snapshot),
            packContents: {
              ...contenidoDelPaquete(p.snapshot),
              ...(p.goodFor && { goodFor: p.goodFor }),
              ...(p.productTypes && { productTypes: p.productTypes }),
            },
          })),
        }
      : {}),
    subtotal: n(q.subtotal),
    total: n(total),
    minOrderAmount: n(q.minOrderAmount),
    issues: q.issues,
  }
}
