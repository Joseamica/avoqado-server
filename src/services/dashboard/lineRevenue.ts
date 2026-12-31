/**
 * What ONE order line actually earned — the single definition, shared by every
 * item-revenue report.
 *
 *     unitPrice × COALESCE(weightQuantity, quantity) − discountAmount + modifiers
 *
 * The reports used to sum `unitPrice * quantity` and nothing else, which got
 * FIVE things wrong at once. All five are listed below with live counts
 * (measured on av-db-25) so the next reader doesn't have to re-derive them.
 *
 * ── The five classes this formula handles ────────────────────────────────────
 *
 * 1. DISCOUNT on the line (the original bug). A combo writes its giveaway to
 *    `OrderItem.discountAmount` and leaves `Order.discountAmount` at 0, so the
 *    line was billed at LIST price (89 instead of 77.29) and the food-cost
 *    percentage came out flattered.
 *
 * 2. MODIFIERS (683 lines, $33,811). Modifiers are their OWN table
 *    (`OrderItemModifier`, one row per modifier, with `price` and `quantity`);
 *    there is no `modifiersTotal` column on the line. `unitPrice` does NOT
 *    include them, so this revenue was simply missing. Example: a line with
 *    unitPrice 169 + two modifiers worth 280 really earned 449.
 *
 * 3. SOLD BY WEIGHT (16 lines). Weighted lines keep `quantity = 1` and put the
 *    kilos in `weightQuantity`, so `unitPrice × quantity` charged a FULL kilo
 *    for every weighing: 240/kg × 0.435 kg reported 240.00 instead of 104.40.
 *    Across the DB that over-reported 3,840.00 where 1,771.20 was sold (+117%).
 *
 * 4. TAX stacked on top. Some rows carry tax inside the price (Mexican) and
 *    others add it on top (US-style) — `taxAmount` means two different things
 *    in the same column, so `total` cannot be untangled by arithmetic. This
 *    formula never touches tax, so it stays out of that ambiguity entirely.
 *
 * 5. "Cobrar" cortesías (7 lines) whose line stays GROSS because the giveaway
 *    was booked on `Order.discountAmount` instead. See `isItemLevelDiscount`.
 *
 * ── Why NOT `OrderItem.total` ────────────────────────────────────────────────
 * It looks like the obvious answer, and for weighted lines it is the only thing
 * that was ever right. But it is not usable as the general definition:
 *
 *   • It is ambiguous on tax (class 4): 1,374 lines carry tax INCLUDED and
 *     1,155 carry it ON TOP. No arithmetic separates them.
 *   • It is inconsistent on modifiers. On 502 lines `total` EXCLUDES the
 *     modifiers and on 36 it INCLUDES them. Verified where the money actually
 *     went: on 320 orders (of 324) `Order.subtotal` equals the line totals PLUS
 *     the modifiers — the customer WAS charged for them. So `SUM(total)` simply
 *     loses that revenue on the lines where it excludes them.
 *
 * Building revenue up from `unitPrice` instead means modifiers can never be
 * double-counted: the base is derived from `unitPrice`, which never contains
 * them, so adding them is correct on BOTH populations above.
 *
 * Gross vs net stays a product decision (see `salesGiveaways.ts`): this helper
 * does not decide what a report DISPLAYS, only what a line is worth when a
 * report needs one revenue number.
 */

/**
 * A line the delivery provider REMOVED (`removedAt`, spec KDS Uber [N-3]) is kept for audit with its
 * original quantity and price, but it sold nothing: every per-line figure below is 0 for it.
 */
const aliveSql = (alias: string, expr: string): string => `(CASE WHEN ${alias}."removedAt" IS NULL THEN ${expr} ELSE 0 END)`

const rawUnitsSql = (alias: string): string => `COALESCE(${alias}."weightQuantity", ${alias}."quantity")`

