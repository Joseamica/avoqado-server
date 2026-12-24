import {
  OnlineOrderChargeStatus,
  OnlineOrderStatus,
  PaymentStatus,
  Prisma,
  type OnlineOrder,
  type OnlineOrderPaymentMode,
  type OnlineOrderRejectReason,
} from '@prisma/client'
import logger from '@/config/logger'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import prisma from '@/utils/prismaClient'
import { esperaLlegada } from './alLlegar/visibilidad'
import { announceCancelledElsewhere, cerrarCanceladasReleyendo } from './cancelledOrderSync'
import { BadRequestError } from '@/errors/AppError'
import { ACTIVE_CURSOR_PATTERN, INBOX_PAGE_SIZE, MAX_CART_LINES, haciaAfuera, tienePreparables } from './constants'
import { syncPaidClosedFolios, syncPaidFolios } from './folios.service'
import { announceCollectedAutomatically, syncOnlineOrdersOfPaidPickups } from './paidPickupSync'
import { onlineOrderNeedsPrint } from './printClaim.service'
import { DEVOLUCIONES_PUBLICAS, devolucionPublica, type DevolucionPublica } from './card/estadoPublico'
import {
  BENEFICIOS_SELECT,
  CLIENTA_SELECT,
  HORA_DEL_PAGO_SELECT,
  beneficiosDeLaCuenta,
  clientaDeLaCuenta,
  horaDelPago,
} from './beneficiosDeLaCuenta'
import { enEspera } from './salida/enEspera'
import { plazosDeFolios, salidaALaVista, type SalidaALaVista } from './salida/proyeccion'
import { esperasDeSalida, notaDeSalida, type EsperaDeSalida } from './salida/tocaPreparar'
import { netoCobradoPorCuenta } from './transitions.service'
import type { Reloj } from './types'

export type InboxFilter = 'pending' | 'active' | 'done' | 'all'

export interface InboxOrder {
  /** Id de la CUENTA (`Order.id`): la llave de las acciones y del reclamo de impresión. */
  orderId: string
  onlineOrderId: string
  orderNumber: string
  status: OnlineOrderStatus
  paymentMode: OnlineOrderPaymentMode
  customerName: string | null
  customerPhone: string | null
  note: string | null
  createdAt: string
  acceptDeadlineAt: string
  estimatedReadyAt: string | null
  total: number
  remaining: number
  paymentStatus: string
  /** Fase 2: `AUTHORIZED` (tarjeta apartada, falta aceptar), `CONFIRMING` (cobrando) o `null` (al recoger, ya cobrado o sin cargo vivo). */
  cardStatus: 'AUTHORIZED' | 'CONFIRMING' | null
  /** Fase 2 (MCP): el cobro con tarjeta en PESOS (nunca centavos), con su estado real; `null` si el pedido no tiene cargo. */
  card: {
    status: OnlineOrderChargeStatus
    amount: number
    capturedAmount: number | null
    authorizedAt: string | null
    capturedAt: string | null
  } | null
  /** Apps (2-nov): por qué se rechazó (`PAYMENT_FAILED` = no se pudo cobrar la tarjeta); `null` si no se rechazó. */
  rejectReason: OnlineOrderRejectReason | null
  /** Tienda híbrida: `false` = folio (se paga en caja, nadie lo acepta); opcional para las apps viejas. */
  requiresAcceptance: boolean
  /** Tienda híbrida: de dónde pidió (`QR` o `LINK`); `null` en los pedidos de antes. */
  channel: 'QR' | 'LINK' | null
  /**
   * T18b: ISO del cobro COMPLETED más reciente de la cuenta pagada; `null` si no está pagada. Opcional para las apps viejas. D10: si la
   * saldó un cobro de la cola sin red, la hora del aparato (`horaDelPago`).
   */
  paidAt?: string | null
  /** S14 (P2-3, R2): de qué clienta es la cuenta: su id y su nombre de pila con la inicial del apellido; `null` sin cuenta. Nunca su contacto. */
  cliente?: { id: string; nombre: string } | null
  /** S14 (R1): las filas de descuento de la cuenta (hasta 10, en el orden en que se aplicaron), en pesos. */
  beneficios?: Array<{ nombre: string; monto: number }>
  /** S14 (R1): cuántas filas de descuento tiene la cuenta; si pasa de `beneficios.length`, se dice «y N más». */
  beneficiosTotal?: number
  /**
   * D661 (Task 4), ISO o `null`; opcionales para las apps viejas. `notPickedUpAt`: el cierre del día lo dio por «No lo recogió»
   * (pagado con tarjeta en «Nadie» y nunca entregado). `refundRequestedAt`: «Devolviendo…» (no se entrega). `refundedAt`: «Devuelto».
   */
  notPickedUpAt?: string | null
  /** hz:be9ff982:D1, ISO o `null`: cuándo llegó quien pagó «al llegar». Con `notPickedUpAt` se lee «Llegó · nadie marcó Entregado». */
  arrivedAt?: string | null
  refundRequestedAt?: string | null
  refundedAt?: string | null
  /**
   * D661 (Ruling 60): la devolución del pago con tarjeta, leída de sus filas reales con la MISMA función del seguimiento y de «Mi cuenta»
   * (`devolucionPublica`): `PENDING` en camino, `DONE` hecha, `REVERSED` el banco la regresó (se debe aunque haya `refundedAt`); `medio`
   * por dónde llegó. `null` sin devolución; opcional para las apps viejas.
   */
  refund?: DevolucionPublica | null
  needsPrint: boolean
  /** Shake al salir (hz:a5bfc2b4:D1): se pidió para la salida de una clase, siga o no en pie. La lista de la caja sólo lo manda si se lo piden. */
  esDeSalida?: true
  /**
   * Shake al salir (hz:a5bfc2b4:D1): la hora y la clase de HOY. En uno por pagar, si su clase sigue en pie; en uno ya pagado, sólo mientras
   * espera: con `sale`, la hora a la que sale solo a la barra, o sin ella si ya se devolvió completo (la pasada lo cierra en seguida).
   */
  salida?: SalidaALaVista
  items: Array<{
    productId: string | null
    /** hz:433063d4:D18: sólo en el renglón de un paquete del folio; opcional para las apps viejas. */
    creditPackId?: string
    categoryId: string | null
    name: string
    quantity: number
    note: string | null
    /** T18c: precio base por unidad y total del renglón (con extras), en PESOS; opcionales para las apps viejas. */
    unitPrice?: number
    total?: number
    modifiers: Array<{ name: string; quantity: number }>
  }>
}

