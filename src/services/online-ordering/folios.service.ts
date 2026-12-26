import { OnlineOrderChargeStatus, OnlineOrderPaymentMode, OnlineOrderStatus, OrderStatus, PaymentStatus, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { bloquearDescuentosEnOrdenEnTx } from '@/services/dashboard/discountEngine.service'
import { alQuedarPagadaEnTx } from '@/services/creditPacks/entregaDelFolio'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { bloquearDescuentoDelCupon, canjearCuponEnTx } from '@/services/shared/cuponDeLaVenta'
import { debeMarcarCocina } from '@/services/kds/kitchenDisplayStations'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { CUENTA_SALDADA, FOLIO_CERRADO, revivirFolioSaldadoEnTx } from '@/services/shared/cuentaCancelada'
import { instanteUtcSql, seAcaboElDiaDelNegocioDeSql } from '@/services/shared/pagadaPeroAbierta'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { BadRequestError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import { announceCancelledElsewhere, cerrarCanceladasReleyendo } from './cancelledOrderSync'
import { releaseCharge } from './card/release.service'
import {
  D661_CAJA_LIST_CAP,
  EXPIRY_BATCH_SIZE,
  INBOX_PAGE_SIZE,
  OPEN_ORDER_STATUSES,
  PROXIMA_SALIDA_VENCIDA_MS,
  SYNC_BATCH_SIZE,
  TO_PAY_FAST_POLL_SECONDS,
  TO_PAY_SLOW_POLL_SECONDS,
  VENTANA_DE_CERRADOS_MS,
  apartadosNadieWhere,
  borradoresNadieWhere,
  foliosPorPagarWhere,
} from './constants'
// hz:433063d4:D18: el estado de un folio pagado vive en `constants` (lo usan también la reapertura del cobro y la aceptación).
export { estadoDeFolioPagado } from './constants'
// Ciclo a propósito: `inbox.service` usa las sincronizaciones de aquí y esta lista usa su forma; todo se usa al llamar, nunca al cargar.
import { INBOX_SELECT, filaDeSalida, fromActiveCursor, porPagarDeHoy, toActiveCursor, toInboxOrder, type InboxOrder } from './inbox.service'
import {
  GUARDADO_EN_LISTA_SELECT,
  PAGADO_EN_LISTA_SELECT,
  alLlegarParaCaja,
  buscarGuardadoWhere,
  buscarPagadoWhere,
  enOrdenDeLlegada,
  guardadosEnListaWhere,
  guardadosParaCaja,
  pagadoVivoEnListaWhere,
  pagadosEnListaWhere,
  type FilaDeGuardado,
  type FilaDePagado,
  type RenglonAlLlegar,
} from './alLlegar/listaDeLaCaja'
import { guardadoVivoWhere } from './alLlegar/vivo'
import { getSettings } from './settings.service'
import { notifyOrderEvent } from './notifications.service'
import { claimOnlineOrderPrint, comandasPorImprimirWhere, salidasDeLaCajaWhere } from './printClaim.service'
import { esperasDeSalida } from './salida/tocaPreparar'
import {
  announceAccepted,
  bitacoraDeAceptar,
  casTransitionInTx,
  pinYBitacoraEnTx,
  prepMinutes,
  settled,
  type CasResult,
  type TransitionResult,
} from './transitions.service'
import type { AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { emitOnlineOrderUpdated } from './traySocket'
import type { ReadCandidates, Reloj } from './types'

/**
 * R18: `CUENTA_SALDADA` (en `cuentaCancelada.ts`, con el paso que revive un folio cerrado, y su `FOLIO_CERRADO`) = la cuenta de un folio
 * está SALDADA (`FOLIO_PAID_STATUSES`, el espejo de `esVentaCerrada`) y viva. R5: NO excluye las cuentas con un `Payment` `REFUND`
 * (el `PAID_ORDER` de `paidPickupSync` sí): un reembolso real deja la cuenta PAID, y un folio pagado y reembolsado tiene que salir de
 * «Por pagar» igual (decisión 18: lo saca una persona). Un abono parcial no entra: espera el resto.
 */
const CUENTA_VIVA: Prisma.OrderWhereInput = { status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] } }

/** R13 (S9 v5): páginas de `SYNC_BATCH_SIZE` que `syncPaidClosedFolios` lee por pasada, con su cursor por `id`. */
const PAGINAS_DE_CERRADOS = 10

/** Shake al salir (hz:a5bfc2b4:D1): cuántos pedidos de salida (esperando, o soltados sin papel) lee de una vez la lista de la caja. */
const TOPE_DE_SALIDAS = 200

/**
 * Decisión 18: el ÚNICO paso de pagado a «Por entregar». Bajo el candado de la orden (`casTransitionInTx`, `kind: 'ACCEPT'`): CAS
 * `PENDING_ACCEPTANCE → ACCEPTED` con su hora estimada y la cuenta `PENDING → CONFIRMED` (nunca reabre una cerrada; así una cuenta
 * pagada que siguió en PENDING no queda escondida). Un folio sin pagar da `PAYMENT_REQUIRED` (la puerta de T2).
 * La marca de cocina va en la escritura de la cuenta; si la cuenta ya estaba cerrada por el cobro (la TPV la deja COMPLETED), va
 * aparte, mientras no esté cancelada. Nunca duplica: el armado sólo toma renglones sin comanda (`kitchenTicketAuthoring`).
 * `requiresAcceptance` se lee antes del candado a propósito: nunca cambia (P1).
 * Shake al salir (hz:a5bfc2b4:D1): uno de salida puede quedar esperando su hora; repetir este paso lo suelta (`yaMismo`, sin esperarla).
 */
export async function prepararFolioPagadoEnTx(
  tx: TxConReintento,
  a: { venueId: string; orderId: string; marcarCocina: boolean; minutes: number; now?: Date; reloj?: Reloj; yaMismo?: true },
): Promise<CasResult | { r: 'NOT_FOLIO' }> {
  const pedido = await tx.onlineOrder.findFirst({
    where: { orderId: a.orderId, venueId: a.venueId },
    select: { requiresAcceptance: true },
  })
  if (!pedido) return { r: 'NOT_FOUND' }
  if (pedido.requiresAcceptance !== false) return { r: 'NOT_FOLIO' }

  const r = await casTransitionInTx(tx, {
    kind: 'ACCEPT',
    venueId: a.venueId,
    orderId: a.orderId,
    now: a.now,
    reloj: a.reloj, // R52: se lee bajo el candado
    onlineData: now => ({ acceptedAt: now, estimatedReadyAt: new Date(now.getTime() + a.minutes * 60_000) }),
    orderExtra: now => (a.marcarCocina ? { kitchenPendingAt: now } : {}),
    yaMismo: a.yaMismo,
  })
  const sinPreparar = r.r === 'OK' && r.onlineStatus !== OnlineOrderStatus.ACCEPTED
  if (r.r === 'OK' && a.marcarCocina && !r.orderWritten && !sinPreparar) {
    await tx.order.updateMany({
      where: { id: a.orderId, venueId: a.venueId, status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] } },
      data: { kitchenPendingAt: r.now },
    })
  }
  // hz:433063d4:D18: un folio sólo de paquetes queda «Entregado» y sin marca de cocina (no hay comanda que armar ni que el barrido
  // retome): se quita la que la escritura de arriba pudo poner. Uno de salida que espera su hora o que se devolvió, igual: la suya la
  // puso el cobro.
  if (sinPreparar) {
    await tx.order.updateMany({
      where: { id: a.orderId, venueId: a.venueId, kitchenPendingAt: { not: null } },
      data: { kitchenPendingAt: null },
    })
  }
  return r
}

