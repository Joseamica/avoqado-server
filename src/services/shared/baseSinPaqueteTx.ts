/**
 * hz:433063d4:D18, «sólo en cuentas con renglón de paquete»: la base de los beneficios de toda la cuenta (cupón, premio en %, canje de
 * puntos) leída de UNA cuenta, con la transacción (y el candado) de quien llama. La regla es la de `baseSinPaquete.ts`; aquí sólo se lee.
 * Sin renglón de paquete no se lee nada más que esa pregunta y cada escritor sigue con su base de siempre.
 */
import type { Prisma } from '@prisma/client'
import { aCentavos, leerReparto, renglonParaLaBase, type FilaParaReparto, type RenglonParaReparto } from './repartoDescuento'
import { baseSinPaqueteCents } from './baseSinPaquete'
import { filasDeLaOrden, renglonesParaReparto } from './repartoDescuentoTx'

/**
 * La pregunta «¿cuántos renglones de paquete trae la cuenta?» dentro de la lectura de la cuenta que el escritor ya hace
 * (`_count: CON_PAQUETE`): un `_count` filtrado viaja como subconsulta de esa MISMA consulta, por el índice de `orderId`. Nunca con
 * `items: {…}`: aquí no hay `relationJoins`, así que incluir la relación cuesta otra consulta en cada venta, con la cuenta bloqueada.
 * Con un renglón, quien llama sigue con `baseSinPaqueteDeLaCuentaEnTx`.
 */
export const CON_PAQUETE = {
  select: { items: { where: { creditPackId: { not: null } } } },
} as const satisfies Prisma.OrderCountOutputTypeDefaultArgs

/**
 * Lo que no es paquete, en centavos, de una cuenta ya leída: `baseSinPaqueteCents` con sus renglones y sus filas que no son espejo.
 * `montos`: los importes re-derivados de un recálculo en memoria (`importesDeLasFilas`), que mandan sobre el guardado. Puro.
 */
export function baseSinPaqueteDeLaCuenta(
  renglones: RenglonParaReparto[],
  filas: FilaParaReparto[],
  montos?: ReadonlyMap<string, number>,
): number {
  const sinRepartir = filas.reduce((s, f) => (leerReparto(f.reparto)?.espejo ? s : s + aCentavos(montos?.get(f.id) ?? f.amount)), 0)
  return baseSinPaqueteCents(renglones.map(renglonParaLaBase), sinRepartir)
}

/**
 * Lo que no es paquete, en centavos: `baseSinPaqueteCents` con los renglones del reparto y las filas ya aplicadas que no son espejo.
 * `null` = la cuenta no trae paquete (quien llama usa su base de siempre).
 */
export async function baseSinPaqueteDeLaCuentaEnTx(tx: Prisma.TransactionClient, orderId: string): Promise<number | null> {
  const conPaquete = await tx.orderItem.findFirst({ where: { orderId, creditPackId: { not: null } }, select: { creditPackId: true } })
  if (!conPaquete?.creditPackId) return null
  return baseSinPaqueteDeLaCuenta(await renglonesParaReparto(tx, orderId), await filasDeLaOrden(tx, orderId))
}

/** Lo que queda por descontar, en pesos: el de hoy y, con paquete en la cuenta (`sinPaqueteCents` no nulo), a lo más lo que no es paquete. */
export const libreSinPaquete = (hoyPesos: number, sinPaqueteCents: number | null): number =>
  sinPaqueteCents === null ? hoyPesos : Math.min(hoyPesos, sinPaqueteCents / 100)

/**
 * `baseSinPaqueteDeLaCuentaEnTx` para quien ya leyó la cuenta con `_count: CON_PAQUETE`: sin paquete, ninguna consulta. Sólo un 0 leído dice
 * «sin paquete»; si el conteo falta, se pregunta.
 */
export const baseSinPaqueteDeLaCuentaLeidaEnTx = async (
  tx: Prisma.TransactionClient,
  order: { id: string; _count: { items: number } },
): Promise<number | null> => (order._count?.items === 0 ? null : baseSinPaqueteDeLaCuentaEnTx(tx, order.id))

/**
 * Lo que los puntos pueden descontar de una cuenta, en pesos: subtotal − descuentos, NUNCA `order.total` (trae cargos por servicio y el
 * IVA que va aparte). Con paquete en el folio, a lo más lo que no es paquete. La leen el canje, lo que la caja ofrece y la tienda, con la
 * cuenta leída con `_count: CON_PAQUETE`.
 */
export async function baseDelCanjeDePuntos(
  db: Prisma.TransactionClient,
  order: {
    id: string
    subtotal: Prisma.Decimal | number
    discountAmount: Prisma.Decimal | number | null
    _count: { items: number }
  },
): Promise<number> {
  const hoy = Math.max(0, Number(order.subtotal) - Number(order.discountAmount || 0))
  const sinPaquete = await baseSinPaqueteDeLaCuentaLeidaEnTx(db, order)
  return sinPaquete === null ? hoy : Math.min(hoy, sinPaquete / 100)
}