const PENDING = [OnlineOrderStatus.PENDING_ACCEPTANCE]
const ACTIVE = [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY]
const DONE: OnlineOrderStatus[] = [
  OnlineOrderStatus.COMPLETED,
  OnlineOrderStatus.REJECTED,
  OnlineOrderStatus.EXPIRED,
  OnlineOrderStatus.CANCELLED_BY_CUSTOMER,
  OnlineOrderStatus.CANCELLED_BY_STAFF,
]
const DONE_PAGE_SIZE = 50
/**
 * Hasta dónde se busca un pedido viejo que se cerró hoy. Es lo que deja a la bandeja (que se relee seguido) entrar por `[venueId, createdAt]`:
 * sin este piso lee todos los pedidos del negocio.
 */
const CERRADOS_TARDE_MS = 31 * 24 * 3_600_000

export const INBOX_SELECT = {
  id: true,
  status: true,
  paymentMode: true,
  rejectReason: true,
  requiresAcceptance: true,
  channel: true,
  salidaDeReservaId: true,
  arrivedAt: true,
  acceptDeadlineAt: true,
  estimatedReadyAt: true,
  printClaimedAt: true,
  printedAt: true,
  // D661 (Ruling 2): con la devolución reservada o hecha ya no se pide comanda (`needsPrint`). Task 4: y lo COMPLETED sólo la pide si
  // lo cerró el corte (`notPickedUpAt`); las tres marcas viajan en la respuesta.
  notPickedUpAt: true,
  refundRequestedAt: true,
  refundedAt: true,
  createdAt: true,
  // Fase 2: el cargo con tarjeta (1:1), en el mismo select: sin consulta extra por renglón. D661 (Ruling 60): y sus devoluciones con la
  // MISMA lectura del seguimiento (una consulta más por página, no por renglón; ≤ 10 por cargo).
  charge: {
    select: {
      status: true,
      amount: true,
      capturedAmount: true,
      authorizedAt: true,
      capturedAt: true,
      cardRefunds: DEVOLUCIONES_PUBLICAS,
    },
  },
  order: {
    select: {
      id: true,
      orderNumber: true,
      total: true,
      remainingBalance: true,
      paymentStatus: true,
      customerName: true,
      customerPhone: true,
      specialRequests: true,
      // S14 (R2): de la ficha de la clienta (la del primario y la heredada) sólo su id y su nombre, nunca teléfono ni correo; R1: sus
      // beneficios, con tope y conteo. Todo en esta misma lectura.
      ...CLIENTA_SELECT,
      ...BENEFICIOS_SELECT,
      // T18b: la hora en que se pagó = el último cobro COMPLETED, en la misma lectura (sin consulta por folio). D10: con la hora del
      // aparato si la saldó la cola sin red (`horaDelPago`).
      ...HORA_DEL_PAGO_SELECT,
      // Topes que nunca recortan lo que pidió el comensal: la tienda crea la cuenta con ≤ MAX_CART_LINES renglones y ≤ 30
      // opciones por renglón (esquema público `onlineOrdering.schema.ts`). El doble de renglones deja lugar a lo que la caja
      // agregue después a la cuenta; 50 opciones cubren las 30 del pedido.
      items: {
        take: 2 * MAX_CART_LINES,
        orderBy: [{ sequence: 'asc' as const }, { id: 'asc' as const }],
        select: {
          productName: true,
          productId: true,
          // hz:433063d4:D18: el renglón de un paquete del folio (no se prepara; el panel lo pinta como paquete).
          creditPackId: true,
          // La categoría sale del producto vivo (misma consulta, sin N+1); un renglón libre o de producto borrado da null.
          product: { select: { categoryId: true } },
          quantity: true,
          notes: true,
          unitPrice: true,
          total: true,
          modifiers: { take: 50, select: { name: true, quantity: true } },
        },
      },
    },
  },
} satisfies Prisma.OnlineOrderSelect

