// src/services/online-ordering/card/estadoPublico.ts
/**
 * D661: lo que la CLIENTA ve de su pedido, de su tarjeta y de su devolución, en UNA sola definición para el seguimiento público
 * (`order.service.ts`) y para «Mi cuenta» (`customerPortal.public.service.ts`, Ruling 55). Módulo puro: sin base ni efectos (así «Mi cuenta» no carga el
 * servicio de pedidos para leerlo).
 */
import {
  OnlineOrderCardRefundStatus,
  OnlineOrderChargeStatus,
  PaymentMethod,
  type OnlineOrder,
  type OnlineOrderStatus,
  type Prisma,
} from '@prisma/client'
import { esperaLlegada } from '../alLlegar/visibilidad'
import { haciaAfuera } from '../constants'

/**
 * Fase 2: lo que el comensal ve de su tarjeta. `CONFIRMING` = cobrando al aceptar. S4 (Codex plan r1 #3): `RELEASING` = la liberación
 * aún no termina (puede fallar o resultar cobrada a mano): nunca se dice «liberada» antes de tiempo.
 */
export type PublicCardStatus = 'AUTHORIZED' | 'CONFIRMING' | 'CAPTURED' | 'RELEASING' | 'RELEASED'
export const PUBLIC_CARD_STATUS: Partial<Record<OnlineOrderChargeStatus, PublicCardStatus>> = {
  AUTHORIZED: 'AUTHORIZED',
  CAPTURING: 'CONFIRMING',
  CAPTURED: 'CAPTURED',
  RELEASING: 'RELEASING',
  RELEASED: 'RELEASED',
}

/**
 * hz:be9ff982:D1: el pedido que ya pagó con tarjeta y se prepara cuando ella llegue. `pagado`: Stripe ya cobró (mientras lo confirma es
 * `false`, con `cardStatus: 'CONFIRMING'`). `valeHasta`: ISO de hasta cuándo puede llegar. `vencido`: esa hora ya pasó.
 */
export type AlLlegarPublico = { pagado: boolean; valeHasta: string; vencido: boolean }

type EnEspera = Pick<OnlineOrder, 'status' | 'salidaDeReservaId' | 'pickupDeadlineAt'> & {
  charge: { status: OnlineOrderChargeStatus } | null
}
export const ESTADO_PUBLICO_SELECT = {
  status: true,
  salidaDeReservaId: true,
  pickupDeadlineAt: true,
  charge: { select: { status: true } },
} satisfies Prisma.OnlineOrderSelect

/**
 * hz:be9ff982:D1: el estado de un pedido como le sale a la clienta, en TODA respuesta que lo diga: el interno (`AWAITING_ARRIVAL`) nunca sale
 * crudo. El de la salida de una clase usa el mismo estado, ya se cobró en caja y no trae `alLlegar`.
 */
export function estadoPublicoDeAlLlegar(o: EnEspera, ahora: Date): { status: OnlineOrderStatus; alLlegar?: AlLlegarPublico } {
  const status = haciaAfuera(o.status)
  if (!esperaLlegada(o) || !o.pickupDeadlineAt) return { status }
  return {
    status,
    alLlegar: {
      pagado: o.charge?.status === OnlineOrderChargeStatus.CAPTURED,
      valeHasta: o.pickupDeadlineAt.toISOString(),
      vencido: o.pickupDeadlineAt.getTime() <= ahora.getTime(),
    },
  }
}

/**
 * ¿`enEspera` («ya está pagado y todavía no se prepara») dice lo mismo que `alLlegar`? Sin cobrar, vencido o con su devolución en camino o
 * hecha, no: ahí decide `alLlegar`. Al que no lo trae (el de salida) no le cambia nada.
 */
export const sigueEnEspera = (alLlegar: AlLlegarPublico | undefined, o?: Pick<OnlineOrder, 'refundRequestedAt' | 'refundedAt'>): boolean =>
  !alLlegar || (alLlegar.pagado && !alLlegar.vencido && !o?.refundRequestedAt && !o?.refundedAt)

/**
 * D661 (Task 4): lo que la clienta ve de su devolución. `PENDING` = en camino; `DONE` = hecha; `REVERSED` = el banco la regresó y
 * el negocio todavía se la debe. `medio`: por dónde le llegó (o le llegará) el dinero.
 */
export type DevolucionPublica = {
  status: 'PENDING' | 'DONE' | 'REVERSED'
  medio: 'TARJETA' | 'SALDO' | 'EFECTIVO' | 'TRANSFERENCIA'
}
const DEVOLUCION_PUBLICA: Partial<Record<OnlineOrderCardRefundStatus, DevolucionPublica['status']>> = {
  REQUESTED: 'PENDING',
  SENDING: 'PENDING',
  PENDING: 'PENDING',
  SUCCEEDED: 'DONE', // Stripe ya la devolvió; sólo falta su renglón del libro
  RECORDED: 'DONE',
  RESOLVED: 'DONE',
  REVERSED: 'REVERSED',
}
type FilaDeDevolucion = { status: OnlineOrderCardRefundStatus; reversal?: { resolvedMethod: PaymentMethod | null } | null }
/**
 * El medio que la fila REGISTRÓ, nunca deducido de `toStoreCredit`: un `RESOLVED` con reversa dice cómo la pagó el negocio (efectivo
 * o transferencia); uno sin reversa nació a saldo a favor (el único `RESOLVED` que no pasa por la reversa, Task 6). Las demás son a la
 * tarjeta (una de saldo nace `RESOLVED`).
 */
const medioDe = (f: FilaDeDevolucion): DevolucionPublica['medio'] =>
  f.status !== OnlineOrderCardRefundStatus.RESOLVED
    ? 'TARJETA'
    : f.reversal?.resolvedMethod === PaymentMethod.CASH
      ? 'EFECTIVO'
      : f.reversal?.resolvedMethod === PaymentMethod.BANK_TRANSFER
        ? 'TRANSFERENCIA'
        : 'SALDO'
/** Con varias filas (de la más reciente a la más vieja): una en camino gana; si no, una revertida (se debe); si no, una hecha. */
export function devolucionPublica(filas: FilaDeDevolucion[]): DevolucionPublica | undefined {
  for (const status of ['PENDING', 'REVERSED', 'DONE'] as const) {
    const f = filas.find(x => DEVOLUCION_PUBLICA[x.status] === status)
    if (f) return { status, medio: medioDe(f) }
  }
  return undefined
}

/** D661 (Task 4): las devoluciones que movieron (o mueven) dinero, de la más reciente a la más vieja; una real trae una o dos. */
export const DEVOLUCIONES_PUBLICAS = {
  where: { status: { notIn: [OnlineOrderCardRefundStatus.FAILED, OnlineOrderCardRefundStatus.CANCELED] } },
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  take: 10,
  select: { status: true, reversal: { select: { resolvedMethod: true } } },
} satisfies Prisma.OnlineOrderCharge$cardRefundsArgs