/** S11: lo que dejó el cierre de un folio en $0 (para lo de después del commit). */
export type CierreEnCero = { cerrado: false } | { cerrado: true; postingId: string | null; cas: CasResult | { r: 'NOT_FOLIO' } }

/** S11: lo que el cierre en $0 necesita y se lee FUERA de la transacción (la marca de cocina nunca lanza). */
export async function prepararCierreEnCero(venueId: string): Promise<{ marcarCocina: boolean; minutes: number }> {
  return { marcarCocina: await debeMarcarCocina(venueId), minutes: await prepMinutes(venueId) }
}

/**
 * S11 (P2-4, E5): un folio que un beneficio dejó en $0 se cierra pagado SIN cobro en la transacción de quien lo decide: la que crea el
 * folio en «Nadie», o la que lo acepta en «Mi equipo» (otra transacción, R6). No pasa por caja ni abre un cobro de $0.
 * - CAS de la cuenta: `total = 0` y por pagar ⇒ `PAID`, `COMPLETED`, `completedAt` y la marca de cocina con la hora AL ESCRIBIR (R52),
 *   sin `loyaltyEligibleAt`: un folio de $0 no suma sello ni puntos.
 * - El vale de inventario (`createSalePostingInTx`) y sus sobres (R8); el vale se aplica después del commit y su barrido lo retoma.
 * - El cupón, si lo trae, se canjea aquí (nadie cobra, así que `finalizeCouponsForOrder` no lo vería): asesor → su fila `Discount` →
 *   el canje (rango 6b). Al crear, la cadena ya los tomó y volver a pedirlos no espera; al aceptar, se toman en este orden.
 * - Bitácora en la misma transacción y, en «Nadie», a «Por entregar» por el único paso (`prepararFolioPagadoEnTx`).
 */
export async function cerrarFolioEnCeroEnTx(
  tx: TxConReintento,
  a: { venueId: string; orderId: string; marcarCocina: boolean; minutes: number; reloj?: Reloj },
): Promise<CierreEnCero> {
  const ahora = (a.reloj ?? (() => new Date()))()
  const cerrada = await tx.order.updateMany({
    where: {
      id: a.orderId,
      venueId: a.venueId,
      total: 0,
      paymentStatus: PaymentStatus.PENDING,
      status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] },
    },
    data: {
      paymentStatus: PaymentStatus.PAID,
      status: OrderStatus.COMPLETED,
      completedAt: ahora,
      ...(a.marcarCocina ? { kitchenPendingAt: ahora } : {}),
      remainingBalance: 0,
    },
  })
  if (cerrada.count !== 1) return { cerrado: false }

  const cuenta = await tx.order.findFirst({
    where: { id: a.orderId, venueId: a.venueId },
    select: { customerId: true, orderNumber: true, items: { include: { modifiers: { include: { modifier: true } } } } },
  })
  const posting = await createSalePostingInTx(tx, {
    venueId: a.venueId,
    orderId: a.orderId,
    items: (cuenta?.items ?? []) as never,
    staffId: null,
  })
  // R8 (tarjetas de regalo): como cada vale de una venta saldada (la tienda hoy no vende tarjetas: no encuentra sobres).
  await alQuedarPagadaEnTx(tx, { venueId: a.venueId, orderId: a.orderId, staffId: null, items: cuenta?.items ?? [] })
  const cupon = await tx.orderDiscount.findFirst({
    where: { orderId: a.orderId, couponCodeId: { not: null } },
    select: { couponCodeId: true, amount: true, couponCode: { select: { discountId: true } } },
    orderBy: { id: 'asc' },
  })
  if (cupon?.couponCodeId && cupon.couponCode) {
    const discountId = cupon.couponCode.discountId
    await bloquearDescuentoDelCupon(tx, discountId)
    await bloquearDescuentosEnOrdenEnTx(tx, a.venueId, [discountId])
    await canjearCuponEnTx(tx, {
      orderId: a.orderId,
      couponCodeId: cupon.couponCodeId,
      discountId,
      customerId: cuenta?.customerId ?? null,
      amountSaved: cupon.amount,
    })
  }
  await tx.activityLog.create({
    data: {
      venueId: a.venueId,
      action: 'ONLINE_ORDER_CLOSED_AT_ZERO',
      entity: 'Order',
      entityId: a.orderId,
      data: { orderNumber: cuenta?.orderNumber ?? null, postingId: posting?.id ?? null, couponCodeId: cupon?.couponCodeId ?? null },
    },
  })
  // La cuenta ya va pagada: la cocina no se marca otra vez aquí (ya quedó en la escritura de arriba).
  const cas = await prepararFolioPagadoEnTx(tx, {
    venueId: a.venueId,
    orderId: a.orderId,
    marcarCocina: false,
    minutes: a.minutes,
    reloj: a.reloj,
  })
  return { cerrado: true, postingId: posting?.id ?? null, cas }
}