type Row = Prisma.OnlineOrderGetPayload<{ select: typeof INBOX_SELECT }>

const money = (d: Prisma.Decimal): number => Number(new Prisma.Decimal(d).toFixed(2))

/**
 * `espera`: la de su salida (hz:a5bfc2b4:D1), si es de una y todavía no se entrega; de ella salen su nota, si aún le falta el papel y, si no
 * ha salido a la barra, su `salida`. En «Por entregar» espera el que la trae: la misma regla para el panel, la TPV y el POS.
 */
export function toInboxOrder(r: Row, now: Date, espera?: EsperaDeSalida): InboxOrder {
  const { salida, devuelto } = enEspera({ status: r.status, arrivedAt: r.arrivedAt, paymentStatus: r.order.paymentStatus }, espera, now)
  const suSalida = salida ?? (devuelto && espera?.hoy ? salidaALaVista(espera.hoy) : undefined)
  return {
    orderId: r.order.id,
    onlineOrderId: r.id,
    orderNumber: r.order.orderNumber,
    status: haciaAfuera(r.status),
    paymentMode: r.paymentMode,
    customerName: r.order.customerName ?? null,
    customerPhone: r.order.customerPhone ?? null,
    note: notaDeSalida(espera, r.arrivedAt, r.order.specialRequests ?? null),
    createdAt: r.createdAt.toISOString(),
    acceptDeadlineAt: r.acceptDeadlineAt.toISOString(),
    estimatedReadyAt: r.estimatedReadyAt ? r.estimatedReadyAt.toISOString() : null,
    total: money(r.order.total),
    remaining: money(r.order.remainingBalance),
    paymentStatus: r.order.paymentStatus,
    cardStatus: r.charge?.status === 'AUTHORIZED' ? 'AUTHORIZED' : r.charge?.status === 'CAPTURING' ? 'CONFIRMING' : null,
    card: r.charge
      ? {
          status: r.charge.status,
          amount: money(r.charge.amount),
          capturedAmount: r.charge.capturedAmount ? money(r.charge.capturedAmount) : null,
          authorizedAt: r.charge.authorizedAt ? r.charge.authorizedAt.toISOString() : null,
          capturedAt: r.charge.capturedAt ? r.charge.capturedAt.toISOString() : null,
        }
      : null,
    rejectReason: r.rejectReason ?? null,
    requiresAcceptance: r.requiresAcceptance,
    channel: (r.channel as InboxOrder['channel']) ?? null, // en el esquema es String? (T1): sólo 'QR' | 'LINK'
    paidAt: horaDelPago(r.order, r.createdAt),
    cliente: clientaDeLaCuenta(r.order),
    ...beneficiosDeLaCuenta(r.order),
    notPickedUpAt: r.notPickedUpAt?.toISOString() ?? null,
    // En uno de salida es la hora en que se soltó a la barra, no una llegada.
    arrivedAt: (r.salidaDeReservaId ? null : r.arrivedAt)?.toISOString() ?? null,
    refundRequestedAt: r.refundRequestedAt?.toISOString() ?? null,
    refundedAt: (devuelto ? now : r.refundedAt)?.toISOString() ?? null,
    refund: devolucionPublica(r.charge?.cardRefunds ?? []) ?? null,
    needsPrint: !espera?.devuelta && onlineOrderNeedsPrint({ ...r, tienePreparables: tienePreparables(r.order.items) }, now),
    ...(r.salidaDeReservaId ? { esDeSalida: true as const } : {}),
    ...(suSalida ? { salida: suSalida } : {}),
    items: r.order.items.map(i => ({
      productId: i.productId ?? null,
      ...(i.creditPackId ? { creditPackId: i.creditPackId } : {}),
      categoryId: i.product?.categoryId ?? null,
      name: i.productName ?? '',
      quantity: i.quantity,
      note: i.notes ?? null,
      unitPrice: money(i.unitPrice),
      total: money(i.total),
      modifiers: i.modifiers.map(m => ({ name: m.name ?? '', quantity: m.quantity })),
    })),
  }
}