/** Units actually sold on a line: kilos when sold by weight, else quantity (0 once removed). */
export const lineUnitsSql = (alias = 'oi'): string => aliveSql(alias, rawUnitsSql(alias))

/**
 * The line WITHOUT its modifiers: price × units sold, net of the line discount.
 * Exists only for `isItemLevelDiscountSql`, which compares against
 * `OrderItem.total` — a column that excludes the modifiers on most rows.
 */
export const lineBaseSql = (alias = 'oi'): string => `(${alias}."unitPrice" * ${rawUnitsSql(alias)} - ${alias}."discountAmount")`

/** How many pieces each stored extra was charged for — see `lineModifiersSql`. `porPieza` = Σ(price × quantity) of the line. */
const piezasDelExtraSql = (alias: string, porPieza: string): string =>
  `(CASE WHEN ${alias}."originSystem" <> 'DELIVERY_PLATFORM' ` +
  `AND ABS((CASE WHEN ${alias}."total" = 0 THEN ${alias}."discountAmount" ELSE ${alias}."total" END) ` +
  `- (${alias}."unitPrice" + ${porPieza}) * ${alias}."quantity") < 0.005 THEN ${alias}."quantity" ELSE 1 END)`

/**
 * Σ of the line's modifiers. They live in their own table, so this is a
 * correlated subquery — there is no column to read.
 *
 * 🔴 TWO conventions live in `OrderItemModifier.price` (hz:e1c9f36f:D2), so the sum is multiplied by `piezasDelExtraSql`:
 *  - PER PIECE (POS, TPV, kiosk, payment links, online/QR ordering, combos): the extra is stored ONCE with the price of ONE
 *    piece. 2 burgers of $50 with $20 cheese = `unitPrice 50 × 2 + 20 × 2` = $140 charged. Measured in production
 *    (17-dic-2026): every real line with 2+ pieces and a paid extra was charged this way (415 POS sales).
 *  - PER LINE: a reservation (`createOrderFromReservation`, the extra already × the places) and a delivery line
 *    (`originSystem = DELIVERY_PLATFORM`, the provider sends the line's extras). Those count ONCE.
 * The line's OWN `total` decides, never its order: every per-piece writer stores `total = (unitPrice + Σ) × quantity`, and a
 * reservation line keeps its per-line `total` (`unitPrice × quantity [+ Σ]`) even after the cashier merges or splits it into an
 * order without a reservation (Codex r1). A line given away in full keeps `total = 0` and moves what it was charged to
 * `discountAmount` (POS courtesy), so there the discount decides (hz:dffff673:D1): counting the extra once left 2 gifted
 * pieces at −$20 of sales. Old demo TPV/QR lines (2025) store `total` without the extras: once, unchanged.
 */
export const lineModifiersSql = (alias = 'oi'): string =>
  `COALESCE((SELECT SUM(m."price" * m."quantity") * ${piezasDelExtraSql(alias, 'SUM(m."price" * m."quantity")')} FROM "OrderItemModifier" m WHERE m."orderItemId" = ${alias}."id"), 0)`

const rawGrossSql = (alias: string): string => `${alias}."unitPrice" * ${rawUnitsSql(alias)} + ${lineModifiersSql(alias)}`

/**
 * LIST value of what the line sold, BEFORE its discount: price × units, plus the
 * modifiers the customer added. This is the "gross sales" figure a report shows
 * next to a separate discounts column, so that `net = gross − discounts` holds
 * exactly. Modifiers belong on BOTH sides or that identity breaks.
 */
export const lineGrossSql = (alias = 'oi'): string => aliveSql(alias, rawGrossSql(alias))

/**
 * SQL expression for what a line earned. Safe inside `SUM(...)` — every term is
 * per-row.
 *
 * @param alias - the `OrderItem` alias in the query (every call site uses `oi`).
 */
export const lineRevenueSql = (alias = 'oi'): string =>
  aliveSql(alias, `${rawGrossSql(alias)} - ${alias}."discountAmount" - ${rawOrderDiscountSql(alias)}`)

