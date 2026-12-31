/**
 * Codex R3 (P2): UNA sola proyección monetaria para la comisión y el neto de un Payment, compartida por el costo síncrono
 * (`createTransactionCost`), el diferido (`settleDeferredTransactionCost`) y la liquidación (`calculateNetSettlementAmount`).
 * Parte de los valores tal como quedan PERSISTIDOS en `TransactionCost` (escala 4: `venueChargeAmount` numeric(10,4),
 * `venueFixedFee` numeric(8,4)), redondea la comisión a la escala de `Payment.feeAmount` (2) y deriva el neto del importe
 * menos ESA comisión, de modo que comisión + neto = importe siempre — en los tres escritores.
 * Con $1.11 al 2.25 %: 0.024975 → 0.0250 → comisión 0.03 → neto 1.08 (y no 1.085 → 1.09, que sumaba $1.12).
 */
import { Prisma } from '@prisma/client'

export function proyectarComisionYNeto(amount: unknown, venueChargeAmount: unknown, venueFixedFee: unknown): { fee: number; net: number } {
  const charge = new Prisma.Decimal(String(venueChargeAmount ?? 0)).toDecimalPlaces(4)
  const fixed = new Prisma.Decimal(String(venueFixedFee ?? 0)).toDecimalPlaces(4)
  const fee = charge.plus(fixed).toDecimalPlaces(2)
  const net = new Prisma.Decimal(String(amount ?? 0)).toDecimalPlaces(2).minus(fee)
  return { fee: fee.toNumber(), net: net.toNumber() }
}

/**
 * ¿Lo devuelto es TODO lo cobrado (base + propina)? Sólo entonces se devuelve la cuota fija, también si se devolvió en partes
 * (`devolucionesQueCompletan`). Se compara en centavos: en flotante 56.90 + 5.69 no da 62.59 y una devolución total se tomaba por parcial
 * (hz:1764cda1:D1).
 */
export const esDevolucionTotal = (devuelto: number, cobrado: number): boolean =>
  Math.round(Math.abs(devuelto) * 100) === Math.round(Math.abs(cobrado) * 100)

/** `TransactionCost.profitMargin` es numeric(5,4): un margen de −15 no cabe y se perdía el costo ENTERO por un dato informativo. */
export const acotarMargen = (margen: number): number => Math.max(-9.9999, Math.min(9.9999, margen))