const CLASE_CANCELADA_CON_ABONO = 'Clase cancelada: tiene un abono. Reembólsalo o cóbralo si lo quiere.'

/**
 * Los folios por pagar, como los ve la caja. Uno de salida (hz:a5bfc2b4:D1) sale con el plazo de su clase de HOY, no el de la columna (la
 * TPV lo compara por su cuenta), y con `salida` y su `prepararA`; si tiene un abono vivo y su clase ya no está en pie, su nota lo dice antes
 * que la de ella.
 * Ya pagado y todavía sin aceptar (sólo por su id: la lista los acepta antes de leer), con `sale` si va a esperar: la caja que lo cobró dice
 * a qué hora sale. Sin folios de salida, lo de siempre y sin una lectura más.
 */
export async function porPagarDeHoy(venueId: string, rows: Row[], now: Date): Promise<InboxOrder[]> {
  const deSalida = rows.flatMap(r =>
    r.salidaDeReservaId && r.status === OnlineOrderStatus.PENDING_ACCEPTANCE
      ? [{ id: r.id, venueId, orderId: r.order.id, salidaDeReservaId: r.salidaDeReservaId, createdAt: r.createdAt, cuenta: r.order }]
      : [],
  )
  if (deSalida.length === 0) return rows.map(r => toInboxOrder(r, now))
  const plazos = await plazosDeFolios(prisma, deSalida)
  const esperas = await esperasDeSalida(prisma, deSalida)
  // `hoy` sólo falta si su clase ya no está en pie: movida a una hora sin barra no se dice «cancelada».
  const canceladas = deSalida.filter(f => !plazos.get(f.id)?.hoy && f.cuenta.paymentStatus === PaymentStatus.PARTIAL)
  const neto = await netoCobradoPorCuenta(
    prisma,
    canceladas.map(f => f.orderId),
  )
  return rows.map(r => {
    const espera = esperas.get(r.id)
    const pagado = esVentaCerrada(r.order.paymentStatus)
    const o = toInboxOrder(r, now, pagado ? espera : undefined)
    const plazo = plazos.get(r.id)
    if (!plazo) return o
    const prepararA = pagado ? undefined : espera?.sale?.toISOString()
    return {
      ...o,
      acceptDeadlineAt: plazo.pagarAntesDe.toISOString(),
      ...(neto.get(r.order.id)?.gt(0) ? { note: [CLASE_CANCELADA_CON_ABONO, o.note].filter(Boolean).join(' · ') } : {}),
      ...(plazo.hoy ? { salida: o.salida ?? { ...salidaALaVista(plazo.hoy), ...(prepararA ? { prepararA } : {}) } } : {}),
    }
  })
}

/** Lo que lee `esperasDeSalida` de cada renglón. */
export const filaDeSalida = (venueId: string) => (r: Row) => ({
  id: r.id,
  venueId,
  orderId: r.order.id,
  salidaDeReservaId: r.salidaDeReservaId,
})

