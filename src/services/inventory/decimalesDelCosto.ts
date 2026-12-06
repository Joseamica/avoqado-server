/**
 * Decimales del costo POR UNIDAD de un insumo (hz:ca369b5a:D1): `RawMaterial.costPerUnit`/`avgCostPerUnit`, `StockBatch.costPerUnit`,
 * `InterVenueTransferAllocation.costPerUnit`, `PurchaseOrderItem.unitPrice` y `SupplierPricing.pricePerUnit` son `Decimal(14,8)`. Con 4, un insumo en miligramos a
 * $40 el kilo ($0.00004/mg) se guardaba en $0.0000 y el promedio en gramos baratos se deformaba hasta 0.5 %.
 * Quien redondea un costo por unidad antes de guardarlo o compararlo usa ESTE número, no un 4 ni un 8 sueltos. Los totales en
 * pesos (`costImpact`, el costo de una receta) siguen en 4.
 */
export const DECIMALES_DEL_COSTO_POR_UNIDAD = 8

/** El mayor costo por unidad que cabe en esas columnas, `Decimal(14,8)` (el tope de los totales en pesos, `Decimal(10,4)`, es otro). */
export const COSTO_POR_UNIDAD_MAXIMO = '999999.99999999'
