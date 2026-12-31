import type { Prisma } from '@prisma/client'
import { diferenciaEnCentavos } from './orderBalance'

const COBRO_COMPLETADO = { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] } satisfies Prisma.PaymentWhereInput

/**
 * ¿Lo devuelto cubre toda la mercancía de la venta? En centavos exactos (hz:f90179f7:D1).
 *
 * Una venta se da por pagada con un centavo de menos, así que su devolución completa también suma un centavo de menos. Ese centavo
 * sólo se perdona si de verdad faltó al COBRAR: si se cobró entera, devolver un centavo de menos es una devolución parcial.
 *
 * Devolver un abono de una cuenta que todavía debía vuelve a deber ese dinero (`Payment.reopenedAmount`): ni ese abono pagó la venta
 * ni su devolución la deshizo, así que se resta de los dos lados.
 *
 * Si se cobró de más (una venta cobrada dos veces), lo primero que regresa es ese dinero: el cliente se llevó la mercancía, y la venta
 * queda deshecha hasta que se devuelve todo lo cobrado (hz:15ec4b14:D9). Un centavo de más es redondeo y no cuenta.
 */
export async function devolucionCubreLaVenta(
  db: Pick<Prisma.TransactionClient, 'payment'>,
  venta: { venueId: string; orderId: string; mercancia: number; devuelto: number; reabierto: number },
): Promise<boolean> {
  const { venueId, orderId, mercancia, devuelto, reabierto } = venta
  if (diferenciaEnCentavos(devuelto, 0) <= 0) return false
  const falta = diferenciaEnCentavos(mercancia, devuelto)
  if (falta > 1) return false
  const { _sum } = await db.payment.aggregate({ where: { venueId, orderId, ...COBRO_COMPLETADO }, _sum: { amount: true } })
  const deMas = diferenciaEnCentavos(Number(_sum.amount ?? 0) - reabierto, mercancia)
  if (falta === 1) return deMas === -1
  return deMas <= 1 || falta + deMas <= 0
}

/**
 * Cuánto dinero sobró en una venta que se cobró dos veces, en centavos (hz:89d0c1e8:D1). Es lo primero que regresa: devolverlo no le quita a
 * la clienta los puntos ni el sello de lo que se llevó.
 *
 * Sólo con dos cobros o más. Con uno solo, un total menor que lo cobrado no es dinero que sobró: Uber quitó un producto y bajó la venta, o el
 * pedido de la app guarda su total sin la propina.
 */
export async function cobradoDeMasEnCentavos(
  db: Pick<Prisma.TransactionClient, 'order' | 'payment'>,
  venta: { venueId: string; orderId: string },
): Promise<number> {
  const { venueId, orderId } = venta
  const cobros = await db.payment.aggregate({
    where: { venueId, orderId, amount: { gt: 0 }, ...COBRO_COMPLETADO },
    _sum: { amount: true },
    _count: true,
  })
  if (cobros._count < 2) return 0
  // Lo que una devolución ya le restó a la cuenta no sobró (la regla del vigilante, `restaDeUnaDevolucionSql`): un abono que se volvió a
  // deber, o lo que quitó la app de reparto, que además bajó el total.
  const devolucion = { venueId, orderId, type: 'REFUND', status: 'COMPLETED' } satisfies Prisma.PaymentWhereInput
  const reabierto = await db.payment.aggregate({ where: devolucion, _sum: { reopenedAmount: true } })
  const deLaApp = await db.payment.aggregate({
    where: { ...devolucion, processorData: { path: ['provenance'], equals: 'PROVIDER_ADJUSTMENT' } },
    _sum: { amount: true },
  })
  const yaRestado = Number(reabierto._sum.reopenedAmount ?? 0) + Math.abs(Number(deLaApp._sum.amount ?? 0))
  // El total, al final: si la app baja la cuenta entre estas lecturas, sobra de más por un momento y su propia reversa lo empareja; al revés
  // se le quitarían puntos a la clienta que nadie le regresa.
  const orden = await db.order.findFirst({ where: { id: orderId, venueId }, select: { total: true, tipAmount: true, paymentStatus: true } })
  // Una venta vieja ya marcada REFUNDED se devolvió completa: el dinero que entra después no es un cobro repetido ni le da lealtad
  // (R2-3 de vales; la misma regla de `decideSaleStamp`). Hoy ninguna devolución escribe ese estado en la venta.
  if (!orden || orden.paymentStatus === 'REFUNDED') return 0
  const mercancia = Math.max(0, Number(orden.total) - Number(orden.tipAmount ?? 0))
  const deMas = diferenciaEnCentavos(Number(cobros._sum.amount ?? 0) - yaRestado, mercancia)
  return deMas > 1 ? deMas : 0 // un centavo de más es redondeo
}

/** Lo devuelto de la venta, en pesos y positivo, SIN lo que se volvió a deber; y cuánto se volvió a deber. */
export function sumarDevuelto(devoluciones: Array<{ amount: unknown; reopenedAmount: unknown }>): { devuelto: number; reabierto: number } {
  const suma = (valores: unknown[]) => valores.reduce<number>((total, v) => total + Math.abs(Number(v ?? 0)), 0)
  const reabierto = suma(devoluciones.map(d => d.reopenedAmount))
  return { devuelto: suma(devoluciones.map(d => d.amount)) - reabierto, reabierto }
}