/** Los demás: los de salida sin entregar, con su nota de hoy. Sin ninguno, lo de siempre y sin una lectura más. */
async function yaPagados(venueId: string, rows: Row[], now: Date): Promise<InboxOrder[]> {
  const esperas = await esperasDeSalida(prisma, rows.filter(r => !DONE.includes(r.status)).map(filaDeSalida(venueId)))
  return rows.map(r => toInboxOrder(r, now, esperas.get(r.id)))
}

/** A8: «<createdAt ISO>_<id>» del último activo de la página: la siguiente sigue DESPUÉS de él (createdAt desc, id desc). */
export const toActiveCursor = (r: { createdAt: Date; id: string }): string => `${r.createdAt.toISOString()}_${r.id}`
export function fromActiveCursor(cursor: string): { createdAt: Date; id: string } {
  const m = ACTIVE_CURSOR_PATTERN.exec(cursor)
  const createdAt = m ? new Date(m[1]) : null
  if (!m || !createdAt || Number.isNaN(createdAt.getTime())) throw new BadRequestError('Cursor inválido', 'INVALID_CURSOR')
  return { createdAt, id: m[2] }
}

/** hz:be9ff982:D1 — un renglón de «pagados en espera»: el de la Bandeja, con hasta cuándo vale y si ya venció sin llegada (ISO). */
export type PagadoEnEspera = InboxOrder & { pickupDeadlineAt: string | null; noArrivalAt: string | null }

const SELECT_EN_ESPERA = { ...INBOX_SELECT, pickupDeadlineAt: true, noArrivalAt: true } satisfies Prisma.OnlineOrderSelect
const fechasDeEspera = (r: Pick<OnlineOrder, 'pickupDeadlineAt' | 'noArrivalAt'>) => ({
  pickupDeadlineAt: r.pickupDeadlineAt?.toISOString() ?? null,
  noArrivalAt: r.noArrivalAt?.toISOString() ?? null,
})

/**
 * A8 (P1-08): un pedido por su cuenta (`Order.id`) DENTRO del negocio, con la misma forma que la bandeja; `null` si no existe ahí.
 * Lo usa el MCP para atender un pedido conociendo su id, sin buscarlo dentro de una página de la bandeja.
 * hz:be9ff982:D1: con las dos fechas de `listPagadosEnEspera` sólo si hoy saldría ahí (la base las conserva ya resuelto); los demás, igual que siempre.
 */
export async function getInboxOrder(p: { venueId: string; orderId: string; now?: Date }): Promise<InboxOrder | PagadoEnEspera | null> {
  const row = await prisma.onlineOrder.findFirst({ where: { venueId: p.venueId, orderId: p.orderId }, select: SELECT_EN_ESPERA })
  if (!row) return null
  const comoSeVe = row.status === OnlineOrderStatus.PENDING_ACCEPTANCE ? porPagarDeHoy : yaPagados
  const [pedido] = await comoSeVe(p.venueId, [row], p.now ?? new Date())
  const espera = esperaLlegada(row) && row.charge?.status === OnlineOrderChargeStatus.CAPTURED
  return espera ? { ...pedido, ...fechasDeEspera(row) } : pedido
}

/**
 * hz:be9ff982:D1 — lo pagado con tarjeta que espera a que llegue la clienta, hasta que se resuelva (llega, se entrega o se devuelve). Es
 * del panel y del MCP: va aparte de `listInbox`, que también leen las cajas, y ellas no lo reciben. Primero el que vence antes; `total` y
 * `sinLlegada` (los que ya vencieron sin «Ya llegó») cuentan todos, no la página. El cursor es el de los activos, con `pickupDeadlineAt`.
 * Con `sinLlegada: true`, sólo ésos.
 */