/** S11: lo de después del commit de un cierre en $0: el vale de inventario y, si pasó a «Por entregar», sus avisos y su comanda. */
export function trasCerrarFolioEnCero(
  i: { venueId: string; orderId: string; staffId: string | null; marcarCocina: boolean; minutes: number },
  c: CierreEnCero,
): void {
  if (!c.cerrado) return
  if (c.postingId) {
    const postingId = c.postingId
    void applySalePosting(postingId, i.staffId).catch(error =>
      logger.error('[OnlineOrdering] no se pudo aplicar el vale de inventario de un folio en $0 (lo retoma su barrido)', {
        postingId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  if (c.cas.r !== 'OK') return
  announceAccepted({ venueId: i.venueId, orderId: i.orderId, staffId: i.staffId, minutes: i.minutes, marcarCocina: false }, c.cas)
  if (i.marcarCocina && c.cas.onlineStatus === OnlineOrderStatus.ACCEPTED) void armarComandasTrasCommit(i.venueId, i.orderId, 'ROUND')
}

/** `prepararFolioPagadoEnTx` en su transacción y, tras el commit, los avisos de una aceptación y el armado de la comanda. */
export async function prepararFolioPagado(i: {
  venueId: string
  orderId: string
  staffId: string | null
  estimatedMinutes?: number
  now?: Date
  /** R52: el reloj de la pasada que lo llama; se lee bajo el candado. */
  reloj?: Reloj
  /** Permisos 4e-1 (hz:1c2e2347:D7): el PIN de un gerente atado a ESTE folio y a «Aceptar» o a «Preparar ya»; nunca las pasadas. */
  autorizacion?: AutorizacionAtada
  /** Shake al salir (hz:a5bfc2b4:D1): «prepararlo ya», sin esperar su hora. */
  yaMismo?: true
}): Promise<TransitionResult> {
  const minutes = await prepMinutes(i.venueId, i.estimatedMinutes)
  const marcarCocina = await debeMarcarCocina(i.venueId, { orderId: i.orderId }) // nunca lanza
  const r = await withDeadlockRetry(
    async tx => {
      const cas = await prepararFolioPagadoEnTx(tx, {
        venueId: i.venueId,
        orderId: i.orderId,
        marcarCocina,
        minutes,
        now: i.now,
        reloj: i.reloj,
        yaMismo: i.yaMismo,
      })
      // Permisos 4e-1 (hz:1c2e2347:D7): sólo si ESTA transacción lo pasó a «Por entregar»; si el PIN no sirve, lanza y no queda nada.
      if (cas.r === 'OK') {
        const { action, data } = bitacoraDeAceptar(cas, minutes, i.yaMismo)
        await pinYBitacoraEnTx(tx, i, action, cas, data)
      }
      return cas
    },
    { etiqueta: 'prepararFolioPagado', ...ORDER_LOCK_WAIT_BUDGET },
  )
  if (r.r === 'NOT_FOLIO') return { outcome: 'NOT_FOUND' }
  if (r.r !== 'OK') {
    if (r.r === 'STALE' && r.cancelledElsewhere) announceCancelledElsewhere(r.cancelledElsewhere, r.now)
    return settled(r)
  }
  // D661 (3A, fix 1): un apartado de tarjeta cuya cuenta se pagó por otro camino se aceptó soltando su tarjeta (RELEASING en la misma
  // transacción): aquí la liberación de siempre con el banco. 3B: sin esperarla, porque esto corre dentro de las lecturas de la caja
  // y de la bandeja; nunca lanza y, si Stripe no contesta, el conciliador libera todo RELEASING.
  if (r.releaseChargeId) void releaseCharge(r.releaseChargeId)
  // Con OK la cuenta quedó marcada (en su escritura o aparte): se arma aquí, también cuando la cuenta no se escribió.
  const result = announceAccepted(
    {
      venueId: i.venueId,
      orderId: i.orderId,
      staffId: i.staffId,
      minutes,
      marcarCocina: false,
      bitacoraEnTx: i.autorizacion?.requerido,
      yaMismo: i.yaMismo,
    },
    r,
  )
  if (marcarCocina && r.onlineStatus === OnlineOrderStatus.ACCEPTED) void armarComandasTrasCommit(i.venueId, i.orderId, 'ROUND')
  return result
}

/**
 * Decisión 18: todo folio por pagar cuya cuenta ya quedó saldada —por cualquier camino: la TPV, el POS, el panel, «Liquidar saldo»,
 * o pagado y reembolsado— pasa a «Por entregar». Lectura con tope (lo que sobre lo toma la siguiente pasada) y una transacción por
 * fila (`prepararFolioPagado`), que relee bajo el candado. Compite con el «aceptar» del aparato por el mismo CAS: gana uno.
 * R52: `acceptedAt` lee `reloj` bajo el candado de cada fila, nunca la hora con la que empezó la pasada.
 */
export async function syncPaidFolios(
  scope: { venueId?: string; orderId?: string },
  reloj: Reloj,
  readCandidates: ReadCandidates = read => read(),
): Promise<number> {
  const rows = await readCandidates(() =>
    prisma.onlineOrder.findMany({
      where: {
        ...(scope.venueId !== undefined ? { venueId: scope.venueId } : {}),
        ...(scope.orderId !== undefined ? { orderId: scope.orderId } : {}),
        requiresAcceptance: false,
        status: OnlineOrderStatus.PENDING_ACCEPTANCE,
        order: CUENTA_SALDADA,
      },
      select: { orderId: true, venueId: true },
      orderBy: { id: 'asc' },
      take: SYNC_BATCH_SIZE,
    }),
  )
  let won = 0
  for (const row of rows) {
    try {
      const r = await prepararFolioPagado({ venueId: row.venueId, orderId: row.orderId, staffId: null, reloj })
      if (r.outcome === 'OK') won += 1
    } catch (error) {
      logger.error('[OnlineOrdering] no se pudo pasar a «Por entregar» un folio ya pagado (la pasada sigue)', {
        orderId: row.orderId,
        venueId: row.venueId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (won > 0) logger.info('[OnlineOrdering] folios pagados pasados a «Por entregar»', { ...scope, count: won })
  return won
}

/** hz:1c2e2347:D5: ¿la cuenta de este pedido ya está pagada? Para imprimir su comanda basta entonces con poder cobrar. */
export async function cuentaPagadaDelPedido(venueId: string, orderId: string): Promise<boolean> {
  return (await prisma.onlineOrder.count({ where: { venueId, orderId, order: CUENTA_SALDADA } })) > 0
}

/**
 * hz:1c2e2347:D5: «yo imprimo la comanda». Si la caja acaba de cobrar un folio y su «aceptar» no pasó (sin red, o un puesto sin
 * «orders:update»), el folio pagado sigue «por aceptar» hasta la siguiente pasada y el reclamo lo negaría: no saldría el papel. Aquí
 * corren las dos pasadas de la bandeja sólo para este pedido (la de folios por aceptar y la de folios cerrados que el cobro saldó tarde,
 * p. ej. el que venció mientras la tarjeta cobraba; Codex r2 P1) y luego reclama. Si una pasada falla, se reclama igual.
 */
export async function reclamarComanda(
  venueId: string,
  orderId: string,
  deviceId: string,
  now: Date = new Date(),
  marcaRepetida = false,
): Promise<{ claimed: boolean; posibleRepetida?: true }> {
  const aviso = (error: unknown) =>
    logger.warn('[OnlineOrdering] no se pudo pasar a «Por entregar» el folio pagado antes de su comanda', {
      venueId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    })
  await syncPaidFolios({ venueId, orderId }, () => new Date()).catch(aviso)
  await syncPaidClosedFolios({ venueId, orderId }, () => new Date()).catch(aviso)
  return claimOnlineOrderPrint(venueId, orderId, deviceId, now, marcaRepetida)
}

/**
 * Tabla 7b, regla 2: un abono tardío reabre la cuenta de un folio cerrado y el folio sigue cerrado; cuando OTRO cobro la salda (desde
 * las cuentas abiertas, que no pasa por `conciliarPedidoEnLinea`), esta pasada lo revive a «Por entregar» (`ACCEPTED`), nunca a
 * «Entregado». Una transacción por fila, bajo el candado de la orden, y un CAS que repite el estado leído y la cuenta saldada. No
 * marca la cocina (decisión 19: la comanda, si sale, es del cobro que saldó) ni toca la cuenta, salvo con la regla C (founder, 10-nov):
 * si la caja lo cobró ANTES de que se cerrara (`cobradoAntesDeCerrar`) y hay pantalla, el revivir marca la cocina en su transacción y
 * aquí se arma `ROUND` después del commit (si falla, el barrido de comandas lo retoma por la marca).
 * R52 (Codex f1 r4): `acceptedAt` es el reloj leído BAJO el candado. Con la hora de la pasada, una pasada de las 03:59:50 que revive a
 * las 04:00:10 un folio saldado a las 04:00:05 lo fechaba «ayer», y el fin del día lo sacaba de «Por entregar» en la siguiente.
 * Shake al salir (hz:a5bfc2b4:D1): el de salida que nadie ha soltado sólo regresa a la fila, y aquí mismo lo toma «aceptar».
 */
export async function syncPaidClosedFolios(
  scope: { venueId?: string; orderId?: string },
  reloj: Reloj,
  readCandidates: ReadCandidates = read => read(),
): Promise<number> {
  const desde = new Date(reloj().getTime() - VENTANA_DE_CERRADOS_MS)
  let won = 0
  let leidos = 0
  // R13 (S9 v5): por páginas, con el cursor DENTRO de la pasada (`id > último`, el patrón R50 del trabajo): una fila que nunca revive
  // (su orden ya no es del negocio, un CAS que siempre pierde) no tapa a las que siguen. Tope: 10 páginas de 100 por pasada.
  let despues: string | null = null
  for (let pagina = 0; pagina < PAGINAS_DE_CERRADOS; pagina++) {
    const after: string | null = despues
    const rows: Array<{ id: string; orderId: string; venueId: string; status: OnlineOrderStatus; order: { orderNumber: string } }> =
      await readCandidates(() =>
        prisma.onlineOrder.findMany({
          where: {
            ...(scope.venueId !== undefined ? { venueId: scope.venueId } : {}),
            ...(scope.orderId !== undefined ? { orderId: scope.orderId } : {}),
            requiresAcceptance: false,
            status: { in: FOLIO_CERRADO },
            updatedAt: { gte: desde },
            order: CUENTA_SALDADA,
            ...(after ? { id: { gt: after } } : {}),
          },
          select: { id: true, orderId: true, venueId: true, status: true, order: { select: { orderNumber: true } } },
          orderBy: { id: 'asc' },
          take: SYNC_BATCH_SIZE,
        }),
      )
    leidos += rows.length
    for (const row of rows) {
      try {
        const marcarCocina = await debeMarcarCocina(row.venueId, { orderId: row.orderId }) // fuera de la transacción; nunca lanza
        const revivido = await prisma.$transaction(async tx => {
          if (!(await lockExistingOrderForPayment(tx, { venueId: row.venueId, orderId: row.orderId }))) return null
          const ahora = reloj() // R52: ya con el candado
          // S9 v5: el paso compartido relee el folio y hace el CAS; no avisa (el aviso es de la nota del cobro). Regla C: marca la cocina.
          return revivirFolioSaldadoEnTx(tx, { venueId: row.venueId, orderId: row.orderId, ahora, marcarCocina })
        }, ORDER_LOCK_WAIT_BUDGET)
        if (!revivido) continue
        const acceptedAt = revivido.acceptedAt
        if (revivido.cocina) void armarComandasTrasCommit(row.venueId, row.orderId, 'ROUND')
        won += 1
        const porAceptar = revivido.estado === OnlineOrderStatus.PENDING_ACCEPTANCE
        void logAction({
          staffId: null,
          venueId: row.venueId,
          action: porAceptar ? 'ONLINE_ORDER_REOPENED' : 'ONLINE_ORDER_ACCEPTED',
          entity: 'OnlineOrder',
          entityId: row.id,
          data: { orderNumber: row.order.orderNumber, automatic: true, from: row.status },
        })
        if (porAceptar) {
          await syncPaidFolios({ venueId: row.venueId, orderId: row.orderId }, reloj) // lo que se publica es de «aceptar»
          continue
        }
        // hz:433063d4:D18: un folio sólo de paquetes revive «Entregado» y no avisa «Aceptado» (nada que preparar); el demás, como hoy.
        emitOnlineOrderUpdated({
          venueId: row.venueId,
          orderId: row.orderId,
          orderNumber: row.order.orderNumber,
          onlineStatus: revivido.estado,
          now: acceptedAt,
        })
        if (revivido.estado !== OnlineOrderStatus.COMPLETED) void notifyOrderEvent(row.orderId, 'ACCEPTED')
      } catch (error) {
        logger.error('[OnlineOrdering] no se pudo pasar a «Por entregar» un folio cerrado ya saldado (la pasada sigue)', {
          onlineOrderId: row.id,
          venueId: row.venueId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (rows.length < SYNC_BATCH_SIZE) break
    despues = rows[rows.length - 1].id
  }
  if (leidos > won) {
    logger.warn('[OnlineOrdering] folios cerrados y saldados que no revivieron en esta pasada (carrera o fila sin candado)', {
      ...scope,
      leidos,
      sinRevivir: leidos - won,
    })
  }
  if (won > 0) logger.info('[OnlineOrdering] folios cerrados que otro cobro saldó, abiertos otra vez', { ...scope, count: won })
  return won
}

/**
 * Decisión 18, T9b: «Por entregar» sale de la lista sólo con «Entregado» de una persona o, aquí, al terminar el día del negocio
 * (corte de las 04:00 en la zona del negocio, la regla de `seAcaboElDiaDelNegocioDeSql`). El día se cuenta desde `acceptedAt`: el
 * folio que el dinero tardío pasó a la lista hoy (aunque se creó ayer) sale hasta el cierre de hoy. Sólo escribe `OnlineOrder`
 * (estado y `completedAt`): ni la cuenta, ni el dinero, ni la cocina; por eso no necesita el candado de la orden y basta el CAS por
 * fila sobre el estado, el `acceptedAt` (un folio revivido hoy no sale por un día viejo) y la cuenta viva (una cancelación no termina «Entregado»), con `requiresAcceptance:false` (si una persona lo entregó antes, el CAS pierde y no cuenta).
 * Lectura con tope (lo que sobre lo toma la siguiente pasada) y una escritura por fila; anuncia después, con actor de sistema.
 * R52: el día se decide con el reloj leído al hacer ESTA lectura (no con la hora de la pasada), y nunca se cierra un folio que entró
 * a la lista después de ese instante (`acceptedAt <= ahora`; la regla del día ya lo excluye salvo que la hora local retroceda en el
 * corte). El CAS repite `acceptedAt`, así la decisión vale hasta la escritura (el reloj sólo avanza), y `completedAt` es la hora de
 * la escritura.
 * D661 (Task 4): un pedido con tarjeta de «Nadie» (`CARD_ONLINE`) no se entregó: queda «No lo recogió» (`COMPLETED` +
 * `notPickedUpAt`). Con la devolución reservada o hecha no se toca (lo excluye la lectura y lo repite el CAS: una reserva que gane
 * entre la lectura y la escritura hace perder el CAS). Su bitácora `ONLINE_ORDER_NOT_PICKED_UP` va en la MISMA transacción que el
 * CAS: si el proceso muere entre los dos no queda ninguno y la siguiente pasada lo cierra con su única fila. Un folio pagado en caja
 * sigue como hoy. Ruling 24: «No lo recogió» sólo si se cobró EN LÍNEA (su cargo `CAPTURED`, también repetido en el CAS); uno cuyo
 * dinero entró por otro camino (la tarjeta se soltó al pasar a «Por entregar», arreglo 1 de 3A) se cierra como un folio de caja.
 */
export async function cerrarFoliosDelDiaTerminado(
  scope: { venueId?: string },
  reloj: Reloj,
  readCandidates: ReadCandidates = read => read(),
): Promise<number> {
  const rows = await readCandidates(() => {
    const ahora = reloj() // R52: el día se decide al leer, también en cada reintento de la lectura
    return prisma.$queryRaw<
      Array<{
        id: string
        orderId: string
        venueId: string
        status: OnlineOrderStatus
        paymentMode: OnlineOrderPaymentMode
        chargeStatus: OnlineOrderChargeStatus | null
        acceptedAt: Date
        orderNumber: string
      }>
    >`
      SELECT oo.id, oo."orderId", oo."venueId", oo.status::text AS status, oo."paymentMode"::text AS "paymentMode",
        c.status::text AS "chargeStatus", oo."acceptedAt", o."orderNumber"
      FROM "OnlineOrder" oo
      JOIN "Order" o ON o.id = oo."orderId"
      LEFT JOIN "OnlineOrderCharge" c ON c."onlineOrderId" = oo.id
      WHERE oo."requiresAcceptance" = false
        AND oo.status IN ('ACCEPTED', 'READY')
        AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND NOT (oo."paymentMode" = 'CARD_ONLINE' AND (oo."refundRequestedAt" IS NOT NULL OR oo."refundedAt" IS NOT NULL))
        ${scope.venueId !== undefined ? Prisma.sql`AND oo."venueId" = ${scope.venueId}` : Prisma.empty}
        AND oo."acceptedAt" <= ${utcTs(ahora)}
        AND ${Prisma.raw(seAcaboElDiaDelNegocioDeSql('oo."acceptedAt"', 'oo."venueId"', instanteUtcSql(ahora)))}
      ORDER BY oo.id ASC
      LIMIT ${SYNC_BATCH_SIZE}`
  })
  let won = 0
  for (const row of rows) {
    try {
      const completedAt = reloj() // R52: la hora de la escritura
      const noLoRecogio = row.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE && row.chargeStatus === OnlineOrderChargeStatus.CAPTURED
      const cerrado = await prisma.$transaction(async tx => {
        const cas = await tx.onlineOrder.updateMany({
          where: {
            id: row.id,
            status: row.status,
            requiresAcceptance: false,
            acceptedAt: row.acceptedAt,
            order: CUENTA_VIVA,
            ...(noLoRecogio
              ? { refundRequestedAt: null, refundedAt: null, charge: { is: { status: OnlineOrderChargeStatus.CAPTURED } } }
              : {}),
          },
          data: { status: OnlineOrderStatus.COMPLETED, completedAt, ...(noLoRecogio ? { notPickedUpAt: completedAt } : {}) },
        })
        if (cas.count === 1 && noLoRecogio) {
          await tx.activityLog.create({
            data: {
              venueId: row.venueId,
              staffId: null,
              action: 'ONLINE_ORDER_NOT_PICKED_UP',
              entity: 'OnlineOrder',
              entityId: row.id,
              data: { orderNumber: row.orderNumber, automatic: 'END_OF_DAY' },
            },
          })
        }
        return cas.count === 1
      })
      if (!cerrado) continue
      won += 1
      emitOnlineOrderUpdated({
        venueId: row.venueId,
        orderId: row.orderId,
        orderNumber: row.orderNumber,
        onlineStatus: OnlineOrderStatus.COMPLETED,
        now: completedAt,
      })
      // «No lo recogió» ya dejó su bitácora en la transacción; nunca se dice «Entregado» de lo que no se entregó.
      if (noLoRecogio) continue
      void logAction({
        staffId: null,
        venueId: row.venueId,
        action: 'ONLINE_ORDER_COLLECTED',
        entity: 'OnlineOrder',
        entityId: row.id,
        data: { orderNumber: row.orderNumber, automatic: 'END_OF_DAY' },
      })
    } catch (error) {
      logger.error('[OnlineOrdering] no se pudo entregar al terminar el día un folio (la pasada sigue)', {
        onlineOrderId: row.id,
        venueId: row.venueId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (won > 0)
    logger.info('[OnlineOrdering] folios cerrados al terminar el día del negocio («Entregado» o «No lo recogió»)', { ...scope, count: won })
  return won
}

/** Un pedido a vencer, con su llave estable (`acceptDeadlineAt`, `id`): el trabajo sigue DESPUÉS de ella dentro de la pasada. */
export interface CandidatoAVencer {
  id: string
  orderId: string
  venueId: string
  acceptDeadlineAt: Date
}
export type CursorDeVencer = { at: Date; id: string }

/**
 * R50: lo que sigue por pagar con la cuenta abierta (`cuales`), una página por llave estable. El SQL excluye TODO lo que el vencimiento
 * bajo el candado (`casTransitionInTx`, `EXPIRE`) rechazaría de forma durable —cada lectura su dinero (`cuenta`), y todas la cuenta con un
 * cobro de terminal sin desenlace acreditado, con el MISMO predicado y la misma llave (negocio y orden) que la guarda
 * (`findLiveTerminalCharge`)—, así que lo que se lea y no venza sólo puede ser una carrera pasajera, y no gasta páginas.
 */
async function leerPorPagar<F extends CandidatoAVencer>(
  cuales: Prisma.Sql,
  cuenta: Prisma.Sql,
  despues: CursorDeVencer | null,
  columnas: Prisma.Sql = Prisma.empty,
): Promise<F[]> {
  // Dinámico, como la guarda (`orderCancelGuard`): el servicio de terminal arrastra sockets y alertas.
  const { unresolvedFinancialOutcomeSql } = await import('@/services/terminal-payment.service')
  return prisma.$queryRaw<F[]>`
    SELECT oo.id, oo."orderId", oo."venueId", oo."acceptDeadlineAt" ${columnas}
    FROM "OnlineOrder" oo
    JOIN "Order" o ON o.id = oo."orderId"
    WHERE oo.status = 'PENDING_ACCEPTANCE'
      AND ${cuales}
      AND o.status::text IN (${Prisma.join([...OPEN_ORDER_STATUSES])})
      AND ${cuenta}
      AND NOT EXISTS (
        SELECT 1 FROM "TerminalPaymentRequest" r
        WHERE r."venueId" = oo."venueId" AND r."orderId" = oo."orderId" AND ${unresolvedFinancialOutcomeSql('r')}
      )
      ${despues ? Prisma.sql`AND (oo."acceptDeadlineAt", oo.id) > (${utcTs(despues.at)}, ${despues.id})` : Prisma.empty}
    ORDER BY oo."acceptDeadlineAt" ASC, oo.id ASC
    LIMIT ${EXPIRY_BATCH_SIZE}`
}

/** Shake al salir (hz:a5bfc2b4:D1): un folio de salida no vence por su columna, que puede ser de una clase que ya cambió de hora. */
const vencidos = (now: Date) => Prisma.sql`oo."acceptDeadlineAt" <= ${utcTs(now)} AND oo."salidaDeReservaId" IS NULL`
const SIN_UN_PESO = Prisma.sql`o."paymentStatus" = 'PENDING'`
/** El dinero neto (Σ amount + tipAmount de los `Payment` COMPLETED; los reembolsos son filas negativas), en 0. */
const ABONO_DEVUELTO = Prisma.sql`oo."requiresAcceptance" = false
      AND o."paymentStatus" = 'PARTIAL'
      AND COALESCE((SELECT SUM(p.amount + p."tipAmount") FROM "Payment" p WHERE p."orderId" = o.id AND p.status = 'COMPLETED'), 0) <= 0`

/**
 * R1/R49: el barrido principal. Sólo cuentas sin un peso (`PENDING`), de folios y de «Mi equipo»: uno ya cobrado no vence, y un abono
 * (PARTIAL) nunca entra aquí: el devuelto va en `leerFoliosConAbonoDevuelto` y el vivo no vence (R18).
 */
export const leerPedidosVencidos = (now: Date, despues: CursorDeVencer | null) =>
  leerPorPagar<CandidatoAVencer>(vencidos(now), SIN_UN_PESO, despues)

/**
 * R44/R49: folios por pagar cuyo abono se devolvió completo (cuenta PARTIAL). El dinero neto se filtra EN esta consulta: un abono vivo
 * nunca sale de aquí (Codex r2). El trabajo vence cada uno bajo el candado de la orden, releyendo el neto (`casTransitionInTx`, R44).
 */
export const leerFoliosConAbonoDevuelto = (now: Date, despues: CursorDeVencer | null) =>
  leerPorPagar<CandidatoAVencer>(vencidos(now), ABONO_DEVUELTO, despues)

/** Shake al salir (hz:a5bfc2b4:D1): los folios de salida sin dinero, venzan o no: a ésos los ajusta y los vence sólo `ajustarSalidas`. */
export const leerFoliosDeSalida = (despues: CursorDeVencer | null) =>
  leerPorPagar<CandidatoAVencer & { salidaDeReservaId: string; createdAt: Date }>(
    Prisma.sql`oo."salidaDeReservaId" IS NOT NULL`,
    Prisma.sql`(${SIN_UN_PESO} OR (${ABONO_DEVUELTO}))`,
    despues,
    Prisma.sql`, oo."salidaDeReservaId", oo."createdAt"`,
  )

/** `alLlegar` (pedir sin caja prendida): sólo para quien pide la sección (la caja nueva y el panel). */
export type FolioSection = 'toPay' | 'toDeliver' | 'alLlegar'

/** D661 (3B): un pedido con tarjeta de «Nadie» apartado que suena en la caja hasta que una caja lo abre (= lo cobra). */
export interface TarjetaPorAbrir {
  orderId: string
  orderNumber: string
  customerName: string
  /** Ruling 13: el total en PESOS, con el mismo tipo y formato que los montos de los folios de la misma respuesta. */
  total: number
  createdAt: string
  /** `true` = una caja ya lo está cobrando (cargo `CAPTURING`): espera, no lo abras otra vez. */
  cobrando: boolean
}
/** D661 (Ruling 2): un pedido ya cobrado cuya comanda falta; la caja lee el pedido completo y lo imprime con el reclamo de siempre. */
export interface ComandaPorImprimir {
  orderId: string
  orderNumber: string
}

/**
 * Tienda híbrida (T12): la lista de la caja (TPV, POS y panel). «Por pagar» = folios sin saldar (`foliosPorPagarWhere`, R42) y «Por
 * entregar» = folios pagados que nadie ha entregado (`ACCEPTED` o `READY`, cada uno con su `status`), del más viejo al más nuevo. Cada sección es una página de
 * `INBOX_PAGE_SIZE` leída con `tope + 1` y sigue por `(createdAt, id)` con el cursor de la Bandeja; `counts` son exactos.
 * Sin `section`: la primera página de las dos. Con `section` y `cursor`: la siguiente de ésa y la otra vacía.
 * R43: antes de leer corre lo mismo que la Bandeja, así lo que la caja acaba de cobrar ya está en «Por entregar».
 * R52: las sincronizaciones reciben el reloj (lo leen bajo el candado de cada fila), no la hora de la petición; `now` fija el reloj
 * en las pruebas. La respuesta lleva la hora de después de sincronizar.
 * Pedir sin caja prendida (§3.6): con `alLlegar`, además la sección de los pedidos guardados (`listaDeLaCaja.ts`): su página, sus conteos
 * y el mosaico salen de la MISMA foto y con el MISMO reloj que los folios. Sin `alLlegar` no hay ni una lectura ni un campo más.
 * hz:be9ff982:D1: con `alLlegar.pagados` (la caja que sabe abrirlos), la sección y sus conteos traen además los ya pagados con tarjeta
 * que esperan su llegada, en la misma página y con el mismo cursor. Sin él, tampoco una lectura ni un campo más.
 * Shake al salir (hz:a5bfc2b4:D1): lo que se suelta solo también sale en `comandasPorImprimir`, y mientras uno espere, `proximaSalida` dice
 * a qué hora sale el primero: con la pantalla apagada, el aparato que imprime despierta a esa hora. Con `salidas` (la caja, el panel y el
 * MCP que saben mostrarlo), el que ya se pagó y espera su hora también está en «Por entregar», en su conteo y en el mosaico, y
 * `counts.enEspera` dice cuántos de ésos son. Sin `salidas`, ni una lectura ni un campo más: una app vieja le pondría «Entregado».
 */
export async function listFolios(p: {
  venueId: string
  section?: FolioSection
  cursor?: string
  now?: Date
  alLlegar?: { q?: string; pagados?: boolean }
  salidas?: boolean
}) {
  const fija = p.now
  const reloj: Reloj = fija ? () => fija : () => new Date()
  // El cursor es de UNA sección: sin ella no hay forma no ambigua de aplicarlo (la ruta ya lo frena; esto cubre a quien llame directo).
  if (p.cursor && !p.section) throw new BadRequestError('El cursor necesita la sección a la que sigue', 'INVALID_CURSOR')
  if (p.section === 'alLlegar' && !p.alLlegar) {
    throw new BadRequestError('La sección alLlegar es sólo para la caja que avisa x-online-orders-al-llegar', 'INVALID_SECTION')
  }
  const after = p.cursor ? fromActiveCursor(p.cursor) : null
  const warnSync = (que: string) => (error: unknown) => {
    logger.warn(`[OnlineOrdering] no se pudieron ${que} antes de la lista de folios`, {
      venueId: p.venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  await cerrarCanceladasReleyendo({ venueId: p.venueId }, reloj)
    .then(won => announceCancelledElsewhere(won, reloj()))
    .catch(warnSync('cerrar los pedidos de cuentas canceladas'))
  await syncPaidFolios({ venueId: p.venueId }, reloj).catch(warnSync('pasar a «Por entregar» los folios pagados'))
  await syncPaidClosedFolios({ venueId: p.venueId }, reloj).catch(warnSync('revivir los folios cerrados ya saldados'))
  const now = reloj()

  const porPagar = foliosPorPagarWhere(p.venueId)
  // T18i (R98): «Por entregar» = pagado y aún no entregado: ACCEPTED y también READY (tras «Listo» el folio sigue ahí hasta «Entregado»;
  // el cierre del día ya los trata igual). El cursor es (createdAt, id): no depende del status, así un folio que pasa de ACCEPTED a
  // READY entre páginas no se salta ni se repite.
  // Shake al salir (hz:a5bfc2b4:D1): con `salidas`, también el que espera su hora. El que espera sin ser de una salida es de la tarjeta en
  // línea (hz:be9ff982:D1) y no es de esta lista: se quita con un NOT, porque el cursor de `page` es un OR y otro aquí lo pisaría.
  const porEntregar: Prisma.OnlineOrderWhereInput = {
    venueId: p.venueId,
    requiresAcceptance: false,
    status: { in: [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY, ...(p.salidas ? [OnlineOrderStatus.AWAITING_ARRIVAL] : [])] },
    ...(p.salidas ? { NOT: { status: OnlineOrderStatus.AWAITING_ARRIVAL, salidaDeReservaId: null } } : {}),
  }
  // D661 (3B): las dos listas de la caja que no dependen de la página. Lo apartado que una caja puede abrir (también mientras otra lo
  // cobra) y lo cobrado cuya comanda falta; las dos acotadas (lo apartado ya lo acota el cupo de tarjeta de la sucursal, 30).
  // D661 (B4): un apartado que ya pasó su plazo deja de sonar en seguida (abrirlo contestaría 409; el trabajo de vencimiento lo cierra
  // en su siguiente pasada); el que una caja está cobrando sigue en la lista, con `cobrando`, hasta su desenlace.
  const porAbrir = {
    ...apartadosNadieWhere(p.venueId),
    OR: [
      { acceptDeadlineAt: { gt: now }, charge: { is: { status: OnlineOrderChargeStatus.AUTHORIZED } } },
      { charge: { is: { status: OnlineOrderChargeStatus.CAPTURING } } },
    ],
  }
  const porImprimir = comandasPorImprimirWhere(p.venueId, now)
  const page = (db: Prisma.TransactionClient, where: Prisma.OnlineOrderWhereInput, mine: FolioSection) =>
    p.section && p.section !== mine
      ? Promise.resolve([] as Awaited<ReturnType<typeof prisma.onlineOrder.findMany<{ select: typeof INBOX_SELECT }>>>)
      : db.onlineOrder.findMany({
          where: {
            ...where,
            ...(after && p.section === mine
              ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }
              : {}),
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: INBOX_PAGE_SIZE + 1,
          select: INBOX_SELECT,
        })
  // T18g (Codex fase 2 r4): las páginas y los conteos salen de UNA misma foto (sólo lectura, RepeatableRead): un folio que nace entre
  // lecturas ya no puede salir en la lista con los conteos en 0. D661 (3B): las dos listas de la caja, en la MISMA foto: un apartado
  // que se acaba de abrir sale en «Por entregar» o en `tarjetasPorAbrir`, nunca en las dos ni en ninguna. Los ajustes van aparte.
  const orden = [{ createdAt: 'asc' as const }, { id: 'asc' as const }]
  // Pedir sin caja prendida: la lista de guardados (con su búsqueda) sigue por (createdAt, id) como las otras; las coincidencias se
  // cuentan sin el cursor (iguales en cada página) y los vivos sin la búsqueda.
  const sigueAlCursor =
    after && p.section === 'alLlegar'
      ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }
      : null
  const leerGuardados = async (tx: Prisma.TransactionClient, q: string | undefined) => {
    const enLista = guardadosEnListaWhere(p.venueId, now)
    const filtro = q ? { AND: [enLista, buscarGuardadoWhere(q, p.alLlegar?.pagados)] } : enLista
    const pagina =
      p.section && p.section !== 'alLlegar'
        ? []
        : await tx.onlineOrderGuardado.findMany({
            where: sigueAlCursor ? { AND: [filtro, sigueAlCursor] } : filtro,
            orderBy: orden,
            take: INBOX_PAGE_SIZE + 1,
            select: GUARDADO_EN_LISTA_SELECT,
          })
    const vivos = await tx.onlineOrderGuardado.count({ where: guardadoVivoWhere(p.venueId, now) })
    const coincidencias = q ? await tx.onlineOrderGuardado.count({ where: filtro }) : null
    // La lista (y el sondeo de 30 s) también sigue con un vencido o cancelado de las últimas 2 h (sin vivos).
    const hayEnLista =
      vivos > 0 || pagina.length > 0 || (await tx.onlineOrderGuardado.findFirst({ where: enLista, select: { id: true } })) !== null
    return { pagina, vivos, coincidencias, hayEnLista }
  }
  // hz:be9ff982:D1: lo mismo, de los pagados que esperan su llegada. Cada lectura trae su tope + 1: juntas alcanzan para la página.
  const leerPagados = async (tx: Prisma.TransactionClient, q: string | undefined) => {
    const enLista = pagadosEnListaWhere(p.venueId, now)
    const filtro = q ? { AND: [enLista, buscarPagadoWhere(q)] } : enLista
    const pagina =
      p.section && p.section !== 'alLlegar'
        ? []
        : await tx.onlineOrder.findMany({
            where: sigueAlCursor ? { AND: [filtro, sigueAlCursor] } : filtro,
            orderBy: orden,
            take: INBOX_PAGE_SIZE + 1,
            select: PAGADO_EN_LISTA_SELECT,
          })
    const vivos = await tx.onlineOrder.count({ where: pagadoVivoEnListaWhere(p.venueId, now) })
    const coincidencias = q ? await tx.onlineOrder.count({ where: filtro }) : null
    const hayEnLista = vivos > 0 || pagina.length > 0 || (await tx.onlineOrder.findFirst({ where: enLista, select: { id: true } })) !== null
    return { pagina, vivos, coincidencias, hayEnLista }
  }
  const [[payRows, deliverRows, toPayCount, toDeliverCount, enEspera, abrirRows, imprimirRows, seccion], settings] = await Promise.all([
    prisma.$transaction(
      async tx => {
        const pay = await page(tx, porPagar, 'toPay')
        const deliver = await page(tx, porEntregar, 'toDeliver')
        const toPayN = await tx.onlineOrder.count({ where: porPagar })
        const toDeliverN = await tx.onlineOrder.count({ where: porEntregar })
        const enEsperaN = p.salidas
          ? await tx.onlineOrder.count({ where: { ...porEntregar, status: OnlineOrderStatus.AWAITING_ARRIVAL } })
          : null
        const abrir = await tx.onlineOrder.findMany({
          where: porAbrir,
          orderBy: orden,
          take: D661_CAJA_LIST_CAP,
          select: {
            orderId: true,
            createdAt: true,
            charge: { select: { status: true } },
            order: { select: { orderNumber: true, customerName: true, total: true } },
          },
        })
        const imprimir = await tx.onlineOrder.findMany({
          where: porImprimir,
          orderBy: orden,
          take: D661_CAJA_LIST_CAP,
          select: { orderId: true, order: { select: { orderNumber: true } } },
        })
        const seccion = p.alLlegar
          ? {
              guardados: await leerGuardados(tx, p.alLlegar.q),
              pagados: p.alLlegar.pagados ? await leerPagados(tx, p.alLlegar.q) : null,
            }
          : null
        return [pay, deliver, toPayN, toDeliverN, enEsperaN, abrir, imprimir, seccion] as const
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 10_000, maxWait: 5_000 },
    ),
    getSettings(p.venueId),
  ])

  const guardados = seccion?.guardados
  const pagados = seccion?.pagados
  const toPay = payRows.slice(0, INBOX_PAGE_SIZE)
  const toDeliver = deliverRows.slice(0, INBOX_PAGE_SIZE)
  // Shake al salir (hz:a5bfc2b4:D1): DESPUÉS de la foto, para que lo que se suelte entre las dos lecturas no falte en ninguna lista.
  const salidas = await prisma.onlineOrder.findMany({
    where: salidasDeLaCajaWhere(p.venueId, now),
    // Con el tope: primero lo soltado sin papel y, de lo que espera, lo de la clase que sale antes.
    orderBy: [{ arrivedAt: { sort: 'asc', nulls: 'last' } }, { acceptDeadlineAt: 'asc' }, { id: 'asc' }],
    take: TOPE_DE_SALIDAS, // ponytail: tope fijo; con más a la vez en una sucursal, el resto entra en las siguientes vueltas
    select: { id: true, venueId: true, orderId: true, salidaDeReservaId: true, status: true, order: { select: { orderNumber: true } } },
  })
  if (salidas.length === TOPE_DE_SALIDAS) {
    logger.warn('[OnlineOrdering] la lectura de los pedidos de salida llegó a su tope: alguno puede faltar en esta vuelta', {
      venueId: p.venueId,
      tope: TOPE_DE_SALIDAS,
    })
  }
  const esperas = await esperasDeSalida(prisma, [...salidas, ...toDeliver.map(filaDeSalida(p.venueId))])
  const esperando = salidas.filter(s => s.status === OnlineOrderStatus.AWAITING_ARRIVAL)
  const soltadas = salidas.filter(s => s.status !== OnlineOrderStatus.AWAITING_ARRIVAL && !esperas.get(s.id)?.devuelta)
  const horas = esperando
    .map(s => esperas.get(s.id))
    .flatMap(e => (e?.sale && !e.devuelta ? [e.sale.getTime()] : []))
    .filter(hora => hora > now.getTime() - PROXIMA_SALIDA_VENCIDA_MS)
  const enabled = settings.enabled
  const requiresAcceptance = settings.requiresAcceptance
  // El mosaico sigue mientras haya folios vivos aunque se cambie a «Mi equipo» o se apague la tienda: se cobran o vencen. D661: y
  // mientras haya un apartado por abrir. Defensivo: una lista con folios siempre enciende el mosaico, aunque los conteos digan otra cosa.
  const showTile =
    (enabled && requiresAcceptance === false) ||
    toPayCount + toDeliverCount > 0 ||
    toPay.length + toDeliver.length > 0 ||
    abrirRows.length > 0
  // D661 (r5 #3, Ruling 7): un borrador de «Nadie» sin resolver todavía puede volverse un apartado: la caja sigue en 30 s aunque la
  // tienda haya cambiado de modo o se haya apagado. Con la tienda encendida en «Nadie» ya es 30 s (y la tarjeta sólo se ofrece ahí):
  // la consulta sólo corre cuando haría falta. Pedir sin caja prendida: un guardado en la lista también deja el sondeo en 30 s, pero
  // NO enciende `showTile` (Codex plan2-r1 #7): ese campo es sólo de «Por pagar»/«Por entregar», y los paneles lo usan para mostrarlas;
  // la sección «al llegar» se muestra por `alLlegar`/`counts.alLlegar`. Lo mismo mientras uno de salida espere: su papel sale por aquí.
  const rapida =
    showTile ||
    guardados?.hayEnLista === true ||
    pagados?.hayEnLista === true ||
    esperando.length > 0 ||
    (await prisma.onlineOrderCharge.findFirst({ where: borradoresNadieWhere(p.venueId), select: { id: true } })) !== null
  const deGuardados = guardados?.pagina ?? []
  const filasAlLlegar: Array<FilaDeGuardado | FilaDePagado> = pagados ? enOrdenDeLlegada([...deGuardados, ...pagados.pagina]) : deGuardados
  const paginaAlLlegar = filasAlLlegar.slice(0, INBOX_PAGE_SIZE)
  const alLlegar: RenglonAlLlegar[] | null = !guardados
    ? null
    : pagados
      ? await alLlegarParaCaja(p.venueId, paginaAlLlegar, now)
      : await guardadosParaCaja(p.venueId, deGuardados.slice(0, INBOX_PAGE_SIZE), now)
  // Sin `salidas`, el renglón es el de hoy.
  const paraEstaCaja = (o: InboxOrder): InboxOrder => {
    const { esDeSalida, ...deHoy } = o
    return p.salidas && esDeSalida ? o : deHoy
  }
  return {
    serverTime: now.toISOString(),
    enabled,
    requiresAcceptance,
    showTile,
    pollSeconds: rapida ? TO_PAY_FAST_POLL_SECONDS : TO_PAY_SLOW_POLL_SECONDS,
    counts: {
      toPay: toPayCount,
      toDeliver: toDeliverCount,
      // Shake al salir (hz:a5bfc2b4:D1): de los de `toDeliver`, cuántos esperan su hora.
      ...(enEspera !== null ? { enEspera } : {}),
      // Pedir sin caja prendida: los vivos (sin `q`) y, con `q`, todas las coincidencias (vivas y cerradas).
      ...(guardados
        ? {
            alLlegar: guardados.vivos + (pagados?.vivos ?? 0),
            alLlegarCoincidencias: guardados.coincidencias === null ? null : guardados.coincidencias + (pagados?.coincidencias ?? 0),
          }
        : {}),
    },
    toPay: (await porPagarDeHoy(p.venueId, toPay, now)).map(paraEstaCaja),
    toDeliver: toDeliver.map(r => paraEstaCaja(toInboxOrder(r, now, esperas.get(r.id)))),
    /** D661 (3B): lo apartado que una caja actualizada abre (= cobra); nunca en `toPay`. Opcional para las apps viejas. */
    tarjetasPorAbrir: abrirRows.map(
      (r): TarjetaPorAbrir => ({
        orderId: r.orderId,
        orderNumber: r.order.orderNumber,
        customerName: r.order.customerName ?? '',
        total: Number(new Prisma.Decimal(r.order.total).toFixed(2)),
        createdAt: r.createdAt.toISOString(),
        cobrando: r.charge?.status === OnlineOrderChargeStatus.CAPTURING,
      }),
    ),
    /** D661 (Ruling 2): lo cobrado cuya comanda falta, aunque el cierre del día ya lo haya sacado de «Por entregar»; y lo de salida soltado. */
    comandasPorImprimir: [...imprimirRows, ...soltadas].map(
      (r): ComandaPorImprimir => ({ orderId: r.orderId, orderNumber: r.order.orderNumber }),
    ),
    /** Shake al salir (hz:a5bfc2b4:D1), ISO: a qué hora sale el primero de los que esperan. No viene si no hay ninguna por anunciar. */
    ...(horas.length > 0 ? { proximaSalida: new Date(Math.min(...horas)).toISOString() } : {}),
    /** Pedir sin caja prendida: los pedidos guardados (vivos y los cerrados en las últimas 2 h). Sólo para quien pidió la sección. */
    ...(alLlegar ? { alLlegar } : {}),
    nextCursors: {
      toPay: payRows.length > INBOX_PAGE_SIZE ? toActiveCursor(toPay[toPay.length - 1]) : null,
      toDeliver: deliverRows.length > INBOX_PAGE_SIZE ? toActiveCursor(toDeliver[toDeliver.length - 1]) : null,
      ...(guardados
        ? {
            alLlegar: filasAlLlegar.length > INBOX_PAGE_SIZE ? toActiveCursor(paginaAlLlegar[paginaAlLlegar.length - 1]) : null,
          }
        : {}),
    },
  }
}
