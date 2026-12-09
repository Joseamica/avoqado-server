/**
 * Los bordes de «lotes con importe» (hz:77bc0e80:D41, F1, T10): con el interruptor prendido, una cantidad de más de 3 decimales se
 * rechaza en vez de redondearse en silencio. La existencia se guarda con 3 decimales (`Decimal(12,3)`): 1.0004 kg entraba como
 * 1.000 kg, y el importe del lote (prendido, en centavos) se calcularía con una cantidad que no entró.
 *
 * Apagado no rechaza nada: es lo de hoy (I8). Quien llama ya leyó el interruptor UNA vez para su operación y lo pasa aquí; esta
 * función nunca lo lee. Se decide con `Decimal`, no con una tolerancia de flotante: el texto «1.0000» trae 0 decimales y pasa.
 */
import { Decimal } from '@prisma/client/runtime/library'
import AppError from '../../errors/AppError'

/** El mismo texto que ya usa `supplierInvoiceInventory` («excede la precisión del inventario»), con la cantidad que llegó. */
export function textoDePrecision(cantidad: Decimal.Value, nombre?: string): string {
  const de = nombre ? ` de "${nombre}"` : ''
  return `La cantidad${de} (${new Decimal(cantidad).toFixed()}) excede la precisión del inventario: lleva a lo más 3 decimales.`
}

/** Prendido y con más de 3 decimales: 400 antes de escribir nada. Apagado, nada. */
export function rechazarSiExcedeLaPrecision(prendido: boolean, cantidad: Decimal.Value, nombre?: string): void {
  if (prendido && new Decimal(cantidad).decimalPlaces() > 3) throw new AppError(textoDePrecision(cantidad, nombre), 400)
}

/**
 * El tope de un importe que nace a centavos (spec §8, R12): `RawMaterialMovement.costImpact` es `Decimal(10,4)` y llega hasta
 * 999,999.9999, pero a centavos 999,999.995 ya es 1,000,000.00. Prendido el tope es éste; apagado, el de hoy (1,000,000).
 */
export const TOPE_DEL_IMPORTE_A_CENTAVOS = new Decimal('999999.995')