export async function listPagadosEnEspera(p: { venueId: string; cursor?: string; sinLlegada?: boolean; now?: Date }) {
  const despuesDe = p.cursor ? fromActiveCursor(p.cursor) : null
  const where = {
    venueId: p.venueId,
    status: OnlineOrderStatus.AWAITING_ARRIVAL,
    // El de la salida de una clase usa el mismo estado: se cobró en caja y ya está en «Por entregar».
    salidaDeReservaId: null,
    charge: { is: { status: OnlineOrderChargeStatus.CAPTURED } },
    ...(p.sinLlegada ? { noArrivalAt: { not: null } } : {}),
  } satisfies Prisma.OnlineOrderWhereInput
  const [filas, cuantos] = await Promise.all([
    prisma.onlineOrder.findMany({
      where: {
        ...where,
        ...(despuesDe
          ? {
              OR: [{ pickupDeadlineAt: { gt: despuesDe.createdAt } }, { pickupDeadlineAt: despuesDe.createdAt, id: { gt: despuesDe.id } }],
            }
          : {}),
      },
      orderBy: [{ pickupDeadlineAt: 'asc' }, { id: 'asc' }],
      take: INBOX_PAGE_SIZE + 1,
      select: SELECT_EN_ESPERA,
    }),
    prisma.onlineOrder.count({ where, select: { _all: true, noArrivalAt: true } }),
  ])
  const now = p.now ?? new Date()
  const pagina = filas.slice(0, INBOX_PAGE_SIZE)
  const ultimo = filas.length > INBOX_PAGE_SIZE ? pagina[pagina.length - 1] : null
  return {
    orders: pagina.map((r): PagadoEnEspera => ({ ...toInboxOrder(r, now), ...fechasDeEspera(r) })),
    total: cuantos._all,
    sinLlegada: cuantos.noArrivalAt,
    nextCursor: ultimo?.pickupDeadlineAt ? toActiveCursor({ createdAt: ultimo.pickupDeadlineAt, id: ultimo.id }) : null,
  }
}

/**
 * Bandeja del restaurante: lo pendiente primero (el que vence antes arriba), lo activo y el historial de las últimas 24 h.
 * Los conteos son exactos (`groupBy` y `count`, también los cerrados del periodo, H10); las listas llevan topes leídos con
 * `tope + 1`: si recortan, `truncated` lo dice y queda un `logger.warn`. A8: los ACTIVOS (aceptados y listos, que no vencen solos)
 * siguen por llave estable con `activeCursor` ← `nextCursor`; sin cursor la respuesta es la de siempre.
 */
