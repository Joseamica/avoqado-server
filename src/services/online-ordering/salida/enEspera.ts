import { OnlineOrderStatus, OrderSource, PaymentStatus, type Prisma } from '@prisma/client'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { salidaALaVista, type SalidaALaVista } from './proyeccion'
import { esperaSuHora, tocaAlPagar, type EsperaDeSalida } from './tocaPreparar'

/**
 * Shake al salir (hz:a5bfc2b4:D1): en qué va, para quien lo mira, un pedido de salida que todavía no sale a la barra. Trae `salida` si está
 * pagado y no es su hora, o `devuelto` si se devolvió completo: la pasada de cada 30 s lo cierra sin prepararlo. Vacío es «como siempre».
 * El que ya espera sigue así hasta que lo suelten, aunque le cancelen la clase; el pagado y todavía sin aceptar se mira con la regla que
 * usará «aceptar» (`tocaAlPagar`). Sin su reserva no hay hora que decir: sale en la siguiente pasada.
 */
export function enEspera(
  f: { status: OnlineOrderStatus; arrivedAt: Date | null; paymentStatus: PaymentStatus },
  e: EsperaDeSalida | undefined,
  ahora: Date,
): { salida?: SalidaALaVista; devuelto?: true } {
  if (!e || f.arrivedAt) return {}
  const yaEspera = f.status === OnlineOrderStatus.AWAITING_ARRIVAL
  if (!yaEspera && !(f.status === OnlineOrderStatus.PENDING_ACCEPTANCE && esVentaCerrada(f.paymentStatus))) return {}
  if (e.devuelta) return { devuelto: true }
  if (!e.hoy || !e.sale || (!yaEspera && tocaAlPagar(e, ahora))) return {}
  return { salida: { ...salidaALaVista(e.hoy), sale: e.sale.toISOString() } }
}

/** Los estados del que ya salió a la barra. «Entregado» es también el que la pasada cerró devuelto. */
const YA_SALIO: OnlineOrderStatus[] = [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY, OnlineOrderStatus.COMPLETED]

/**
 * Lo que lee la clienta de su pedido, en el seguimiento y en «Mi cuenta». Devuelto completo, espere o ya haya salido a la barra, se ve como
 * lo deja esa pasada, con la hora de su última devolución: no lo están preparando. `salida`: mientras espera, con su hora de salir y por qué
 * conviene que hable con la barra (una devolución en parte no es un motivo: la lee en su propio campo); si no espera, la de una clase que
 * sigue en pie. El que salió a su hora con un motivo sigue leyéndose en espera hasta que está listo: la barra lo confirma con ella antes de
 * prepararlo. Con un «Cambio», el ya soltado no es «Devuelto»: se llevó otra bebida. `enEspera`: ya está pagado y todavía no se prepara. No dice nada de la clase, así que viaja también donde `salida` se calla
 * (la cuenta quedó a nombre de otra ficha) y en uno que espera sin ser de salida (hz:be9ff982:D1).
 */
export function paraElla(
  f: Parameters<typeof enEspera>[0] & { refundedAt: Date | null },
  e: EsperaDeSalida | undefined,
  ahora: Date,
): { estado: OnlineOrderStatus; refundedAt: Date | null; salida?: SalidaALaVista; enEspera?: true } {
  const motivo = e?.avisos.find(aviso => aviso !== 'CON_DEVOLUCION')
  const porConfirmar = f.status === OnlineOrderStatus.ACCEPTED && !!motivo && !!e?.sale && !!f.arrivedAt && f.arrivedAt >= e.sale
  const comoEnEspera = porConfirmar || (!!e?.devuelta && !e.conCambio && YA_SALIO.includes(f.status))
  const { salida, devuelto } = enEspera(comoEnEspera ? { ...f, status: OnlineOrderStatus.AWAITING_ARRIVAL, arrivedAt: null } : f, e, ahora)
  const todaviaNo = f.paymentStatus === PaymentStatus.PAID && !devuelto && (!!salida || f.status === OnlineOrderStatus.AWAITING_ARRIVAL)
  return {
    estado: devuelto ? OnlineOrderStatus.COMPLETED : f.status,
    refundedAt: devuelto ? (e?.ultimaDevolucion ?? f.refundedAt ?? ahora) : f.refundedAt,
    ...(salida
      ? { salida: { ...salida, ...(motivo ? { motivo } : {}) } }
      : e?.hoy && !e.cancelada
        ? { salida: salidaALaVista(e.hoy) }
        : {}),
    ...(todaviaNo ? { enEspera: true } : {}),
  }
}

/**
 * ¿Esta venta es de un pedido ya pagado que todavía espera la hora de su clase? Lo pregunta su detalle en «Pedidos»: ahí «Reimprimir
 * comanda» arma el papel en el aparato, sin pedirle permiso al SERVIDOR, y la bebida se haría una hora antes. Las ventas que no nacieron en
 * la tienda en línea no leen nada.
 */
export async function retenidaHastaSuHora(
  db: Prisma.TransactionClient,
  venta: { id: string; venueId: string; source: OrderSource; paymentStatus: PaymentStatus },
  ahora: Date,
): Promise<boolean> {
  if (venta.source !== OrderSource.WEB) return false
  const p = await db.onlineOrder.findFirst({
    where: { orderId: venta.id, venueId: venta.venueId, salidaDeReservaId: { not: null } },
    select: { id: true, venueId: true, orderId: true, status: true, salidaDeReservaId: true, arrivedAt: true },
  })
  if (!p) return false
  if (p.status === OnlineOrderStatus.AWAITING_ARRIVAL) return true
  return p.status === OnlineOrderStatus.PENDING_ACCEPTANCE && esVentaCerrada(venta.paymentStatus) && esperaSuHora(db, p, ahora)
}

/**
 * La nota de cada producto de esa venta mientras espera. La caja sin actualizar no conoce `retenidaHastaLlegada` y sigue ofreciendo
 * «Reimprimir comanda»: su papel lleva esta nota, y ahí lo lee la barra. Sólo va en la respuesta; en la base la nota se queda como estaba.
 */
export const notaMientrasEspera = (nota: string | null): string =>
  ['Para la salida de su clase: todavía no se prepara', nota].filter(Boolean).join(' · ')
