/**
 * 🔴 DINERO (hz:3d4be3d8:D3): el descuento de UN producto ya vive en su renglón y su fila sólo lo duplica. No depende del resto de la cuenta,
 * así que al separarla, dividirla por puesto, juntarla o deshacer no se parte ni se recalcula: viaja entero con su producto.
 */
import type { OrderDiscount, Prisma } from '@prisma/client'
import { aCentavos, comoJson, leerReparto, type RepartoDescuento } from '@/services/shared/repartoDescuento'
import { TOPE_DE_FILAS_AL_SEPARAR } from './separacionCuadra'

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

type DelCatalogo = { discountId: string | null; name: string; type: string; reparto: unknown }
const deQueDescuento = (f: DelCatalogo) => f.discountId ?? leerReparto(f.reparto)?.descuentoId
/** Aunque el dueño ya lo haya borrado. Una fila de antes de guardar su id sólo deja nombre y tipo; el % no: pudo cambiarlo entre las dos. */
function sonDelMismoDescuento(a: DelCatalogo, b: DelCatalogo): boolean {
  const [deA, deB] = [deQueDescuento(a), deQueDescuento(b)]
  return deA && deB ? deA === deB : a.name === b.name && a.type === b.type
}

/**
 * hz:2eb4740a:D14 · «Quitar» a mano el que la caja puso solo: su producto recuerda cuál fue, para que ése no regrese al decidir otra vez (cambia
 * el cliente de la mesa). Va antes de borrar la fila.
 */
export async function recordarQueSeQuitoEnTx(
  tx: Prisma.TransactionClient,
  fila: Fila & DelCatalogo & { isAutomatic: boolean },
): Promise<void> {
  const renglon = fila.isAutomatic ? renglonDelEspejo(fila) : null
  const descuento = deQueDescuento(fila)
  if (!renglon || !descuento) return
  await tx.orderItem.updateMany({
    where: { id: renglon, NOT: { automaticosQuitados: { has: descuento } } },
    data: { automaticosQuitados: { push: descuento } },
  })
}

/** El reparto de un descuento con esos productos fuera, porque ya traen ese MISMO descuento. `null` = no cambia. */
export function sinLosYaRebajados(fila: DelCatalogo, espejos: Array<Fila & DelCatalogo>): RepartoDescuento | null {
  const reparto = leerReparto(fila.reparto)
  const yaRebajados = espejos.filter(f => sonDelMismoDescuento(f, fila)).map(f => renglonDelEspejo(f)!)
  if (!reparto?.ambito || reparto.espejo || yaRebajados.length === 0) return null
  return { ...reparto, ambitoPorRenglon: { ...reparto.ambitoPorRenglon, ...Object.fromEntries(yaRebajados.map(id => [id, false])) } }
}

/**
 * Un producto que llega ya rebajado por un descuento, en una ronda o al juntar, conserva el que vio el cliente: queda fuera de ese MISMO
 * descuento puesto a mano en la cuenta (el % de una categoría, que se recalcula con lo que llega). Si no, se rebajaría dos veces.
 */
export async function noRebajarDosVecesEnTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  queLlegan: Array<Fila & DelCatalogo>,
): Promise<void> {
  if (queLlegan.length === 0) return
  const deLaCuenta = await tx.orderDiscount.findMany({
    where: { orderId, reparto: { path: ['espejo'], equals: false } },
    select: { id: true, discountId: true, name: true, type: true, reparto: true },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  for (const fila of deLaCuenta) {
    const reparto = sinLosYaRebajados(fila, queLlegan)
    if (reparto) await tx.orderDiscount.update({ where: { id: fila.id }, data: { reparto: comoJson(reparto) } })
  }
}

/**
 * ¿Todo lo que rebaja la cuenta es de un producto? Con filas, el total tiene que anotar justo lo que suman: el recálculo es esa suma y
 * cualquier diferencia cambiaría lo que se debe. Sin filas no se mira, como siempre.
 */
export const sinDescuentosDeCuenta = (cuenta: { discountAmount: Prisma.Decimal; orderDiscounts: Fila[] }): boolean =>
  cuenta.orderDiscounts.length === 0 ||
  (cuenta.orderDiscounts.every(f => renglonDelEspejo(f) !== null) &&
    aCentavos(cuenta.discountAmount) === cuenta.orderDiscounts.reduce((s, f) => s + aCentavos(f.amount), 0))
