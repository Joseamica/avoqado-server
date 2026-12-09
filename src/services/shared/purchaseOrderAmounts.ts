import { Decimal } from '@prisma/client/runtime/library'

/**
 * Los totales de una orden de compra, calculados en UN SOLO lugar.
 *
 * Existía por triplicado —al crear, al editar y al cambiar impuestos— y los tres
 * divergieron: el de editar se saltaba la comisión, así que editar los renglones de
 * una orden con comisión le borraba ese dinero del total sin avisar. Una fórmula de
 * dinero repetida en tres sitios acaba discrepando siempre; la pregunta es cuándo.
 *
 * Todo en PESOS, 1:1, con Decimal. Nunca float.
 */
export function calcularTotalesDeOrden(
  subtotal: Decimal,
  taxRate: Decimal | number,
  commissionRate: Decimal | number | null | undefined,
): { subtotal: Decimal; taxAmount: Decimal; commission: Decimal; totalAmount: Decimal } {
  // 🔴 Cada parte al centavo y el total es su SUMA, como el CFDI (Total = SubTotal + impuestos, todos a 2 decimales): lo que se ve
  // en la orden suma lo que se cobra. Antes el total salía del subtotal sin redondear ($10.013 al 16 % = $11.62) y la orden
  // mostraba $10.01 + $1.60 (D51, Codex r3).
  const base = new Decimal(subtotal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
  const taxAmount = importeDeTasa(base, taxRate)
  const commission = importeDeTasa(base, commissionRate)
  return { subtotal: base, taxAmount, commission, totalAmount: base.add(taxAmount).add(commission) }
}

/** Lo que da una tasa (como la guarda su columna) sobre un subtotal ya al centavo, al centavo. */
export function importeDeTasa(base: Decimal, tasa: Decimal | number | string | null | undefined): Decimal {
  return base.mul(tasaComoSeGuarda(tasa)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
}

/**
 * Σ de los importes de los renglones (cada uno ya al centavo), con cada factor como lo guarda su columna (cantidad a 3
 * decimales, precio a 8). Crear y editar la usan igual: con la cantidad tal como llegó (0.9996 kg), crear calculaba un subtotal
 * que la orden guardada ya no daba (guarda 1.000) (D51, Codex r1 #1). Sumar lo exacto y redondear al final daba $2.01 con dos
 * renglones que la orden mostraba de $1.01 (D51 r4 #4).
 */
export function subtotalDeRenglones(
  items: Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string }>,
): Decimal {
  return items.reduce((sum, item) => sum.add(importeDelRenglon(item)), new Decimal(0))
}

/**
 * Precio × cantidad de UN renglón, con cada factor como lo guarda su columna, AL CENTAVO (como el importe de un concepto del
 * CFDI). El importe del renglón y el subtotal salen de aquí: con la cantidad tal como llegó (1.00049 kg × $500) el renglón decía
 * $500.25 y el subtotal $500.00 (D51, Codex r2 #2); y el subtotal es la suma de lo que se ve en cada renglón (D51 r4 #4).
 */
// Quantity and price can have 12 + 14 significant digits before rounding to cents.
const LineDecimal = Decimal.clone({ precision: 26 })

export function importeDelRenglon(item: { unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string }): Decimal {
  return new LineDecimal(item.unitPrice)
    .toDecimalPlaces(8, Decimal.ROUND_HALF_UP)
    .mul(new LineDecimal(item.quantityOrdered).toDecimalPlaces(3, Decimal.ROUND_HALF_UP))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
}

/**
 * Una tasa a los 4 decimales de su columna (`Decimal(5,4)`). Se calcula con la tasa que se GUARDA: con 0.160049 por API el total
 * salía con la tasa larga y la orden mostraba 16 % con un total que el 16 % no daba (D51, Codex r2 #4).
 */
export function tasaComoSeGuarda(tasa: Decimal | number | string | null | undefined): Decimal {
  return new Decimal(tasa ?? 0).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

// NUMERIC(12,2) for lines, subtotal and total; NUMERIC(10,2) for fees.
const PURCHASE_ORDER_AMOUNT_LIMITS = {
  'importe del renglón': 10_000_000_000,
  subtotal: 10_000_000_000,
  impuesto: 100_000_000,
  comisión: 100_000_000,
  total: 10_000_000_000,
}

export function purchaseOrderAmountOverflow(field: keyof typeof PURCHASE_ORDER_AMOUNT_LIMITS, amount: Decimal): string | undefined {
  if (amount.abs().lt(PURCHASE_ORDER_AMOUNT_LIMITS[field]) || !amount.isFinite()) return
  const article = field === 'comisión' ? 'La' : 'El'
  return `${article} ${field} supera el máximo permitido para una orden de compra.`
}

export function purchaseOrderHeaderOverflow({ subtotal, taxAmount, commission, totalAmount }: ReturnType<typeof calcularTotalesDeOrden>) {
  return (
    purchaseOrderAmountOverflow('subtotal', subtotal) ??
    purchaseOrderAmountOverflow('impuesto', taxAmount) ??
    purchaseOrderAmountOverflow('comisión', commission) ??
    purchaseOrderAmountOverflow('total', totalAmount)
  )
}