export async function listInbox(p: { venueId: string; filter?: InboxFilter; activeCursor?: string; now?: Date }) {
  const now = p.now ?? new Date()
  const after = p.activeCursor ? fromActiveCursor(p.activeCursor) : null
  const filter = p.filter ?? 'all'
  const dayAgo = new Date(now.getTime() - 24 * 3_600_000)
  // Los cerrados de las últimas 24 h: el mismo filtro para la lista y su conteo. El pagado «al llegar» puede cerrarse días después de
  // pedirse (hz:be9ff982:D1), así que también entra por la hora en que se cerró.
  const cerrados: Prisma.OnlineOrderWhereInput = {
    venueId: p.venueId,
    status: { in: DONE },
    createdAt: { gte: new Date(now.getTime() - CERRADOS_TARDE_MS) },
    OR: [{ createdAt: { gte: dayAgo } }, { pickupDeadlineAt: { not: null }, completedAt: { gte: dayAgo } }],
  }

  // Antes de leer, y en este orden (ninguna le cuesta la lista; cada una anuncia a SUS ganadores, ya fuera de transacción):
  // R2 cierra los pedidos cuya cuenta se canceló por otra vía (POS, panel), releyendo la cuenta bajo el candado de la orden (R12);
  // luego, opción 1 del founder (17-oct), se entrega solo lo de pagar al recoger que ya quedó pagado; y al final (tienda híbrida,
  // decisión 18) los folios pagados —también los cerrados que otro cobro terminó de saldar— pasan a «Por entregar».
  const warnSync = (que: string) => (error: unknown) => {
    logger.warn(`[OnlineOrdering] no se pudieron ${que} antes de la bandeja`, {
      venueId: p.venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  // R52: lo que se escribe bajo el candado de cada fila lee el reloj en ese momento, no la hora de la petición.
  const fija = p.now
  const reloj: Reloj = fija ? () => fija : () => new Date()
  await cerrarCanceladasReleyendo({ venueId: p.venueId }, reloj)
    .then(won => announceCancelledElsewhere(won, reloj()))
    .catch(warnSync('cerrar los pedidos de cuentas canceladas'))
  await syncOnlineOrdersOfPaidPickups(prisma, { venueId: p.venueId }, now)
    .then(won => announceCollectedAutomatically(won, now))
    .catch(warnSync('entregar los pedidos ya pagados'))
  await syncPaidFolios({ venueId: p.venueId }, reloj).catch(warnSync('pasar a «Por entregar» los folios pagados'))
  await syncPaidClosedFolios({ venueId: p.venueId }, reloj).catch(warnSync('revivir los folios cerrados ya saldados'))

  const wantPending = filter === 'pending' || filter === 'all'
  const wantActive = filter === 'active' || filter === 'all'
  const wantDone = filter === 'done' || filter === 'all'

  // H10: `tope + 1` para saber si sobró uno (exactamente el tope no es recorte).
  const [pendingRows, activeRows, doneRows, grouped, doneCount] = await Promise.all([
    wantPending
      ? prisma.onlineOrder.findMany({
          // Tienda híbrida (R40): un folio sin pagar no es «por aceptar»; la bandeja sólo muestra lo que espera a «Mi equipo».
          where: { venueId: p.venueId, status: { in: PENDING }, requiresAcceptance: true },
          orderBy: [{ acceptDeadlineAt: 'asc' }, { id: 'asc' }],
          take: INBOX_PAGE_SIZE + 1,
          select: INBOX_SELECT,
        })
      : Promise.resolve([] as Row[]),
    wantActive
      ? prisma.onlineOrder.findMany({
          where: {
            venueId: p.venueId,
            status: { in: ACTIVE },
            ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}),
          },
          // I-2: lo más nuevo primero (las apps ordenan en pantalla): si el tope recorta, nunca esconde lo recién aceptado.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: INBOX_PAGE_SIZE + 1,
          select: INBOX_SELECT,
        })
      : Promise.resolve([] as Row[]),
    wantDone
      ? prisma.onlineOrder.findMany({
          where: cerrados,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: DONE_PAGE_SIZE + 1,
          select: INBOX_SELECT,
        })
      : Promise.resolve([] as Row[]),
    prisma.onlineOrder.groupBy({
      by: ['status', 'requiresAcceptance'],
      where: { venueId: p.venueId, status: { in: [...PENDING, ...ACTIVE] } },
      _count: { _all: true },
    }),
    // H10 (R17): los cerrados del periodo también se cuentan, aunque la lista sólo muestre los últimos 50.
    prisma.onlineOrder.count({ where: cerrados }),
  ])

  const count = (statuses: OnlineOrderStatus[], teamOnly = false) =>
    grouped.filter(g => statuses.includes(g.status) && (!teamOnly || g.requiresAcceptance)).reduce((s, g) => s + g._count._all, 0)
  const counts = {
    pending: count(PENDING, true),
    active: count(ACTIVE),
    done: doneCount,
    // 1b: los activos por etapa, del mismo `groupBy` exacto (las pestañas del panel no cuentan sobre una lista con tope).
    accepted: count([OnlineOrderStatus.ACCEPTED]),
    ready: count([OnlineOrderStatus.READY]),
    // Tienda híbrida (R40): los aceptados de «Mi equipo» (sin folios), lo que muestra la pestaña «En preparación».
    acceptedTeam: count([OnlineOrderStatus.ACCEPTED], true),
  }
  const truncated = pendingRows.length > INBOX_PAGE_SIZE || activeRows.length > INBOX_PAGE_SIZE || doneRows.length > DONE_PAGE_SIZE
  const pending = pendingRows.slice(0, INBOX_PAGE_SIZE)
  const active = activeRows.slice(0, INBOX_PAGE_SIZE)
  const done = doneRows.slice(0, DONE_PAGE_SIZE)
  if (truncated) {
    logger.warn('[OnlineOrdering] la bandeja se recortó por un tope (los activos siguen con nextCursor)', {
      venueId: p.venueId,
      counts,
      topes: { porAceptar: INBOX_PAGE_SIZE, activos: INBOX_PAGE_SIZE, cerrados: DONE_PAGE_SIZE },
    })
  }

  return {
    serverTime: now.toISOString(),
    counts,
    orders: await yaPagados(p.venueId, [...pending, ...active, ...done], now),
    truncated,
    /** A8: si quedaron activos fuera, pásalo como `cursor` (con `status=active`) para la siguiente página; si no, `null`. */
    nextCursor: activeRows.length > INBOX_PAGE_SIZE ? toActiveCursor(active[active.length - 1]) : null,
  }
}
