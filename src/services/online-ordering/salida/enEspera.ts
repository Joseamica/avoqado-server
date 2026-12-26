import { OnlineOrderPaymentMode, OnlineOrderStatus, OrderSource, PaymentStatus, type Prisma } from '@prisma/client'
import { gastoCreditosDePaquete } from '@/services/credits/paqueteDelPedido'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { comandaRetenida, esperaLlegada } from '../alLlegar/visibilidad'
import type { CreditoAlDevolver } from '../constants'
import { salidaALaVista, type SalidaALaVista } from './proyeccion'
import { esperasDeSalida, tocaAlPagar, type EsperaDeSalida } from './tocaPreparar'

/** El de salida ya pagado que todavía no sale a la barra: si se devuelve completo, «aceptar» lo cierra sin prepararlo. */
const pagadoSinSalir = (f: { status: OnlineOrderStatus; arrivedAt: Date | null; paymentStatus: PaymentStatus }): boolean =>
  !f.arrivedAt &&
  (f.status === OnlineOrderStatus.AWAITING_ARRIVAL ||
    (f.status === OnlineOrderStatus.PENDING_ACCEPTANCE && esVentaCerrada(f.paymentStatus)))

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
  if (!e || !pagadoSinSalir(f)) return {}
  const yaEspera = f.status === OnlineOrderStatus.AWAITING_ARRIVAL
  if (e.devuelta) return { devuelto: true }
  if (!e.hoy || !e.sale || (!yaEspera && tocaAlPagar(e, ahora))) return {}
  return { salida: { ...salidaALaVista(e.hoy), sale: e.sale.toISOString() } }
}

/**
 * hz:f240839f:D1: al reembolsar en Transacciones un cobro de la CAJA, ¿vuelve solo a su paquete lo que se pagó con él? `REGRESA` tiene
 * condición, y quien lo enseña la dice: que la VENTA quede devuelta completa (`ventaDevuelta`, sin contar la propina) antes de que se
 * prepare. `null` si no hay nada que decir: no es un pedido en línea, no gastó créditos o ya regresaron; se pagó con tarjeta en línea (eso lo
 * contesta `creditoAlDevolver`); o la cuenta tiene un abono y sigue por pagar: devuelto el abono, el pedido vence y su crédito sí regresa.
 */
export async function creditoAlDevolverEnCaja(
  db: Prisma.TransactionClient,
  i: { venueId: string; paymentId: string },
): Promise<CreditoAlDevolver | null> {
  const cobro = await db.payment.findFirst({
    where: { id: i.paymentId, venueId: i.venueId },
    select: {
      order: {
        select: {
          id: true,
          paymentStatus: true,
          onlineOrder: { select: { paymentMode: true, status: true, arrivedAt: true, salidaDeReservaId: true } },
        },
      },
    },
  })
  const venta = cobro?.order
  const pedido = venta?.onlineOrder
  if (!pedido || pedido.paymentMode !== OnlineOrderPaymentMode.PAY_AT_PICKUP || !esVentaCerrada(venta.paymentStatus)) return null
  if (!(await gastoCreditosDePaquete(db, i.venueId, venta.id))) return null
  return pedido.salidaDeReservaId && pagadoSinSalir({ ...pedido, paymentStatus: venta.paymentStatus }) ? 'REGRESA' : 'NO_REGRESA'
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

type LoQueDecide = Prisma.OnlineOrderGetPayload<{ select: typeof LO_QUE_DECIDE }>

/** El de salida ya pagado y todavía sin aceptar: si se retiene lo dice su hora, que se lee aparte (`esperasDeSalida`). */
const loDiceSuHora = (p: LoQueDecide, pago: PaymentStatus) =>
  !!p.salidaDeReservaId && !p.arrivedAt && p.status === OnlineOrderStatus.PENDING_ACCEPTANCE && esVentaCerrada(pago)

/** ¿Se retiene su comanda? `esperas`: las de los pedidos con `loDiceSuHora`; los demás no la necesitan. */
const seRetiene = (p: LoQueDecide, pago: PaymentStatus, esperas: Map<string, EsperaDeSalida>, ahora: Date) =>
  comandaRetenida(p) || (loDiceSuHora(p, pago) && !tocaAlPagar(esperas.get(p.id)!, ahora))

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
  const esperas = await esperasDeSalida(db, loDiceSuHora(p, venta.paymentStatus) ? [p] : [])
  if (!seRetiene(p, venta.paymentStatus, esperas, ahora)) return null
  if (p.salidaDeReservaId) return { aviso: 'Para la salida de su clase: todavía no se prepara' }
  if (!esperaLlegada(p)) return {}
  // Mientras el banco confirma el cargo todavía no está pagado: no se dice.
  return { aviso: esVentaCerrada(venta.paymentStatus) ? 'Pagado: se prepara cuando llegue' : 'Se prepara cuando llegue' }
}

/**
 * Lo mismo para una página de «Pedidos»: el campo `retenidaHastaLlegada` de cada renglón, por id de cuenta. Una lectura por página (y las
 * dos de `esperasDeSalida` si hay salidas sin aceptar), sólo si trae ventas de la tienda en línea.
 */
export async function marcasDeRetenida(
  db: Prisma.TransactionClient,
  venueId: string,
  ventas: VentaDeLaCaja[],
  ahora: Date,
): Promise<(orderId: string) => { retenidaHastaLlegada?: true }> {
  const pagos = new Map(ventas.filter(v => v.source === OrderSource.WEB).map(v => [v.id, v.paymentStatus]))
  const pedidos = pagos.size
    ? await db.onlineOrder.findMany({ where: { orderId: { in: [...pagos.keys()] }, venueId }, select: LO_QUE_DECIDE, take: pagos.size })
    : []
  const pago = (p: LoQueDecide) => pagos.get(p.orderId)!
  const esperas = await esperasDeSalida(
    db,
    pedidos.filter(p => loDiceSuHora(p, pago(p))),
  )
  const retenidas = new Set(pedidos.filter(p => seRetiene(p, pago(p), esperas, ahora)).map(p => p.orderId))
  return orderId => (retenidas.has(orderId) ? { retenidaHastaLlegada: true } : {})
}

/**
 * La nota de cada producto de esa venta mientras espera. La caja sin actualizar no conoce `retenidaHastaLlegada` y sigue ofreciendo
 * «Reimprimir comanda»: su papel lleva esta nota, y ahí lo lee la barra. Sólo va en la respuesta; en la base la nota se queda como estaba.
 */
export const notaMientrasEspera = (aviso: string | undefined, nota: string | null): string | null =>
  [aviso, nota].filter(Boolean).join(' · ') || null
