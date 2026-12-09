import { Decimal } from '@prisma/client/runtime/library'
import type { IvaTratamiento } from '@/services/fiscal/ivaTratamiento'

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

// ---------------------------------------------------------------------------------------------------------------------
// D8 · IVA de compra por renglón (hz:b269897f:D8, spec §5.1 y §5.2). Todo lo de arriba (D51) queda igual.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Los tres tratamientos de compras los fija la base con el CHECK `PurchaseOrderItem_ivaCompra_ofrecido` / `RawMaterial_ivaCompra_ofrecido`:
 * compras no crece sola si ventas algún día ofrece IVA_8. Con el `Extract`, un renombre en el enum rompe la compilación.
 */
export type IvaCompra = Extract<IvaTratamiento, 'IVA_16' | 'IVA_0' | 'EXENTO'>
export const IVAS_DE_COMPRA: readonly IvaCompra[] = ['IVA_16', 'IVA_0', 'EXENTO']

export const esIvaCompra = (valor: unknown): valor is IvaCompra => (IVAS_DE_COMPRA as readonly unknown[]).includes(valor)

/** IVA_16 → 0.16; IVA_0 y EXENTO → 0 (mismo importe: sólo cambia lo que dice el documento). */
export function tasaDeCompra(iva: IvaCompra): Decimal {
  if (iva === 'IVA_16') return new Decimal('0.16')
  if (iva === 'IVA_0' || iva === 'EXENTO') return new Decimal(0)
  throw new Error(`Tratamiento de IVA de compra desconocido: ${String(iva)}`)
}

export type FilaPorTasa = { tasa: Decimal; base: Decimal; importe: Decimal }

/**
 * La cuenta de una orden por renglón. IVA = Σ por tasa DISTINTA de round2(Σ importes de esa tasa × tasa): con una sola tasa
 * da lo mismo que D51 (`calcularTotalesDeOrden`) y con varias no pierde ni inventa centavos por redondear renglón a renglón.
 * Se agrupa por el VALOR de la tasa y no por el enum: IVA_0 y EXENTO son ambos 0 y comparten fila y redondeo.
 * `taxRate` es la que se guarda en la cabecera para los lectores viejos: la tasa común si hay una; si no, la efectiva
 * (con subtotal 0, la mayor presente).
 */
export function calcularTotalesPorRenglon(
  items: Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string; ivaCompra: IvaCompra }>,
  commissionRate: Decimal | number | null | undefined,
): {
  subtotal: Decimal
  taxAmount: Decimal
  commission: Decimal
  totalAmount: Decimal
  taxRate: Decimal
  porTasa: FilaPorTasa[]
} {
  const bases = new Map<string, { tasa: Decimal; base: Decimal }>()
  for (const item of items) {
    const tasa = tasaDeCompra(item.ivaCompra)
    const clave = tasa.toString()
    const fila = bases.get(clave) ?? { tasa, base: new Decimal(0) }
    fila.base = fila.base.add(importeDelRenglon(item))
    bases.set(clave, fila)
  }
  const porTasa = [...bases.values()]
    .sort((a, b) => b.tasa.comparedTo(a.tasa))
    .map(({ tasa, base }) => ({ tasa, base, importe: importeDeTasa(base, tasa) }))

  const subtotal = porTasa.reduce((suma, fila) => suma.add(fila.base), new Decimal(0))
  const taxAmount = porTasa.reduce((suma, fila) => suma.add(fila.importe), new Decimal(0))
  const commission = importeDeTasa(subtotal, commissionRate)

  let taxRate: Decimal
  if (porTasa.length === 0) taxRate = new Decimal(0)
  else if (porTasa.length === 1 || subtotal.isZero())
    taxRate = porTasa[0].tasa // la mayor: van de mayor a menor
  else taxRate = tasaComoSeGuarda(taxAmount.div(subtotal))

  return { subtotal, taxAmount, commission, totalAmount: subtotal.add(taxAmount).add(commission), taxRate, porTasa }
}

/** Lo que se lee de la base de una orden (Decimal, número o texto, como llegue). */
export type OrdenParaLeer = {
  taxAmount: Decimal | number | string
  taxRate: Decimal | number | string
  commissionRate?: Decimal | number | string | null
  items: Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string; ivaCompra: string | null }>
}

/**
 * Spec §5.1 «Al leer»: la orden está POR RENGLÓN sólo si (a) todos sus renglones traen un `ivaCompra` de compras, (b) la cuenta
 * por tasa da exactamente el `taxAmount` guardado y (c) su `taxRate` es exactamente la derivada (a 4 decimales). Si no, se lee
 * en cabecera con lo guardado: (b) y (c) delatan una vuelta atrás a D51 que cambió la cabecera sin limpiar los renglones.
 * Un solo juez para todos los lectores.
 */
export function ordenPorRenglon(order: OrdenParaLeer): boolean {
  if (order.items.length === 0) return false
  const items: Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string; ivaCompra: IvaCompra }> = []
  for (const item of order.items) {
    if (!esIvaCompra(item.ivaCompra)) return false
    items.push({ unitPrice: item.unitPrice, quantityOrdered: item.quantityOrdered, ivaCompra: item.ivaCompra })
  }
  const calculada = calcularTotalesPorRenglon(items, order.commissionRate == null ? 0 : new Decimal(order.commissionRate))
  return new Decimal(order.taxAmount).equals(calculada.taxAmount) && tasaComoSeGuarda(order.taxRate).equals(calculada.taxRate)
}

/**
 * El desglose por tasa que enseñan el detalle y el PDF: por tasa si la orden va por renglón; si no, UNA fila con lo guardado
 * en la cabecera (su tasa, su subtotal y su impuesto).
 */
export function desgloseDeLaOrden(order: OrdenParaLeer & { subtotal: Decimal | number | string }): FilaPorTasa[] {
  if (ordenPorRenglon(order)) {
    return calcularTotalesPorRenglon(
      order.items as Array<{ unitPrice: Decimal | number | string; quantityOrdered: Decimal | number | string; ivaCompra: IvaCompra }>,
      0,
    ).porTasa
  }
  return [{ tasa: tasaComoSeGuarda(order.taxRate), base: new Decimal(order.subtotal), importe: new Decimal(order.taxAmount) }]
}
