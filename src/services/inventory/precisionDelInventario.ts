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
import { CANTIDAD_INVALIDA } from '../shared/renglonDeCompra'

/** El mismo texto que ya usa `supplierInvoiceInventory` («excede la precisión del inventario»), con la cantidad que llegó. */
export function textoDePrecision(cantidad: Decimal.Value, nombre?: string): string {
  const de = nombre ? ` de "${nombre}"` : ''
  return `La cantidad${de} (${new Decimal(cantidad).toFixed()}) excede la precisión del inventario: lleva a lo más 3 decimales.`
}

/**
 * La cantidad como Decimal para DECIDIR (nunca para guardar), o null si no es un número finito. Un `number` de JS se lee con sus 15
 * dígitos significativos: el panel calcula `3 - 2.9` y manda 0.10000000000000009, que es 0.1. Es exacto mientras la cantidad quepa
 * en 15 dígitos: toda la columna `Decimal(12,3)` (hasta 999,999,999.999) cabe, con hasta 6 decimales para ver los de más. Un texto o
 * un Decimal se cuentan tal cual: ahí no hay ruido de flotante.
 */
function paraDecidir(cantidad: unknown): Decimal | null {
  if (typeof cantidad === 'number') return Number.isFinite(cantidad) ? new Decimal(cantidad.toPrecision(15)) : null
  if (typeof cantidad !== 'string' && !Decimal.isDecimal(cantidad)) return null
  try {
    const d = new Decimal(cantidad)
    return d.isFinite() ? d : null
  } catch {
    return null
  }
}

/** ¿Se puede leer como cantidad (número finito, texto numérico o Decimal)? Sin depender del interruptor (hz:3c1c30f5:D1). */
export function esCantidad(cantidad: unknown): boolean {
  return paraDecidir(cantidad) !== null
}

/**
 * Prendido: lo que no es un número finito, 400 «debe ser un número» (un DecimalError salía 500); más de 3 decimales, 400 antes de
 * escribir nada. Apagado, nada: lo de hoy.
 */
export function rechazarSiExcedeLaPrecision(prendido: boolean, cantidad: unknown, nombre?: string): void {
  if (!prendido) return
  const d = paraDecidir(cantidad)
  if (!d) throw new AppError(CANTIDAD_INVALIDA, 400)
  if (d.decimalPlaces() > 3) throw new AppError(textoDePrecision(d, nombre), 400)
}

/**
 * Prendido, después de `rechazarSiExcedeLaPrecision`: la cantidad con que se CALCULA y se GUARDA, a 3 decimales (Codex r1 #5). El panel
 * manda `1 - 0.9` = 0.09999999999999998, que pasa como 0.100 y entra como 0.100, pero a $500.05 valía $50.00 en vez de $50.01.
 * Apagado, la misma cantidad: lo de hoy.
 */
export function cantidadDelInventario(prendido: boolean, cantidad: number): number {
  return prendido ? new Decimal(cantidad).toDecimalPlaces(3).toNumber() : cantidad
}

/**
 * El tope de un importe que nace a centavos (spec §8, R12): `RawMaterialMovement.costImpact` es `Decimal(10,4)` y llega hasta
 * 999,999.9999, pero a centavos 999,999.995 ya es 1,000,000.00. Prendido el tope es éste; apagado, el de hoy (1,000,000).
 */
export const TOPE_DEL_IMPORTE_A_CENTAVOS = new Decimal('999999.995')
