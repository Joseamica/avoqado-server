/**
 * 🔴 DINERO (hz:3d4be3d8:D3): el descuento de UN producto ya vive en su renglón y su fila sólo lo duplica. No depende del resto de la cuenta,
 * así que al separarla, dividirla por puesto, juntarla o deshacer no se parte ni se recalcula: viaja entero con su producto.
 */
import type { OrderDiscount, Prisma } from '@prisma/client'
import { aCentavos, leerReparto } from '@/services/shared/repartoDescuento'

/** Lo que hay que leer de la fila para saberlo. */
export const COLUMNAS_DEL_ESPEJO = {
  reparto: true,
  amount: true,
  aplicacionId: true,
  isComp: true,
  type: true,
  loyaltyTransactionId: true,
} as const satisfies Prisma.OrderDiscountSelect
type Fila = Pick<OrderDiscount, keyof typeof COLUMNAS_DEL_ESPEJO>

/**
 * El único renglón al que apunta una fila que duplica su descuento, con ese mismo importe: el que la caja puso sola, el de un producto elegido a
 * mano o el ajuste de precio de un solo producto. `null` = sigue la regla de siempre: cortesías, canjes, vales V7, partes de una cuenta ya
 * separada, y todo lo que toca a varios renglones o a la cuenta.
 */
export function renglonDelEspejo(fila: Fila): string | null {
  if (fila.isComp || fila.type === 'COMP' || fila.loyaltyTransactionId != null || fila.aplicacionId != null) return null
  const reparto = leerReparto(fila.reparto)
  if (!reparto?.espejo || reparto.regalo || reparto.deValeV7) return null
  const [suyo, ...otros] = Object.entries(reparto.renglones)
  return suyo && otros.length === 0 && suyo[1] === aCentavos(fila.amount) ? suyo[0] : null
}

/** Esas filas, las mismas (con su `id`, su hora y su uso ya contado), pasan de una cuenta a la otra. */
export async function mudarDeCuentaEnTx(tx: Prisma.TransactionClient, filas: Array<{ id: string }>, de: string, a: string): Promise<void> {
  if (filas.length === 0) return
  await tx.orderDiscount.updateMany({ where: { id: { in: filas.map(f => f.id) }, orderId: de }, data: { orderId: a } })
}

/**
 * ¿Todo lo que rebaja la cuenta es de un producto? Con filas, el total tiene que anotar justo lo que suman: el recálculo es esa suma y
 * cualquier diferencia cambiaría lo que se debe. Sin filas no se mira, como siempre.
 */
export const sinDescuentosDeCuenta = (cuenta: { discountAmount: Prisma.Decimal; orderDiscounts: Fila[] }): boolean =>
  cuenta.orderDiscounts.length === 0 ||
  (cuenta.orderDiscounts.every(f => renglonDelEspejo(f) !== null) &&
    aCentavos(cuenta.discountAmount) === cuenta.orderDiscounts.reduce((s, f) => s + aCentavos(f.amount), 0))
