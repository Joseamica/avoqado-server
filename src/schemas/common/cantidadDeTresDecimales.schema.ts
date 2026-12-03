import { Decimal } from '@prisma/client/runtime/library'

/**
 * Cantidades que se guardan en una columna `Decimal(12, 3)` (renglón de receta, extra con inventario).
 *
 * Un valor menor a 0.0005 pasa `.positive()` y Postgres lo redondea a 0.000: la receta se vuelve ineditable
 * (Testarudo, 4-sep-2026) y el extra deja de descontar del almacén sin que nadie lo note (hz:7dc9092c:D6). Se rechaza
 * en la frontera con el MISMO redondeo que aplica la base.
 */
export const ESCALA_DE_CANTIDAD = 3

export const seGuardaComoCantidadMayorACero = (value: number) =>
  new Decimal(value).toDecimalPlaces(ESCALA_DE_CANTIDAD, Decimal.ROUND_HALF_UP).gt(0)

export const MENSAJE_CANTIDAD_MINIMA_RECETA =
  'La cantidad se guarda con 3 decimales: usa al menos 0.001 (o cambia la unidad del renglón, por ejemplo de kg a g)'

export const MENSAJE_CANTIDAD_MINIMA_EXTRA =
  'La cantidad se guarda con 3 decimales: usa al menos 0.001 (o cambia la unidad del extra, por ejemplo de kg a g)'
