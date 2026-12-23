import { OnlineOrderStatus, OrderSource, PaymentStatus, type Prisma } from '@prisma/client'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { comandaRetenida, esperaLlegada } from '../alLlegar/visibilidad'
import { salidaALaVista, type SalidaALaVista } from './proyeccion'
import { esperaSuHora, esperasDeSalida, tocaAlPagar, type EsperaDeSalida } from './tocaPreparar'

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

/**
 * Lo que lee la clienta de su pedido, en el seguimiento y en «Mi cuenta». Devuelto completo, sale ya como lo deja esa pasada: no lo están
 * preparando. `salida`: mientras espera, con su hora de salir y por qué conviene que hable con la barra (una devolución en parte no es un
 * motivo: la lee en su propio campo); si no espera, la de una clase que sigue en pie. `enEspera`: ya está pagado y todavía no se prepara.
 * No dice nada de la clase, así que viaja también donde `salida` se calla (la cuenta quedó a nombre de otra ficha) y en uno que espera sin
 * ser de salida (hz:be9ff982:D1).
 */
export function paraElla(
  f: Parameters<typeof enEspera>[0] & { refundedAt: Date | null },
  e: EsperaDeSalida | undefined,
  ahora: Date,
): { estado: OnlineOrderStatus; refundedAt: Date | null; salida?: SalidaALaVista; enEspera?: true } {
  const { salida, devuelto } = enEspera(f, e, ahora)
  const todaviaNo = f.paymentStatus === PaymentStatus.PAID && !devuelto && (!!salida || f.status === OnlineOrderStatus.AWAITING_ARRIVAL)
  const motivo = e?.avisos.find(aviso => aviso !== 'CON_DEVOLUCION')
  return {
    estado: devuelto ? OnlineOrderStatus.COMPLETED : f.status,
    refundedAt: devuelto ? ahora : f.refundedAt,
    ...(salida
      ? { salida: { ...salida, ...(motivo ? { motivo } : {}) } }
      : e?.hoy && !e.cancelada
        ? { salida: salidaALaVista(e.hoy) }
        : {}),
    ...(todaviaNo ? { enEspera: true } : {}),
  }
}

type VentaDeLaCaja = { id: string; source: OrderSource; paymentStatus: PaymentStatus }

const LO_QUE_DECIDE = {
  id: true,
  venueId: true,
  orderId: true,
  status: true,
  salidaDeReservaId: true,
  arrivedAt: true,
  pickupDeadlineAt: true,
} satisfies Prisma.OnlineOrderSelect

/** El de salida ya pagado y todavía sin aceptar: espera sólo si no le toca (`tocaAlPagar`), y eso se lee aparte. */
const pagadaSinAceptar = (p: { status: OnlineOrderStatus; salidaDeReservaId: string | null }, pago: PaymentStatus) =>
  !!p.salidaDeReservaId && p.status === OnlineOrderStatus.PENDING_ACCEPTANCE && esVentaCerrada(pago)

/**
 * ¿Esta venta es de un pedido ya pagado que todavía espera la hora de su clase, o de uno pagado con tarjeta que se prepara al llegar y nunca
 * llegó (hz:be9ff982:D1)? Lo pregunta su detalle en «Pedidos»: ahí «Reimprimir comanda» arma el papel en el aparato, sin pedirle permiso al
 * SERVIDOR, y se haría antes de tiempo. `aviso`: lo que dice la nota de cada producto mientras espera; vacío si ya no se va a preparar
 * (devuelto, o entregado sin llegada). Las ventas que no nacieron en la tienda en línea no leen nada.
 */
export async function retenidaHastaSuHora(
  db: Prisma.TransactionClient,
  venta: VentaDeLaCaja & { venueId: string },
  ahora: Date,
): Promise<{ aviso?: string } | null> {
  if (venta.source !== OrderSource.WEB) return null
  const p = await db.onlineOrder.findFirst({
    where: { orderId: venta.id, venueId: venta.venueId },
    select: LO_QUE_DECIDE,
  })
  if (!p) return null
  if (!p.salidaDeReservaId) {
    if (!comandaRetenida(p)) return null
    if (!esperaLlegada(p)) return {}
    // Mientras el banco confirma el cargo todavía no está pagado: no se dice.
    return { aviso: esVentaCerrada(venta.paymentStatus) ? 'Pagado: se prepara cuando llegue' : 'Se prepara cuando llegue' }
  }
  const espera = comandaRetenida(p) || (pagadaSinAceptar(p, venta.paymentStatus) && (await esperaSuHora(db, p, ahora)))
  return espera ? { aviso: 'Para la salida de su clase: todavía no se prepara' } : null
}

/**
 * Lo mismo para una página del historial: el campo `retenidaHastaLlegada` de cada renglón, por id de cuenta. Una lectura por página (y las
 * dos de `esperasDeSalida` si hay salidas sin aceptar), sólo si trae ventas de la tienda en línea.
 */
export async function marcasDeRetenida(
  db: Prisma.TransactionClient,
  venueId: string,
  ventas: Array<VentaDeLaCaja | null>,
  ahora: Date,
): Promise<(orderId: string | null | undefined) => { retenidaHastaLlegada?: true }> {
  const pagos = new Map(ventas.flatMap(v => (v?.source === OrderSource.WEB ? [[v.id, v.paymentStatus] as const] : [])))
  const pedidos = pagos.size
    ? await db.onlineOrder.findMany({ where: { orderId: { in: [...pagos.keys()] }, venueId }, select: LO_QUE_DECIDE, take: pagos.size })
    : []
  const sinAceptar = pedidos.filter(p => !p.arrivedAt && pagadaSinAceptar(p, pagos.get(p.orderId)!))
  const esperas = await esperasDeSalida(db, sinAceptar)
  const retenidas = new Set([
    ...pedidos.filter(comandaRetenida).map(p => p.orderId),
    ...sinAceptar.filter(p => !tocaAlPagar(esperas.get(p.id)!, ahora)).map(p => p.orderId),
  ])
  return orderId => (orderId && retenidas.has(orderId) ? { retenidaHastaLlegada: true } : {})
}

/**
 * La nota de cada producto de esa venta mientras espera. La caja sin actualizar no conoce `retenidaHastaLlegada` y sigue ofreciendo
 * «Reimprimir comanda»: su papel lleva esta nota, y ahí lo lee la barra. Sólo va en la respuesta; en la base la nota se queda como estaba.
 */
export const notaMientrasEspera = (aviso: string | undefined, nota: string | null): string | null =>
  [aviso, nota].filter(Boolean).join(' · ') || null