/**
 * La parte del renglón en los descuentos de CUENTA (en pesos): Σ `OrderDiscount.reparto.renglones[<id del renglón>]`
 * (centavos) de las filas de su orden que NO son espejo (CUENTA siempre trae espejo:false; las DIRIGIDO con espejo:false —motor, TPV, sellos— nunca escriben `OrderItem.discountAmount`, así que su parte sólo existe aquí). Un espejo (`espejo: true`) duplica un descuento que ya
 * vive en `OrderItem.discountAmount`: restarlo otra vez lo contaría dos veces. Una fila sin reparto (anterior a B2,
 * `reparto` nulo) no aporta nada por renglón, igual que antes. Subconsulta correlacionada: cada término es por fila, así
 * que es seguro dentro de `SUM(...)` y no multiplica renglones.
 */
const rawOrderDiscountSql = (alias: string): string =>
  `COALESCE((SELECT SUM((od."reparto"->'renglones'->>${alias}."id")::numeric) / 100 FROM "OrderDiscount" od
     WHERE od."orderId" = ${alias}."orderId"
       AND COALESCE((od."reparto"->>'espejo')::boolean, false) = false), 0)`

/**
 * What the line earned as CHARGED, even if the delivery provider removed it later. Only for sharing an order's net out by
 * line (`repartirPorCategoria`): while the amount being shared still carries the removed line, its share must stay on its own
 * category instead of landing on its neighbours. Who shares an amount that no longer carries it leaves the line out.
 */
export const lineRevenueAsChargedSql = (alias = 'oi'): string =>
  `(${rawGrossSql(alias)} - ${alias}."discountAmount" - ${rawOrderDiscountSql(alias)})`

/** Descuentos de cuenta repartidos a ESTE renglón, en pesos (0 si el renglón se quitó). Va en la columna `discounts`. */
export const lineOrderDiscountSql = (alias = 'oi'): string => aliveSql(alias, rawOrderDiscountSql(alias))

/**
 * SQL twin of `isItemLevelDiscount`: true when the line total is already net of
 * its own discount, i.e. the giveaway is NOT also sitting on
 * `Order.discountAmount`. Keep the two in step — they answer the same question.
 *
 * A combo piece (`orderPromotionId` set) may carry paid extras in its `total` (`list×q − share + extras`), so it is also
 * net when `total = lineBase + modifiers`. A TPV cortesía on a combo piece (total 108, lineBase 0) stays NOT item-level:
 * its discount is mirrored on the order header and must not be counted twice.
 */
export const isItemLevelDiscountSql = (alias = 'oi'): string =>
  `(${alias}."discountAmount" > 0 AND (ABS(${alias}."total" - ${lineBaseSql(alias)}) < 0.005 OR (${alias}."orderPromotionId" IS NOT NULL AND ABS(${alias}."total" - ${lineBaseSql(alias)} - ${lineModifiersSql(alias)}) < 0.005)))`

interface LineLike {
  id?: string
  quantity: number
  unitPrice: unknown
  discountAmount?: unknown
  orderPromotionId?: string | null
  weightQuantity?: unknown
  modifiers?: Array<{ price: unknown; quantity?: number }> | null
  /** `OrderItem.total` (with `discountAmount` when it is 0) and `originSystem` say how the extras were stored (see `lineModifiersSql`). */
  total?: unknown
  originSystem?: string | null
}

/** Units actually sold: kilos when sold by weight, else quantity. */
export function lineUnits(item: Pick<LineLike, 'quantity' | 'weightQuantity'>): number {
  return item.weightQuantity == null ? (item.quantity ?? 0) : Number(item.weightQuantity)
}

/** The line WITHOUT its modifiers — see `lineBaseSql`. */
export function lineBase(item: LineLike): number {
  return Number(item.unitPrice ?? 0) * lineUnits(item) - Number(item.discountAmount ?? 0)
}

