// src/services/online-ordering/printClaim.service.ts
import { OnlineOrderPaymentMode, OnlineOrderStatus, type Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { AL_LLEGAR_MAX_HORAS, PRINT_CLAIM_TTL_MS } from './constants'
import { esperasDeSalida } from './salida/tocaPreparar'

const PRINTABLE: OnlineOrderStatus[] = [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY]
/**
 * D661: el «Entregado» al que el cierre del día pasa un pedido de «Nadie». Se LEE en lista (`status: { in: … }`), como toda lectura de
 * COMPLETED en `src/`: `status: OnlineOrderStatus.COMPLETED` es la forma de una ESCRITURA y la vigila `escritoresDeEntregado`.
 */
const CLOSED_BY_DAY_END: OnlineOrderStatus[] = [OnlineOrderStatus.COMPLETED]
/** D661: pedido con tarjeta de «Nadie» (`CARD_ONLINE` sin aceptación). */
const D661 = { paymentMode: OnlineOrderPaymentMode.CARD_ONLINE, requiresAcceptance: false } as const
/**
 * Los pedidos de «Nadie» que ninguna persona cobra en la caja, así que nadie sacaría su papel al cobrarlos: el de tarjeta (D661) y el que quedó
 * en $0 por un paquete, un premio o un cupón (hz:a5bfc2b4:D1). El de salida en $0 no: ya va por `salidasDeLaCajaWhere`.
 */
const SIN_COBRO_EN_CAJA = {
  requiresAcceptance: false,
  OR: [{ paymentMode: D661.paymentMode }, { salidaDeReservaId: null, order: { total: 0 } }],
} satisfies Prisma.OnlineOrderWhereInput
/**
 * D661 (Ruling 2): lo que `comandasPorImprimir` mira hacia atrás, acotado al índice `[venueId, createdAt]`. Un pedido nacido justo
 * después de un corte lo cierra el corte siguiente y su papel de «No lo recogió» se admite 2 h más (~26 h desde que nació); las apps
 * vuelven a pedir por esta lista el papel que su guarda de 75 s les negó (ronda codex-r3: con 24 h ese borde se perdía).
 * hz:be9ff982:D1: uno que se pagó y esperó a que ella llegara cuenta desde que llegó (`arrivedAt`); pudo esperar hasta `AL_LLEGAR_MAX_HORAS`.
 * ponytail: un pedido cuya comanda siga sin salir 48 h después ya no se lista (sigue reclamable); ampliar si una caja pasa días sin papel.
 */
const VENTANA_DE_COMANDAS_MS = 48 * 3_600_000
/**
 * D661 (B2, Ruling 31): un «No lo recogió» admite comanda sólo estas horas tras el corte. Conserva el borde para el que nació la regla
 * (lo abierto minutos antes del corte) sin que la comanda que nunca salió se imprima a la mañana siguiente para un pedido que nadie
 * va a recoger. ponytail: con la impresora caída más de 2 h esa comanda ya no sale; el pedido sigue a la vista en el panel.
 */
export const NO_LO_RECOGIO_PAPEL_MS = 2 * 3_600_000

/**
 * Qué pedido admite comanda: aceptado o listo, y (D661, Ruling 2) un pedido con tarjeta de «Nadie» que el cierre del día ya pasó a
 * COMPLETED (B2: sólo durante `NO_LO_RECOGIO_PAPEL_MS` tras el corte); sin papel confirmado, sin devolución reservada ni hecha, y
 * libre o con un reclamo vencido (se prefiere imprimir de más, que molesta, a no imprimir, que la cocina no se entera; sin «soltar»,
 * R20). La MISMA regla para la lista, el reclamo, `needsPrint` y (B3) la devolución (`comandaAdmitida`).
 * D661 (Task 4): de lo COMPLETED, sólo lo que cerró el corte («No lo recogió», `notPickedUpAt`): lo que una PERSONA marcó
 * «Entregado» sin que saliera su papel ya se entregó y no pide comanda.
 */
const comandaPendienteWhere = (now: Date) =>
  ({
    printedAt: null,
    refundRequestedAt: null,
    refundedAt: null,
    // hz:433063d4:D18: un folio sólo de paquetes (con renglón de paquete y ninguno que se prepare) no va a cocina. Sin paquete: como hoy.
    // (`order`, no `NOT` ni `AND`: `claimOnlineOrderPrint` ya pone su propio `NOT` sobre este `where`.)
    order: { NOT: { AND: [{ items: { some: { creditPackId: { not: null } } } }, { items: { none: { creditPackId: null } } }] } },
    AND: [
      {
        OR: [
          { status: { in: PRINTABLE } },
          { status: { in: CLOSED_BY_DAY_END }, ...D661, notPickedUpAt: { gte: new Date(now.getTime() - NO_LO_RECOGIO_PAPEL_MS) } },
        ],
      },
      { OR: [{ printClaimedAt: null }, { printClaimedAt: { lt: new Date(now.getTime() - PRINT_CLAIM_TTL_MS) } }] },
    ],
  }) satisfies Prisma.OnlineOrderWhereInput

/** Lo que la regla del papel lee de un pedido. Todo obligatorio: quien llame sin un campo se apartaría en silencio de la regla. */
interface PedidoDelPapel {
  status: OnlineOrderStatus
  printedAt: Date | null
  paymentMode: OnlineOrderPaymentMode
  requiresAcceptance: boolean
  notPickedUpAt: Date | null
  refundRequestedAt: Date | null
  refundedAt: Date | null
  /** hz:433063d4:D18: `false` = folio sólo de paquetes (nada que preparar); el que lo lee sin esto (`undefined`) cuenta como con comanda. */
  tienePreparables: boolean
}

/**
 * D661 (B3): la MISMA regla sin el reclamo: ¿este pedido admite comanda (aunque alguien la esté imprimiendo ahora)? La usa la
 * devolución: si la admite, un reclamo vigente la frena (`PRINT_IN_FLIGHT`) y, si no hay, la reserva la saca de la regla.
 */
export function comandaAdmitida(o: PedidoDelPapel, now: Date = new Date()): boolean {
  const cerradoD661 =
    o.status === OnlineOrderStatus.COMPLETED &&
    o.paymentMode === D661.paymentMode &&
    o.requiresAcceptance === false &&
    o.notPickedUpAt != null &&
    o.notPickedUpAt.getTime() >= now.getTime() - NO_LO_RECOGIO_PAPEL_MS
  if (!PRINTABLE.includes(o.status) && !cerradoD661) return false
  if (o.tienePreparables === false) return false
  return !o.printedAt && !o.refundRequestedAt && !o.refundedAt
}

/** ¿Este pedido todavía necesita que ALGUIEN imprima la comanda? Un reclamo vencido cuenta como libre. */
export function onlineOrderNeedsPrint(o: PedidoDelPapel & { printClaimedAt: Date | null }, now: Date = new Date()): boolean {
  if (!comandaAdmitida(o, now)) return false
  if (!o.printClaimedAt) return true
  return o.printClaimedAt.getTime() < now.getTime() - PRINT_CLAIM_TTL_MS
}

/**
 * D661 (Ruling 2): `comandasPorImprimir` de la lista de la caja: los pedidos de «Nadie» ya cobrados con tarjeta o en $0 cuya comanda nadie ha
 * impreso (también los que el cierre del día pasó a COMPLETED), sin devolución. Independiente de la página de «Por entregar».
 */
export const comandasPorImprimirWhere = (venueId: string, now: Date) => {
  const desde = new Date(now.getTime() - VENTANA_DE_COMANDAS_MS)
  const pendiente = comandaPendienteWhere(now)
  return {
    venueId,
    createdAt: { gte: new Date(desde.getTime() - AL_LLEGAR_MAX_HORAS * 3_600_000) }, // sólo para el índice
    OR: [{ arrivedAt: { gte: desde } }, { arrivedAt: null, createdAt: { gte: desde } }],
    ...pendiente,
    AND: [...pendiente.AND, SIN_COBRO_EN_CAJA],
  } satisfies Prisma.OnlineOrderWhereInput
}

/**
 * Shake al salir (hz:a5bfc2b4:D1): los otros pedidos de `comandasPorImprimir`. Uno de salida se paga antes y sale solo a su hora, cuando
 * nadie está cobrando: su papel se pide por esta lista desde que se suelta (`arrivedAt`) y por `NO_LO_RECOGIO_PAPEL_MS`; después sigue en
 * «Por entregar». Trae también los que todavía esperan: de ellos sale a qué hora despierta la caja.
 */
export const salidasDeLaCajaWhere = (venueId: string, now: Date) =>
  ({
    venueId,
    salidaDeReservaId: { not: null },
    status: { in: [OnlineOrderStatus.AWAITING_ARRIVAL, ...PRINTABLE] }, // para el índice: sin él se leen todos los del negocio
    OR: [
      { status: OnlineOrderStatus.AWAITING_ARRIVAL },
      { arrivedAt: { gte: new Date(now.getTime() - NO_LO_RECOGIO_PAPEL_MS) }, ...comandaPendienteWhere(now) },
    ],
  }) satisfies Prisma.OnlineOrderWhereInput

/**
 * «Yo la imprimo.» Lee el reclamo vigente y gana con un CAS sobre ESE valor: si otro aparato lo tomó entre la lectura y la escritura,
 * pierde. Ruling 9 («al menos una vez»): si gana sobre un reclamo anterior que venció sin confirmarse, ese papel pudo haber salido:
 * `posibleRepetida: true` para que la caja lo marque. No se le pregunta nada a la cajera.
 * D661 (F1, Ruling 37): ese repetido de un pedido de «Nadie» que no se cobra en caja sólo se concede a la caja que marca «POSIBLE REPETIDA»
 * (`marcaRepetida`, la cabecera `x-online-orders-card-alert: 1`). Una app vieja sólo lee `claimed` e imprimiría un segundo papel sin
 * la marca: para ella la lectura y el CAS lo dejan fuera y contesta `{ claimed: false }`. Su primer reclamo y «Mi equipo», igual.
 * D661 (E, Ruling 40): sin la marca sólo se niega el reclamo vencido de OTRO aparato; el mismo aparato siempre puede repetir el suyo
 * (con `posibleRepetida: true`): si la única impresora cuelga de una caja vieja que perdió su respuesta, el pedido pagado no se queda
 * sin comanda. Si fuera mal: esa caja vieja, si sí imprimió y perdió SU confirmación, imprime dos veces su propia comanda sin la marca.
 * Shake al salir (hz:a5bfc2b4:D1): el devuelto completo no se concede; el reembolso de la caja no escribe `refundedAt`.
 */
export async function claimOnlineOrderPrint(
  venueId: string,
  orderId: string,
  deviceId: string,
  now: Date = new Date(),
  marcaRepetida = false,
): Promise<{ claimed: boolean; posibleRepetida?: true }> {
  const where = {
    orderId,
    venueId,
    ...comandaPendienteWhere(now),
    ...(marcaRepetida ? {} : { NOT: { ...SIN_COBRO_EN_CAJA, printClaimedAt: { not: null }, printClaimedBy: { not: deviceId } } }),
  }
  const previo = await prisma.onlineOrder.findFirst({ where, select: { id: true, salidaDeReservaId: true, printClaimedAt: true } })
  if (!previo) return { claimed: false }
  if ((await esperasDeSalida(prisma, [{ ...previo, venueId, orderId }])).get(previo.id)?.devuelta) return { claimed: false }
  const r = await prisma.onlineOrder.updateMany({
    where: { ...where, printClaimedAt: previo.printClaimedAt },
    data: { printClaimedAt: now, printClaimedBy: deviceId },
  })
  if (r.count === 0) return { claimed: false }
  return previo.printClaimedAt ? { claimed: true, posibleRepetida: true } : { claimed: true }
}

/** «Ya salió el papel.» Sólo lo confirma quien lo reclamó. */
export async function confirmOnlineOrderPrinted(
  venueId: string,
  orderId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<{ ok: boolean }> {
  const r = await prisma.onlineOrder.updateMany({
    where: { orderId, venueId, printClaimedBy: deviceId, printedAt: null },
    data: { printedAt: now },
  })
  return { ok: r.count > 0 }
}