/** Σ of the line's modifiers, times the pieces they were charged for — see `lineModifiersSql`. */
export function lineModifiers(item: Omit<LineLike, 'id'>): number {
  return extrasPorPieza(item) * piezasDelExtra(item)
}

const extrasPorPieza = (item: Pick<LineLike, 'modifiers'>): number =>
  (item.modifiers ?? []).reduce((sum, m) => sum + Number(m.price ?? 0) * (m.quantity ?? 1), 0)

/** Twin of `piezasDelExtraSql`. Needs ALL the line's extras, also the ones deleted from the menu. */
export function piezasDelExtra(item: Omit<LineLike, 'id'>): number {
  if (item.originSystem === 'DELIVERY_PLATFORM') return 1
  const porPiezaDelRenglon = (Number(item.unitPrice ?? 0) + extrasPorPieza(item)) * item.quantity
  const cobrado = Number(item.total ?? 0) || Number(item.discountAmount ?? 0)
  return Math.abs(cobrado - porPiezaDelRenglon) < 0.005 ? item.quantity : 1
}

/** LIST value before the discount, modifiers included — see `lineGrossSql`. */
export function lineGross(item: LineLike): number {
  return Number(item.unitPrice ?? 0) * lineUnits(item) + lineModifiers(item)
}

/**
 * What a line earned, modifiers included.
 *
 * Unlike the SQL twin it does not look at `removedAt`: its only caller is the shift report, and a
 * delivery order (the only kind whose lines get removed) never belongs to a shift.
 *
 * 🔴 The caller MUST have loaded `modifiers` (and `weightQuantity`) in its
 * Prisma select, or the modifier revenue silently disappears again. An absent
 * relation is treated as "no modifiers", which is correct for a line that has
 * none and wrong for a select that forgot to ask.
 */
export function lineRevenue(item: LineLike, orderDiscounts?: Array<{ reparto: unknown }> | null): number {
  return lineGross(item) - Number(item.discountAmount ?? 0) - lineOrderDiscount(item, orderDiscounts)
}

/**
 * Gemelo de `rawOrderDiscountSql`: la parte del renglón (centavos → pesos) en los descuentos de su orden que NO son
 * espejo. 🔴 El llamador debe traer `orderDiscounts: { select: { reparto: true } }` y el `id` del renglón.
 */
export function lineOrderDiscount(item: Pick<LineLike, 'id'>, orderDiscounts?: Array<{ reparto: unknown }> | null): number {
  if (!item.id || !orderDiscounts) return 0
  let centavos = 0
  for (const { reparto } of orderDiscounts) {
    const r = reparto as { espejo?: boolean | null; renglones?: Record<string, unknown> } | null
    if (!r || r.espejo === true) continue
    const parte = r.renglones?.[item.id]
    if (parte != null) centavos += Number(parte)
  }
  return centavos / 100
}

/**
 * A line's discount counts as ITEM-level only when the line total is already net
 * of it. When the line is still gross (`total = unitPrice × units`) the giveaway
 * was booked on `Order.discountAmount` instead — counting it again would double
 * it. Verified on live data: the two sets never overlap.
 *
 * Compares against `lineBase`, NOT `lineRevenue`: `OrderItem.total` excludes the
 * modifiers on most rows, so including them here would misread a perfectly
 * normal discounted line as "already booked at order level".
 *
 * Exception: a combo piece (`orderPromotionId` set) whose `total` also carries paid modifier extras is net when
 * `total = lineBase + modifiers`. A TPV cortesía on a combo piece is mirrored on the header, so it does NOT count.
 */
export function isItemLevelDiscount(item: LineLike & { total: unknown }): boolean {
  const discount = Number(item.discountAmount ?? 0)
  if (discount <= 0) return false
  const diff = Number(item.total ?? 0) - lineBase(item)
  if (Math.abs(diff) < 0.005) return true
  return !!item.orderPromotionId && Math.abs(diff - lineModifiers(item)) < 0.005
}
